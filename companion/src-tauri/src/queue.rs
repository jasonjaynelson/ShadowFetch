//! Concurrent download queue with persistence and cooperative cancel.
//!
//! Jobs are ordered; active work is limited by `concurrent_downloads`.
//! Cancel/pause signal in-flight yt-dlp via a `watch` channel rather than
//! tracking OS PIDs. State is flushed to `queue-state.json` for restart recovery.

use crate::download::{job_fingerprint, DownloadEngine};
use crate::tools::ToolManager;
use crate::types::{AppSettings, DownloadJob, DownloadOptions, JobStatus};
use parking_lot::RwLock;
use std::collections::{HashMap, VecDeque};
use std::sync::Arc;
use tokio::sync::{watch, Notify};
use tracing::info;

pub struct DownloadQueue {
    tools: Arc<ToolManager>,
    settings: Arc<RwLock<AppSettings>>,
    jobs: RwLock<HashMap<String, DownloadJob>>,
    /// FIFO of job ids waiting to start (not including active runners).
    order: RwLock<VecDeque<String>>,
    /// Active job id → cancel flag sender (`true` = cancel).
    active: RwLock<HashMap<String, watch::Sender<bool>>>,
    history: RwLock<Vec<DownloadJob>>,
    /// Fingerprint → job id to reject duplicate URL+quality while still queued/running.
    fingerprints: RwLock<HashMap<String, String>>,
    notify: Notify,
}

impl DownloadQueue {
    pub fn new(tools: Arc<ToolManager>, settings: AppSettings) -> Self {
        let q = Self {
            tools,
            settings: Arc::new(RwLock::new(settings)),
            jobs: RwLock::new(HashMap::new()),
            order: RwLock::new(VecDeque::new()),
            active: RwLock::new(HashMap::new()),
            history: RwLock::new(Vec::new()),
            fingerprints: RwLock::new(HashMap::new()),
            notify: Notify::new(),
        };
        q.load_persisted();
        q
    }

    pub fn settings_handle(&self) -> Arc<RwLock<AppSettings>> {
        self.settings.clone()
    }

    pub fn update_settings(&self, settings: AppSettings) {
        *self.settings.write() = settings;
    }

    /// Enqueue a new job; errors on an identical in-flight fingerprint.
    pub fn enqueue(
        &self,
        url: String,
        title: String,
        options: DownloadOptions,
        page_url: Option<String>,
    ) -> Result<DownloadJob, String> {
        let fp = job_fingerprint(&url, &options);
        if let Some(existing_id) = self.fingerprints.read().get(&fp) {
            if let Some(job) = self.jobs.read().get(existing_id) {
                if !matches!(
                    job.status,
                    JobStatus::Completed | JobStatus::Failed | JobStatus::Cancelled
                ) {
                    return Err(format!("Duplicate already in queue: {}", job.title));
                }
            }
        }

        let mut job = DownloadJob::new(url, title, options, page_url);
        job.log("Queued");
        let id = job.id.clone();
        self.fingerprints.write().insert(fp, id.clone());
        self.jobs.write().insert(id.clone(), job.clone());
        self.order.write().push_back(id);
        self.persist();
        self.notify.notify_one();
        Ok(job)
    }

    /// Signal cancel to the runner if active, then mark paused (re-queueable).
    pub fn pause(&self, id: &str) -> Result<DownloadJob, String> {
        if let Some(tx) = self.active.write().remove(id) {
            let _ = tx.send(true);
        }
        let mut jobs = self.jobs.write();
        let job = jobs.get_mut(id).ok_or("job not found")?;
        job.status = JobStatus::Paused;
        job.log("Paused");
        let out = job.clone();
        drop(jobs);
        self.persist();
        Ok(out)
    }

    pub fn resume(&self, id: &str) -> Result<DownloadJob, String> {
        let mut jobs = self.jobs.write();
        let job = jobs.get_mut(id).ok_or("job not found")?;
        if job.status != JobStatus::Paused {
            return Err("job is not paused".into());
        }
        job.status = JobStatus::Queued;
        job.log("Resumed");
        let out = job.clone();
        drop(jobs);
        let mut order = self.order.write();
        if !order.iter().any(|x| x == id) {
            order.push_back(id.to_string());
        }
        drop(order);
        self.persist();
        self.notify.notify_one();
        Ok(out)
    }

    pub fn cancel(&self, id: &str) -> Result<DownloadJob, String> {
        if let Some(tx) = self.active.write().remove(id) {
            let _ = tx.send(true);
        }
        let mut jobs = self.jobs.write();
        let Some(mut job) = jobs.remove(id) else {
            return Err("job not found".into());
        };
        job.status = JobStatus::Cancelled;
        job.log("Cancelled");
        self.history.write().insert(0, job.clone());
        drop(jobs);
        self.order.write().retain(|x| x != id);
        self.persist();
        Ok(job)
    }

    /// Move job to the front of the waiting queue (does not preempt mid-download).
    pub fn prioritize(&self, id: &str) -> Result<DownloadJob, String> {
        let mut order = self.order.write();
        if let Some(pos) = order.iter().position(|x| x == id) {
            let item = order.remove(pos).unwrap();
            order.push_front(item);
        }
        let job = self.jobs.read().get(id).cloned().ok_or("job not found")?;
        drop(order);
        self.persist();
        self.notify.notify_one();
        Ok(job)
    }

