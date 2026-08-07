/**
 * Extension popup: list detected media for the active tab, pick quality,
 * and kick off browser or Companion downloads via the service worker.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import browser from "webextension-polyfill";
import {
  formatBytes,
  qualityLabel,
  type CompanionStatus,
  type DetectedMedia,
  type MediaFormat,
} from "@shadowfetch/shared";
import { bestQualityLabel, qualityRangeLabel } from "../shared/media-utils";

interface ActivePayload {
  media: DetectedMedia[];
  tab: { id: number; url?: string; title?: string } | null;
  companion: CompanionStatus | null;
}

export function App() {
  const [media, setMedia] = useState<DetectedMedia[]>([]);
  const [companion, setCompanion] = useState<CompanionStatus | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [formatPick, setFormatPick] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ text: string; kind: "ok" | "error" } | null>(null);
  const [preview, setPreview] = useState<DetectedMedia | null>(null);
  const [tabTitle, setTabTitle] = useState("");

  const refresh = useCallback(async () => {
    try {
      const data = (await browser.runtime.sendMessage({ type: "GET_ACTIVE_MEDIA" })) as ActivePayload;
      setMedia(data.media || []);
      setCompanion(data.companion);
      setTabTitle(data.tab?.title || data.tab?.url || "");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Failed to load", "error");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onMsg = (msg: unknown) => {
      const m = msg as { type?: string };
      if (m?.type === "MEDIA_UPDATED" || m?.type === "COMPANION_EVENT") void refresh();
    };
    browser.runtime.onMessage.addListener(onMsg);
    const t = setInterval(() => void refresh(), 2500);
    return () => {
      browser.runtime.onMessage.removeListener(onMsg);
      clearInterval(t);
    };
  }, [refresh]);

  function showToast(text: string, kind: "ok" | "error" = "ok") {
    setToast({ text, kind });
    setTimeout(() => setToast(null), 2800);
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function selectAll() {
    if (selected.size === media.length) setSelected(new Set());
    else setSelected(new Set(media.map((m) => m.id)));
  }

  async function downloadOne(m: DetectedMedia) {
    setBusy(true);
    try {
      const formatId = formatPick[m.id];
      const result = (await browser.runtime.sendMessage({
        type: "DOWNLOAD_MEDIA",
        payload: { media: m, formatId },
      })) as { ok: boolean; method: string; error?: string };
      if (result.ok) showToast(`Queued via ${result.method}: ${m.title}`, "ok");
      else showToast(result.error || "Download failed", "error");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Error", "error");
    } finally {
      setBusy(false);
    }
  }

  async function downloadSelected() {
    const items = media.filter((m) => selected.has(m.id));
    if (!items.length) return;
    setBusy(true);
    try {
      const payload = items.map((m) => ({
        media: m,
        formatId: formatPick[m.id],
      }));
      const results = (await browser.runtime.sendMessage({
        type: "BATCH_DOWNLOAD",
        payload,
      })) as { ok: boolean }[];
      const ok = results.filter((r) => r.ok).length;
      showToast(`Started ${ok}/${results.length} downloads`, ok ? "ok" : "error");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "Batch failed", "error");
    } finally {
      setBusy(false);
    }
  }

  const companionLabel = useMemo(() => {
    if (companion?.toolsReady) return "Companion ready";
    if (companion) return "Companion connected (tools incomplete)";
    return "Companion offline — browser downloads only";
  }, [companion]);

  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <div className="brand-mark">SF</div>
          ShadowFetch
        </div>
        <div className="header-actions">
          <button className="icon-btn" title="Refresh" onClick={() => void refresh()}>
            ↻
          </button>
          <button
            className="icon-btn"
            title="Settings"
            onClick={() => void browser.runtime.sendMessage({ type: "OPEN_OPTIONS" })}
          >
            ⚙
          </button>
        </div>
      </header>

      <div className="status-bar">
        <span className={`dot ${companion?.toolsReady ? "ok" : companion ? "warn" : ""}`} />
        <span>{companionLabel}</span>
        {companion?.version && <span style={{ marginLeft: "auto" }}>v{companion.version}</span>}
      </div>

      {media.length > 0 && (
        <div className="toolbar">
          <button className="btn btn-ghost btn-sm" onClick={selectAll}>
            {selected.size === media.length ? "Deselect all" : "Select all"}
          </button>
          <div className="spacer" />
          <button
            className="btn btn-primary btn-sm"
            disabled={!selected.size || busy}
            onClick={() => void downloadSelected()}
          >
            Download selected ({selected.size})
          </button>
        </div>
      )}

      {loading ? (
        <div className="empty">Loading…</div>
      ) : media.length === 0 ? (
        <div className="empty">
          <div className="empty-icon">◎</div>
          <div>
            <strong style={{ color: "var(--text)" }}>No media detected</strong>
            <p style={{ marginTop: 6 }}>
              Play the video or reload the page. HLS/DASH streams appear when the player requests
              manifests.
            </p>
          </div>
          {tabTitle && (
            <p style={{ fontSize: 11, opacity: 0.7, maxWidth: 280 }}>Tab: {tabTitle}</p>
          )}
          <button
            className="btn btn-ghost btn-sm"
            onClick={async () => {
              const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
              if (!tab?.url) return;
              setBusy(true);
              try {
                const result = (await browser.runtime.sendMessage({
                  type: "DOWNLOAD_MEDIA",
                  payload: {
                    media: {
                      id: "page",
                      url: tab.url,
                      pageUrl: tab.url,
                      title: tab.title || "page",
                      kind: "unknown",
                      source: "manual",
                      formats: [
                        {
                          formatId: "best",
                          ext: "mp4",
                          hasVideo: true,
                          hasAudio: true,
                          qualityLabel: "best",
                        },
                      ],
                      detectedAt: Date.now(),
                    },
                    useCompanion: true,
                  },
                })) as { ok: boolean; error?: string };
                showToast(result.ok ? "Queued page URL in Companion" : result.error || "Failed", result.ok ? "ok" : "error");
              } finally {
                setBusy(false);
              }
            }}
          >
            Grab page URL (yt-dlp)
          </button>
        </div>
      ) : (
        <div className="media-list">
          {media.map((m) => (
            <MediaRow
              key={m.id}
              media={m}
              selected={selected.has(m.id)}
              formatId={formatPick[m.id]}
              onToggle={() => toggle(m.id)}
              onFormat={(fid) => setFormatPick((p) => ({ ...p, [m.id]: fid }))}
              onDownload={() => void downloadOne(m)}
              onPreview={() => setPreview(m)}
              busy={busy}
            />
          ))}
        </div>
      )}

      <footer className="footer">
        <span>Local · no telemetry</span>
        <span>{media.length} item{media.length === 1 ? "" : "s"}</span>
      </footer>

      {preview && (
        <div className="preview-overlay" onClick={() => setPreview(null)}>
          <div className="preview-box" onClick={(e) => e.stopPropagation()}>
            <video
              src={preview.formats.find((f) => f.url)?.url || preview.url}
              controls
              autoPlay
              playsInline
            />
            <div className="preview-bar">
              <span>{preview.title}</span>
              <button className="btn btn-ghost btn-sm" onClick={() => setPreview(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {toast && <div className={`toast ${toast.kind}`}>{toast.text}</div>}
    </div>
  );
}

/** One detected stream row: quality select defaults away from adaptive "playing" rungs. */
function MediaRow({
  media,
  selected,
  formatId,
  onToggle,
  onFormat,
  onDownload,
  onPreview,
  busy,
}: {
  media: DetectedMedia;
  selected: boolean;
  formatId?: string;
  onToggle: () => void;
  onFormat: (id: string) => void;
  onDownload: () => void;
  onPreview: () => void;
  busy: boolean;
}) {
  const formats = media.formats.length ? media.formats : [];
  // Default selection: highest real quality, never "playing-only" preview rung
  const defaultFmt =
    formats.find((f) => f.formatId === "best") ||
    [...formats]
      .filter((f) => f.note !== "playing-only")
      .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0))[0] ||
    formats[0] ||
    null;
  const selectedFmt =
    formats.find((f) => f.formatId === formatId) || defaultFmt;
  const qualityText = selectedFmt
    ? labelFormat(selectedFmt)
    : qualityRangeLabel(media);
  // Badge shows best *available* (not current player rung)
  const bestQ = (() => {
    const real = formats.filter((f) => f.note !== "playing-only" && f.formatId !== "playing");
    if (real.some((f) => f.height)) {
      const h = Math.max(...real.map((f) => f.height || 0));
      return qualityLabel({ hasVideo: true, hasAudio: true, height: h });
    }
    if (real.some((f) => f.formatId === "best")) return "best";
    return bestQualityLabel(media);
  })();
  const canPreview =
    media.kind === "mp4" ||
    media.kind === "webm" ||
    media.kind === "audio" ||
    Boolean(formats.find((f) => f.url && (f.ext === "mp4" || f.ext === "webm")));

  return (
    <div className={`media-item ${selected ? "selected" : ""}`}>
      <input type="checkbox" checked={selected} onChange={onToggle} />
      <div className="media-thumb" aria-hidden={!media.thumbnail}>
        {media.thumbnail ? (
          <img
            src={media.thumbnail}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={(e) => {
              (e.currentTarget as HTMLImageElement).style.display = "none";
              const parent = e.currentTarget.parentElement;
              if (parent) parent.classList.add("empty");
            }}
          />
        ) : (
          <span className="media-thumb-fallback">{media.kind === "audio" ? "♪" : "▶"}</span>
        )}
      </div>
      <div className="media-meta">
        <div className="media-title-row">
          <div className="media-title" title={media.title}>
            {media.title}
          </div>
          <span className="quality-pill" title={qualityText}>
            {selectedFmt?.height
              ? qualityLabel(selectedFmt)
              : bestQ}
          </span>
        </div>
        <div className="media-sub">
          <span className={`badge ${media.kind}`}>{media.kind}</span>
          {formats.length > 1 && (
            <span className="badge quality-range" title="Available qualities">
              {qualityRangeLabel(media)} · {formats.length} formats
            </span>
          )}
          {selectedFmt?.width && selectedFmt?.height && (
            <span className="badge dims">
              {selectedFmt.width}×{selectedFmt.height}
            </span>
          )}
          {selectedFmt?.fps ? <span className="badge">{selectedFmt.fps}fps</span> : null}
          {selectedFmt?.bitrate ? (
            <span className="badge">{formatBitrate(selectedFmt.bitrate)}</span>
          ) : null}
          {media.duration != null && Number.isFinite(media.duration) && (
            <span>{formatDuration(media.duration)}</span>
          )}
          {largestSize(formats) && <span>{formatBytes(largestSize(formats)!)}</span>}
        </div>
      </div>
      <div className="media-actions">
        {formats.length > 0 && (
          <select
            className="quality-select"
            value={formatId || defaultFmt?.formatId || formats[0].formatId}
            onChange={(e) => onFormat(e.target.value)}
            title="Select quality / format"
          >
            {formats.map((f) => (
              <option key={f.formatId} value={f.formatId}>
                {labelFormat(f)}
                {f.note === "playing-only" ? " ⚠ current only" : ""}
              </option>
            ))}
          </select>
        )}
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={onDownload}>
          Download
        </button>
        {canPreview && (
          <button className="btn btn-ghost btn-sm" onClick={onPreview}>
            Preview
          </button>
        )}
      </div>
    </div>
  );
}

