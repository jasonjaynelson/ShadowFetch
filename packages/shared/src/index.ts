/**
 * Shared types & protocol between the browser extension and Companion app.
 *
 * Keep field names stable: this package is the contract for native messaging
 * (camelCase JSON) and chrome.storage. Changing shapes requires coordinated
 * bumps of {@link PROTOCOL_VERSION} and both sides.
 */

// ── Media ──────────────────────────────────────────────────────────────

/** How a stream is packaged on the wire (affects download path: browser vs yt-dlp). */
export type MediaKind =
  | "mp4"
  | "webm"
  | "hls"
  | "dash"
  | "blob"
  | "live"
  | "audio"
  | "unknown";

/** Where detection originated — used when merging duplicates (prefer richer sources). */
export type MediaSource =
  | "dom"
  | "network"
  | "mse"
  | "manifest"
  | "yt-dlp"
  | "manual";

/** One selectable quality/format rung (or synthetic "best" / "playing-only" slots). */
export interface MediaFormat {
  formatId: string;
  ext: string;
  width?: number;
  height?: number;
  fps?: number;
  vcodec?: string;
  acodec?: string;
  bitrate?: number;
  filesize?: number;
  tbr?: number;
  protocol?: string;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Human label for UI, e.g. "1080p", "4K", "audio-only". */
  qualityLabel: string;
  url?: string;
  /** Intent tags like "playing-only" or "manifest" — not free-form UI text. */
  note?: string;
}

/** A single detected stream on a page (may carry multiple {@link MediaFormat}s). */
export interface DetectedMedia {
  id: string;
  url: string;
  pageUrl: string;
  title: string;
  kind: MediaKind;
  source: MediaSource;
  formats: MediaFormat[];
  duration?: number;
  thumbnail?: string;
  mimeType?: string;
  /** Request headers observed at discovery time (cookies often separate). */
  headers?: Record<string, string>;
  cookies?: string;
  detectedAt: number;
  tabId?: number;
}

// ── Download queue ─────────────────────────────────────────────────────

/** Lifecycle of a Companion (or browser) download job. */
export type DownloadStatus =
  | "queued"
  | "extracting"
  | "downloading"
  | "merging"
  | "processing"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export type OutputContainer = "mp4" | "mkv" | "webm" | "mp3" | "m4a" | "opus" | "best";

/** Per-job yt-dlp / post-process options (job fields override Companion defaults). */
export interface DownloadOptions {
  formatId?: string;
  /** "best", height like "1080p", or "audio". */
  quality?: string;
  container?: OutputContainer;
  /** yt-dlp output template; empty falls back to Companion settings. */
  outputTemplate?: string;
  outputDir?: string;
  embedSubs?: boolean;
  embedThumbnail?: boolean;
  embedMetadata?: boolean;
  extractAudio?: boolean;
  audioFormat?: "mp3" | "m4a" | "opus" | "flac";
  trimStart?: number;
  trimEnd?: number;
  sponsorBlock?: boolean;
  sponsorBlockCategories?: string[];
  concurrentFragments?: number;
  rateLimit?: string;
  /** Opt-in: pull cookies from a local browser profile (privacy-sensitive). */
  cookiesFromBrowser?: boolean;
}

export interface DownloadJob {
  id: string;
  mediaId?: string;
  url: string;
  pageUrl?: string;
  title: string;
  status: DownloadStatus;
  /** 0–100; Companion parses yt-dlp progress lines. */
  progress: number;
  speedBps?: number;
  etaSeconds?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  outputPath?: string;
  error?: string;
  options: DownloadOptions;
  createdAt: number;
  updatedAt: number;
  priority: number;
  logs: string[];
}

// ── Native messaging protocol ──────────────────────────────────────────

/** Browser native-messaging host id; must match installed NM manifests. */
export const NATIVE_HOST_NAME = "com.shadowfetch.companion";

/**
 * Envelope protocol version. Bump only when wire shape is incompatible;
 * both extension and host check {@link NativeEnvelope.v}.
 */
export const PROTOCOL_VERSION = 1;

/** Request/response types on the extension ↔ Companion native channel. */
export type NativeMessageType =
  | "ping"
  | "pong"
  | "status"
  | "detect"
  | "enqueue"
  | "pause"
  | "resume"
  | "cancel"
  | "prioritize"
  | "list_queue"
  | "list_history"
  | "clear_history"
  | "get_settings"
  | "set_settings"
  | "progress"
  | "job_update"
  | "error"
  | "install_tools"
  | "tools_status"
  | "export_cookies"
  | "grab_url";

