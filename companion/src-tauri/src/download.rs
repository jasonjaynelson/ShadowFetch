//! yt-dlp / FFmpeg process runner with progress parsing.
//!
//! Spawns yt-dlp with job-specific format/merge flags, streams stdout/stderr
//! for UI progress, and honors cooperative cancel via `watch::Receiver<bool>`.

use crate::tools::ToolManager;
use crate::types::{AppSettings, DownloadJob, DownloadOptions, JobStatus};
use regex::Regex;
use std::process::Stdio;
use std::sync::Arc;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::watch;

pub struct DownloadEngine {
    tools: Arc<ToolManager>,
}

impl DownloadEngine {
    pub fn new(tools: Arc<ToolManager>) -> Self {
        Self { tools }
    }

    /// Run one job to completion (or cancel/fail). Mutates `job` in place for progress.
    pub async fn run_job(
        &self,
        job: &mut DownloadJob,
        settings: &AppSettings,
        cancel: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let yt = self
            .tools
            .yt_dlp_path()
            .ok_or_else(|| "yt-dlp not found. Open Companion → Update tools.".to_string())?;

        let out_dir = job
            .options
            .output_dir
            .clone()
            .unwrap_or_else(|| settings.output_dir.clone());
        tokio::fs::create_dir_all(&out_dir)
            .await
            .map_err(|e| e.to_string())?;

        let template = job
            .options
            .output_template
            .clone()
            .unwrap_or_else(|| settings.output_template.clone());

        let output_tmpl = format!("{}/{}", out_dir.trim_end_matches(['/', '\\']), template);

        job.status = JobStatus::Extracting;
        job.log(format!("Starting yt-dlp for {}", job.url));

        let mut args = build_ytdlp_args(job, settings, &output_tmpl);

        // Prefer our managed ffmpeg over whatever is on PATH
        if let Some(ff) = self.tools.ffmpeg_path() {
            if let Some(parent) = ff.parent() {
                args.push("--ffmpeg-location".into());
                args.push(parent.display().to_string());
            }
        }

        // Line-oriented progress makes parsing reliable across yt-dlp versions
        args.push("--newline".into());
        args.push("--progress".into());
        args.push(job.url.clone());

        job.log(format!("yt-dlp {}", args.join(" ")));
        job.status = JobStatus::Downloading;

        let mut child = Command::new(&yt)
            .args(&args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("failed to spawn yt-dlp: {e}"))?;

        let stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take().ok_or("no stderr")?;

        let progress_re = Regex::new(
            r"(?x)
            \[download\]\s+
            (?P<pct>[\d.]+)%
            (?:.*?\s+at\s+(?P<speed>[\d.]+\w+/s))?
            (?:.*?\s+ETA\s+(?P<eta>[\d:]+))?
            ",
        )
        .unwrap();
        let dest_re = Regex::new(r"\[download\] Destination: (.+)").unwrap();
        let merge_re = Regex::new(r#"\[Merger\] Merging formats into "(.+)""#).unwrap();
        let already_re = Regex::new(r"\[download\] (.+) has already been downloaded").unwrap();

        let mut out_reader = BufReader::new(stdout).lines();
        let mut err_reader = BufReader::new(stderr).lines();

        let mut cancel_rx = cancel;
        loop {
            if *cancel_rx.borrow() {
                let _ = child.kill().await;
                job.status = JobStatus::Cancelled;
                job.log("Cancelled by user");
                return Err("cancelled".into());
            }

            tokio::select! {
                biased;
                _ = cancel_rx.changed() => {
                    if *cancel_rx.borrow() {
                        let _ = child.kill().await;
                        job.status = JobStatus::Cancelled;
                        job.log("Cancelled by user");
                        return Err("cancelled".into());
                    }
                }
                line = out_reader.next_line() => {
                    match line {
                        Ok(Some(line)) => {
                            parse_progress_line(&line, job, &progress_re, &dest_re, &merge_re, &already_re);
                        }
                        Ok(None) => break,
                        Err(e) => {
                            job.log(format!("stdout read error: {e}"));
                            break;
                        }
                    }
                }
                line = err_reader.next_line() => {
                    if let Ok(Some(line)) = line {
                        if !line.trim().is_empty() {
                            // yt-dlp often prints progress on stderr too depending on version
                            parse_progress_line(&line, job, &progress_re, &dest_re, &merge_re, &already_re);
                            if line.contains("ERROR") {
                                job.log(line);
                            }
                        }
                    }
                }
            }
        }

        let status = child.wait().await.map_err(|e| e.to_string())?;
        if !status.success() {
            if job.status == JobStatus::Cancelled {
                return Err("cancelled".into());
            }
            let code = status.code().unwrap_or(-1);
            job.status = JobStatus::Failed;
            let err = format!("yt-dlp exited with code {code}");
            job.error = Some(err.clone());
            return Err(err);
        }

        // Optional post-process trim via ffmpeg (stream copy — no re-encode)
        if let (Some(start), Some(end)) = (job.options.trim_start, job.options.trim_end) {
            if let Some(path) = job.output_path.clone() {
                job.status = JobStatus::Processing;
                job.log(format!("Trimming {start}s – {end}s"));
                if let Err(e) = self.trim_file(&path, start, end).await {
                    job.log(format!("trim warning: {e}"));
                }
            }
        }

        job.status = JobStatus::Completed;
        job.progress = 100.0;
        job.log("Completed");
        Ok(())
    }

    async fn trim_file(&self, path: &str, start: f64, end: f64) -> Result<(), String> {
        let ff = self
            .tools
            .ffmpeg_path()
            .ok_or_else(|| "ffmpeg missing".to_string())?;
        let tmp = format!("{path}.trim.mp4");
        let duration = (end - start).max(0.1);
        let status = Command::new(&ff)
            .args([
                "-y",
                "-ss",
                &start.to_string(),
                "-i",
                path,
                "-t",
                &duration.to_string(),
                "-c",
                "copy",
                &tmp,
            ])
            .status()
            .await
            .map_err(|e| e.to_string())?;
        if status.success() {
            tokio::fs::rename(&tmp, path)
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

/// Map job options + global settings into yt-dlp argv (URL appended by caller).
fn build_ytdlp_args(job: &DownloadJob, settings: &AppSettings, output_tmpl: &str) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "--no-playlist".into(), // single by default; playlist jobs can clear this later
        "-o".into(),
        output_tmpl.into(),
        "--no-mtime".into(),
        "--restrict-filenames".into(),
    ];

    // Format selection
    let quality = job
        .options
        .quality
        .as_deref()
        .unwrap_or(&settings.default_quality);
    if let Some(fid) = &job.options.format_id {
        // Synthetic extension format ids are not yt-dlp format codes
        if fid != "direct" && fid != "best" {
            args.push("-f".into());
            args.push(fid.clone());
        } else {
            push_quality_format(&mut args, quality);
        }
    } else {
        push_quality_format(&mut args, quality);
    }

    // Merge to container
    let container = job
        .options
        .container
        .as_deref()
        .unwrap_or(&settings.default_container);
    if container != "best" {
        args.push("--merge-output-format".into());
        args.push(container.into());
    }

    let fragments = job
        .options
        .concurrent_fragments
        .unwrap_or(settings.concurrent_fragments)
        .clamp(1, 32);
    args.push("--concurrent-fragments".into());
    args.push(fragments.to_string());

    if job
        .options
        .embed_thumbnail
        .unwrap_or(settings.embed_thumbnail)
    {
        args.push("--embed-thumbnail".into());
        args.push("--convert-thumbnails".into());
        args.push("jpg".into());
    }
    if job
        .options
        .embed_metadata
        .unwrap_or(settings.embed_metadata)
    {
        args.push("--embed-metadata".into());
        args.push("--embed-chapters".into());
    }
    if job.options.embed_subs.unwrap_or(settings.embed_subs) {
        args.push("--embed-subs".into());
        args.push("--sub-langs".into());
        args.push("all,-live_chat".into());
    }
    if job.options.extract_audio.unwrap_or(false) {
        args.push("-x".into());
        let af = job
            .options
            .audio_format
            .clone()
            .unwrap_or_else(|| "mp3".into());
        args.push("--audio-format".into());
        args.push(af);
    }
    if job.options.sponsor_block.unwrap_or(settings.sponsor_block) {
        args.push("--sponsorblock-remove".into());
        args.push("sponsor,selfpromo,interaction".into());
    }
    if let Some(rl) = &job.options.rate_limit {
        args.push("-r".into());
        args.push(rl.clone());
    }
    if let Some(proxy) = &settings.proxy {
        if !proxy.is_empty() {
            args.push("--proxy".into());
            args.push(proxy.clone());
        }
    }
    if job.options.cookies_from_browser.unwrap_or(false) {
        // User-opt-in cookie export from a browser profile
        args.push("--cookies-from-browser".into());
        args.push("chrome".into());
    }

    // Prefer remux/copy when possible (avoids quality loss from re-encode)
    args.push("--remux-video".into());
    args.push(if container == "best" {
        "mp4".into()
    } else {
        container.into()
    });

    args
}

/// Translate UI quality strings into yt-dlp `-f` expressions.
fn push_quality_format(args: &mut Vec<String>, quality: &str) {
    args.push("-f".into());
    let fmt = match quality {
        "best" => "bv*+ba/b".to_string(),
        "audio" | "audio-only" => "ba/b".to_string(),
        // Height cap: best video ≤ h + best audio, with fallbacks
        h if h.chars().all(|c| c.is_ascii_digit()) => {
            format!("bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b")
        }
        other => other.to_string(),
    };
    args.push(fmt);
    args.push("--format-sort".into());
    args.push("res,fps,codec:vp9:avc,br".into());
}

fn parse_progress_line(
    line: &str,
    job: &mut DownloadJob,
    progress_re: &Regex,
    dest_re: &Regex,
    merge_re: &Regex,
    already_re: &Regex,
) {
    if let Some(c) = dest_re.captures(line) {
        job.output_path = Some(c[1].to_string());
        job.log(format!("Destination: {}", &c[1]));
    }
    if let Some(c) = merge_re.captures(line) {
        job.status = JobStatus::Merging;
        job.output_path = Some(c[1].to_string());
        job.log(format!("Merging → {}", &c[1]));
    }
    if let Some(c) = already_re.captures(line) {
        job.output_path = Some(c[1].to_string());
        job.progress = 100.0;
    }
    if let Some(c) = progress_re.captures(line) {
        if let Ok(pct) = c.name("pct").unwrap().as_str().parse::<f64>() {
            job.progress = pct.clamp(0.0, 100.0);
        }
        if let Some(m) = c.name("speed") {
            job.speed_bps = parse_speed(m.as_str());
        }
        if let Some(m) = c.name("eta") {
            job.eta_seconds = parse_eta(m.as_str());
        }
        job.updated_at = chrono::Utc::now();
    }
    if line.contains("[ExtractAudio]") || line.contains("[Embed") {
        job.status = JobStatus::Processing;
    }
}

fn parse_speed(s: &str) -> Option<f64> {
    // e.g. 1.23MiB/s, 450KiB/s
    let s = s.trim().trim_end_matches("/s");
    let (num, unit) = split_num_unit(s)?;
    let mult = match unit.to_ascii_lowercase().as_str() {
        "b" => 1.0,
        "kb" | "kib" => 1024.0,
        "mb" | "mib" => 1024.0 * 1024.0,
        "gb" | "gib" => 1024.0 * 1024.0 * 1024.0,
        _ => 1.0,
    };
    Some(num * mult)
}

fn parse_eta(s: &str) -> Option<f64> {
    let parts: Vec<_> = s.split(':').collect();
    match parts.len() {
        1 => parts[0].parse().ok(),
        2 => {
            let m: f64 = parts[0].parse().ok()?;
            let sec: f64 = parts[1].parse().ok()?;
            Some(m * 60.0 + sec)
        }
        3 => {
            let h: f64 = parts[0].parse().ok()?;
            let m: f64 = parts[1].parse().ok()?;
            let sec: f64 = parts[2].parse().ok()?;
            Some(h * 3600.0 + m * 60.0 + sec)
        }
        _ => None,
    }
}

fn split_num_unit(s: &str) -> Option<(f64, String)> {
    let mut num = String::new();
    let mut unit = String::new();
    for c in s.chars() {
        if c.is_ascii_digit() || c == '.' {
            if unit.is_empty() {
                num.push(c);
            } else {
                unit.push(c);
            }
        } else {
            unit.push(c);
        }
    }
    let n: f64 = num.parse().ok()?;
    Some((n, unit))
}

/// Duplicate detection key: same URL + quality + format while still active.
pub fn job_fingerprint(url: &str, options: &DownloadOptions) -> String {
    format!(
        "{}|{}|{}",
        url,
        options.quality.as_deref().unwrap_or("best"),
        options.format_id.as_deref().unwrap_or("-")
    )
}
