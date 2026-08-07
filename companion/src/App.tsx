/**
 * Companion desktop UI: queue, history, and settings over Tauri IPC.
 * Polls status ~1s so progress from the Rust worker stays visible.
 */
import { useCallback, useEffect, useState } from "react";
import {
  cancelJob,
  clearHistory,
  enqueue,
  getSettings,
  getStatus,
  listHistory,
  listQueue,
  openOutputDir,
  pauseJob,
  prioritizeJob,
  resumeJob,
  setSettings,
  updateTools,
  type AppSettings,
  type CompanionStatus,
  type DownloadJob,
} from "./lib/tauri";

type Tab = "queue" | "history" | "settings";

function formatSpeed(bps?: number): string {
  if (bps == null || !Number.isFinite(bps)) return "—";
  const u = ["B/s", "KB/s", "MB/s", "GB/s"];
  let v = bps;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

function formatEta(s?: number): string {
  if (s == null || !Number.isFinite(s)) return "—";
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function App() {
  const [tab, setTab] = useState<Tab>("queue");
  const [url, setUrl] = useState("");
  const [jobs, setJobs] = useState<DownloadJob[]>([]);
  const [history, setHistory] = useState<DownloadJob[]>([]);
  const [status, setStatus] = useState<CompanionStatus | null>(null);
  const [settings, setSettingsState] = useState<AppSettings | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [s, q, h, conf] = await Promise.all([
        getStatus(),
        listQueue(),
        listHistory(),
        getSettings(),
      ]);
      setStatus(s);
      setJobs(q);
      setHistory(h);
      setSettingsState(conf);
    } catch (e) {
      console.error(e);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 1000);
    return () => clearInterval(t);
  }, [refresh]);

  function showToast(msg: string) {
    setToast(msg);
    setTimeout(() => setToast(null), 2500);
  }

  async function onAdd() {
    const u = url.trim();
    if (!u) return;
    setBusy(true);
    try {
      await enqueue(u, undefined, {
        quality: settings?.defaultQuality || "best",
        sponsorBlock: settings?.sponsorBlock,
      });
      setUrl("");
      showToast("Added to queue");
      await refresh();
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Failed to enqueue");
    } finally {
      setBusy(false);
    }
  }

  async function saveSettings() {
    if (!settings) return;
    setBusy(true);
    try {
      const next = await setSettings(settings);
      setSettingsState(next);
      showToast("Settings saved");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Save failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <div className="logo">SF</div>
          ShadowFetch Companion
        </div>
        <div className="top-actions">
          <div className="tabs">
            <button className={`tab ${tab === "queue" ? "active" : ""}`} onClick={() => setTab("queue")}>
              Queue
            </button>
            <button
              className={`tab ${tab === "history" ? "active" : ""}`}
              onClick={() => setTab("history")}
            >
              History
            </button>
            <button
              className={`tab ${tab === "settings" ? "active" : ""}`}
              onClick={() => setTab("settings")}
            >
              Settings
            </button>
          </div>
          <button className="btn btn-ghost" onClick={() => void openOutputDir()}>
            Open folder
          </button>
        </div>
      </header>

      <div className="main">
        <div className="content">
          {tab === "queue" && (
            <>
              <div className="input-row">
                <input
                  placeholder="Paste video URL or playlist…"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && void onAdd()}
                />
                <button className="btn btn-primary" disabled={busy || !url.trim()} onClick={() => void onAdd()}>
                  Add
                </button>
              </div>

              {jobs.length === 0 ? (
                <div className="empty">
                  <p>Queue is empty.</p>
                  <p style={{ marginTop: 8, fontSize: 12 }}>
                    Use the browser extension or paste a URL above. Global hotkey grabs the clipboard
                    when configured.
                  </p>
                </div>
              ) : (
                jobs.map((job) => (
                  <JobCard
                    key={job.id}
                    job={job}
                    onPause={() => void pauseJob(job.id).then(refresh)}
                    onResume={() => void resumeJob(job.id).then(refresh)}
                    onCancel={() => void cancelJob(job.id).then(refresh)}
                    onTop={() => void prioritizeJob(job.id).then(refresh)}
                  />
                ))
              )}
            </>
          )}

          {tab === "history" && (
            <>
              <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 10 }}>
                <button
                  className="btn btn-ghost"
                  onClick={() => void clearHistory().then(refresh).then(() => showToast("History cleared"))}
                >
                  Clear history
                </button>
              </div>
              {history.length === 0 ? (
                <div className="empty">No completed downloads yet.</div>
              ) : (
                history.map((job) => <JobCard key={job.id} job={job} readonly />)
              )}
            </>
          )}

          {tab === "settings" && settings && (
            <SettingsForm
              settings={settings}
              onChange={setSettingsState}
              onSave={() => void saveSettings()}
              onUpdateTools={async () => {
                setBusy(true);
                try {
                  await updateTools();
                  showToast("Tools updated");
                  await refresh();
                } catch (e) {
                  showToast(e instanceof Error ? e.message : "Update failed");
                } finally {
                  setBusy(false);
                }
              }}
              busy={busy}
            />
          )}
        </div>

        <aside className="sidebar">
          <div className="card">
            <h3>Status</h3>
            <div className="stat-grid">
              <div className="stat">
                <small>Active</small>
                <b>{status?.activeDownloads ?? 0}</b>
              </div>
              <div className="stat">
                <small>Queued</small>
                <b>{status?.queueLength ?? 0}</b>
              </div>
            </div>
          </div>
          <div className="card">
            <h3>Tools</h3>
            <div className="kv">
              <span>Version</span>
              <span>{status?.version || "—"}</span>
              <span>yt-dlp</span>
              <span>{status?.ytDlpVersion || "missing"}</span>
              <span>FFmpeg</span>
              <span>{status?.ffmpegVersion || "missing"}</span>
              <span>Ready</span>
              <span style={{ color: status?.toolsReady ? "var(--ok)" : "var(--warn)" }}>
                {status?.toolsReady ? "yes" : "no"}
              </span>
            </div>
          </div>
          <div className="card">
            <h3>Privacy</h3>
            <p style={{ color: "var(--muted)", fontSize: 12, lineHeight: 1.5 }}>
              No telemetry. Downloads and cookies stay on this machine. DRM streams are not supported.
            </p>
          </div>
        </aside>
      </div>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}