/**
 * Framed native-messaging body. Correlation uses `id` (request/response);
 * unsolicited updates (progress) still carry an id for routing.
 */
export interface NativeEnvelope<T = unknown> {
  v: typeof PROTOCOL_VERSION;
  id: string;
  type: NativeMessageType;
  payload?: T;
  error?: string;
  ts: number;
}

export interface CompanionStatus {
  version: string;
  ytDlpVersion?: string;
  ffmpegVersion?: string;
  toolsReady: boolean;
  queueLength: number;
  activeDownloads: number;
  outputDir: string;
}

export interface CompanionSettings {
  outputDir: string;
  defaultQuality: string;
  defaultContainer: OutputContainer;
  concurrentDownloads: number;
  concurrentFragments: number;
  outputTemplate: string;
  embedThumbnail: boolean;
  embedMetadata: boolean;
  embedSubs: boolean;
  sponsorBlock: boolean;
  autoUpdateTools: boolean;
  theme: "dark" | "light" | "system";
  notifications: boolean;
  globalHotkey: string;
  maxHistory: number;
  proxy?: string;
}

export const DEFAULT_COMPANION_SETTINGS: CompanionSettings = {
  outputDir: "",
  defaultQuality: "best",
  defaultContainer: "mp4",
  concurrentDownloads: 2,
  concurrentFragments: 8,
  outputTemplate: "%(title)s [%(id)s].%(ext)s",
  embedThumbnail: true,
  embedMetadata: true,
  embedSubs: false,
  sponsorBlock: false,
  autoUpdateTools: true,
  theme: "dark",
  notifications: true,
  globalHotkey: "CommandOrControl+Shift+D",
  maxHistory: 500,
};

// ── Extension settings ─────────────────────────────────────────────────

export interface ExtensionSettings {
  defaultQuality: string;
  autoDetect: boolean;
  showBadge: boolean;
  darkMode: boolean | "system";
  language: string;
  /** Prefer Companion for adaptive streams when connected. */
  useCompanion: boolean;
  /**
   * Never download YouTube via chrome.downloads / direct endpoints —
   * force yt-dlp in Companion (ToS / reliability).
   */
  blockYouTubeInExtension: boolean;
  minMediaDuration: number;
  ignoredDomains: string[];
  keyboardShortcuts: {
    openPopup: string;
    downloadBest: string;
  };
}

export const DEFAULT_EXTENSION_SETTINGS: ExtensionSettings = {
  defaultQuality: "best",
  autoDetect: true,
  showBadge: true,
  darkMode: "system",
  language: "en",
  useCompanion: true,
  blockYouTubeInExtension: true,
  minMediaDuration: 0,
  ignoredDomains: [],
  keyboardShortcuts: {
    openPopup: "Alt+Shift+D",
    downloadBest: "Alt+Shift+S",
  },
};

// ── Helpers ────────────────────────────────────────────────────────────

/** Collision-resistant id for media rows, jobs, and message correlation. */
export function makeId(prefix = "sf"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Map height/codecs to a short UI label. Thresholds match common marketing
 * names (4K/8K) rather than exact pixel buckets alone.
 */
export function qualityLabel(fmt: Partial<MediaFormat>): string {
  if (!fmt.hasVideo && fmt.hasAudio) return "audio-only";
  const h = fmt.height ?? 0;
  if (h >= 4320) return "8K";
  if (h >= 2160) return "4K";
  if (h >= 1440) return "1440p";
  if (h >= 1080) return "1080p";
  if (h >= 720) return "720p";
  if (h >= 480) return "480p";
  if (h >= 360) return "360p";
  if (h >= 240) return "240p";
  if (h > 0) return `${h}p`;
  return fmt.ext?.toUpperCase() || "unknown";
}

/** True for YouTube hostnames that should take the Companion-only policy path. */
export function isYouTube(url: string): boolean {
  try {
    const h = new URL(url).hostname.replace(/^www\./, "");
    return (
      h === "youtube.com" ||
      h === "youtu.be" ||
      h === "m.youtube.com" ||
      h === "music.youtube.com" ||
      h.endsWith(".youtube.com")
    );
  } catch {
    return false;
  }
}

/**
 * Strip characters illegal on common filesystems and trim length so downloads
 * don't fail on OS path limits.
 */
export function sanitizeFilename(name: string, maxLen = 180): string {
  return name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .replace(/[. ]+$/, "") || "download";
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

export function formatSpeed(bps: number): string {
  return `${formatBytes(bps)}/s`;
}

export function formatEta(seconds?: number): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
    return `${m}m ${s}s`;
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}