function labelFormat(f: MediaFormat): string {
  const q =
    f.formatId === "best" || f.qualityLabel?.startsWith("best")
      ? f.qualityLabel || "best (source)"
      : f.note === "playing-only"
        ? f.qualityLabel || "playing"
        : f.height != null
          ? qualityLabel(f)
          : f.qualityLabel && f.qualityLabel !== "unknown"
            ? f.qualityLabel
            : f.hasVideo
              ? "video"
              : "audio";
  const parts = [q];
  if (f.width && f.height && f.note !== "playing-only") {
    parts.push(`${f.width}×${f.height}`);
  } else if (f.width && f.height && f.note === "playing-only") {
    parts.push(`now ${f.width}×${f.height}`);
  }
  if (f.ext && f.formatId !== "best") parts.push(f.ext.toUpperCase());
  if (f.fps) parts.push(`${f.fps}fps`);
  if (f.bitrate) parts.push(formatBitrate(f.bitrate));
  if (f.filesize) parts.push(formatBytes(f.filesize));
  return parts.join(" · ");
}

function formatBitrate(bps: number): string {
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`;
  if (bps >= 1000) return `${Math.round(bps / 1000)} kbps`;
  return `${bps} bps`;
}

function largestSize(formats: MediaFormat[]): number | undefined {
  const sizes = formats.map((f) => f.filesize).filter((n): n is number => typeof n === "number");
  if (!sizes.length) return undefined;
  return Math.max(...sizes);
}

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec)) return "";
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    return `${h}:${String(m % 60).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }
  return `${m}:${String(r).padStart(2, "0")}`;
}