    /// Waiting + active non-terminal jobs for the UI.
    pub fn list(&self) -> Vec<DownloadJob> {
        let order = self.order.read();
        let jobs = self.jobs.read();
        let mut list: Vec<_> = order.iter().filter_map(|id| jobs.get(id).cloned()).collect();
        // Active jobs are removed from `order` while running — reattach for display
        for (id, job) in jobs.iter() {
            if !order.iter().any(|x| x == id)
                && matches!(
                    job.status,
                    JobStatus::Downloading
                        | JobStatus::Extracting
                        | JobStatus::Merging
                        | JobStatus::Processing
                        | JobStatus::Paused
                )
            {
                list.push(job.clone());
            }
        }
        list.sort_by(|a, b| {
            b.priority
                .cmp(&a.priority)
                .then(a.created_at.cmp(&b.created_at))
        });
        list
    }

    pub fn history(&self) -> Vec<DownloadJob> {
        self.history.read().clone()
    }

    pub fn clear_history(&self) {
        self.history.write().clear();
        self.persist();
    }

    pub fn active_count(&self) -> usize {
        self.active.read().len()
    }

    pub fn queue_len(&self) -> usize {
        self.order.read().len() + self.active.read().len()
    }

    pub fn get_job(&self, id: &str) -> Option<DownloadJob> {
        self.jobs.read().get(id).cloned()
    }

    /// Main worker loop — spawn once with `Arc<Self>` for the process lifetime.
    pub async fn run_loop(self: Arc<Self>) {
        loop {
            let concurrent = self.settings.read().concurrent_downloads.max(1) as usize;
            while self.active.read().len() >= concurrent {
                self.notify.notified().await;
            }

            let next_id = {
                let order = self.order.read();
                let jobs = self.jobs.read();
                order.iter().find_map(|id| {
                    jobs.get(id).and_then(|j| {
                        if j.status == JobStatus::Queued {
                            Some(id.clone())
                        } else {
                            None
                        }
                    })
                })
            };

            let Some(id) = next_id else {
                self.notify.notified().await;
                continue;
            };

            self.order.write().retain(|x| x != &id);

            let (tx, rx) = watch::channel(false);
            self.active.write().insert(id.clone(), tx);

            let Some(mut job) = self.jobs.read().get(&id).cloned() else {
                self.active.write().remove(&id);
                continue;
            };

            info!("starting job {}", job.id);
            let settings = self.settings.read().clone();
            let engine = DownloadEngine::new(self.tools.clone());

            // Watchdog: exits when the job leaves `active` after run_job returns
            let queue = self.clone();
            let job_id = id.clone();
            let progress_handle = tokio::spawn({
                let queue = queue.clone();
                async move {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                        // progress is updated on the job value in the worker; mirrored after completion
                        if !queue.active.read().contains_key(&job_id) {
                            break;
                        }
                    }
                }
            });

            let result = engine.run_job(&mut job, &settings, rx).await;
            progress_handle.abort();

            if let Err(e) = &result {
                if e != "cancelled" && job.status != JobStatus::Cancelled {
                    job.status = JobStatus::Failed;
                    job.error = Some(e.clone());
                    job.log(format!("Failed: {e}"));
                }
            }

            let terminal = matches!(
                job.status,
                JobStatus::Completed | JobStatus::Failed | JobStatus::Cancelled
            );

            if terminal {
                let max = self.settings.read().max_history as usize;
                {
                    let mut hist = self.history.write();
                    hist.insert(0, job.clone());
                    if hist.len() > max {
                        hist.truncate(max);
                    }
                }
                self.jobs.write().remove(&id);
            } else {
                // Paused mid-flight: keep in jobs map for resume
                self.jobs.write().insert(id.clone(), job);
            }

            self.active.write().remove(&id);
            self.persist();
            self.notify.notify_one();
        }
    }

    fn persist(&self) {
        let dir = AppSettings::config_dir();
        let _ = std::fs::create_dir_all(&dir);
        let state = serde_json::json!({
            "jobs": self.list(),
            "history": self.history.read().clone(),
        });
        if let Ok(data) = serde_json::to_string_pretty(&state) {
            let _ = std::fs::write(dir.join("queue-state.json"), data);
        }
    }

    /// Restore history and re-queue interrupted jobs after a process restart.
    fn load_persisted(&self) {
        let path = AppSettings::config_dir().join("queue-state.json");
        let Ok(data) = std::fs::read_to_string(path) else {
            return;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&data) else {
            return;
        };
        if let Some(hist) = v
            .get("history")
            .and_then(|h| serde_json::from_value::<Vec<DownloadJob>>(h.clone()).ok())
        {
            *self.history.write() = hist;
        }
        if let Some(jobs) =
            v.get("jobs")
                .and_then(|h| serde_json::from_value::<Vec<DownloadJob>>(h.clone()).ok())
        {
            for mut job in jobs {
                if matches!(
                    job.status,
                    JobStatus::Downloading
                        | JobStatus::Extracting
                        | JobStatus::Merging
                        | JobStatus::Processing
                        | JobStatus::Queued
                        | JobStatus::Paused
                ) {
                    // In-flight work cannot resume mid-file; re-queue cleanly
                    if job.status != JobStatus::Paused {
                        job.status = JobStatus::Queued;
                        job.progress = 0.0;
                    }
                    let id = job.id.clone();
                    self.jobs.write().insert(id.clone(), job);
                    self.order.write().push_back(id);
                }
            }
        }
    }
}