function JobCard({
  job,
  readonly,
  onPause,
  onResume,
  onCancel,
  onTop,
}: {
  job: DownloadJob;
  readonly?: boolean;
  onPause?: () => void;
  onResume?: () => void;
  onCancel?: () => void;
  onTop?: () => void;
}) {
  const st = (job.status || "").toLowerCase();
  return (
    <div className="job">
      <div className="job-top">
        <div style={{ minWidth: 0 }}>
          <div className="job-title" title={job.title}>
            {job.title}
          </div>
          <div className="job-url" title={job.url}>
            {job.url}
          </div>
        </div>
        <span className={`status-pill ${st}`}>{job.status}</span>
      </div>
      <div className="progress">
        <span style={{ width: `${Math.min(100, job.progress || 0)}%` }} />
      </div>
      <div className="job-meta">
        <span>{(job.progress || 0).toFixed(1)}%</span>
        <span>{formatSpeed(job.speedBps)}</span>
        <span>ETA {formatEta(job.etaSeconds)}</span>
        {job.outputPath && <span title={job.outputPath}>📁 saved</span>}
        {job.error && <span style={{ color: "var(--danger)" }}>{job.error}</span>}
      </div>
      {!readonly && (
        <div className="job-actions">
          {st === "paused" ? (
            <button className="btn btn-ghost" onClick={onResume}>
              Resume
            </button>
          ) : (
            <button className="btn btn-ghost" onClick={onPause} disabled={st === "completed"}>
              Pause
            </button>
          )}
          <button className="btn btn-ghost" onClick={onTop}>
            Prioritize
          </button>
          <button className="btn btn-danger" onClick={onCancel}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function SettingsForm({
  settings,
  onChange,
  onSave,
  onUpdateTools,
  busy,
}: {
  settings: AppSettings;
  onChange: (s: AppSettings) => void;
  onSave: () => void;
  onUpdateTools: () => void;
  busy: boolean;
}) {
  const patch = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) =>
    onChange({ ...settings, [key]: value });

  return (
    <div>
      <div className="card">
        <h3>Downloads</h3>
        <div className="field">
          <label>Output folder</label>
          <input value={settings.outputDir} onChange={(e) => patch("outputDir", e.target.value)} />
        </div>
        <div className="field">
          <label>Output template (yt-dlp)</label>
          <input
            value={settings.outputTemplate}
            onChange={(e) => patch("outputTemplate", e.target.value)}
          />
        </div>
        <div className="field">
          <label>Default quality</label>
          <select
            value={settings.defaultQuality}
            onChange={(e) => patch("defaultQuality", e.target.value)}
          >
            <option value="best">Best</option>
            <option value="2160">4K</option>
            <option value="1440">1440p</option>
            <option value="1080">1080p</option>
            <option value="720">720p</option>
            <option value="audio">Audio only</option>
          </select>
        </div>
        <div className="field">
          <label>Container</label>
          <select
            value={settings.defaultContainer}
            onChange={(e) => patch("defaultContainer", e.target.value)}
          >
            <option value="mp4">MP4</option>
            <option value="mkv">MKV</option>
            <option value="webm">WebM</option>
            <option value="best">Best / source</option>
          </select>
        </div>
        <div className="field">
          <label>Concurrent downloads</label>
          <input
            type="number"
            min={1}
            max={8}
            value={settings.concurrentDownloads}
            onChange={(e) => patch("concurrentDownloads", Number(e.target.value) || 1)}
          />
        </div>
        <div className="field">
          <label>Concurrent fragments (aria2-like)</label>
          <input
            type="number"
            min={1}
            max={32}
            value={settings.concurrentFragments}
            onChange={(e) => patch("concurrentFragments", Number(e.target.value) || 1)}
          />
        </div>
      </div>

      <div className="card">
        <h3>Post-processing</h3>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.embedThumbnail}
            onChange={(e) => patch("embedThumbnail", e.target.checked)}
          />
          Embed thumbnail
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.embedMetadata}
            onChange={(e) => patch("embedMetadata", e.target.checked)}
          />
          Embed metadata & chapters
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.embedSubs}
            onChange={(e) => patch("embedSubs", e.target.checked)}
          />
          Embed subtitles
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.sponsorBlock}
            onChange={(e) => patch("sponsorBlock", e.target.checked)}
          />
          SponsorBlock (optional, network)
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={settings.autoUpdateTools}
            onChange={(e) => patch("autoUpdateTools", e.target.checked)}
          />
          Auto-update yt-dlp on launch
        </label>
      </div>

      <div style={{ display: "flex", gap: 8 }}>
        <button className="btn btn-primary" disabled={busy} onClick={onSave}>
          Save settings
        </button>
        <button className="btn btn-ghost" disabled={busy} onClick={onUpdateTools}>
          Update tools now
        </button>
      </div>
    </div>
  );
}
