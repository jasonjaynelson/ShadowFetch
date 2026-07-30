/** Shared types & protocol between extension and companion app. */

// ── Media ──────────────────────────────────────────────────────────────

export type MediaKind =
  | "mp4"
  | "webm"
  | "hls"
  | "dash"
  | "blob"
  | "live"
  | "audio"
  | "unknown";

export type MediaSource =
  | "dom"
  | "network"
  | "mse"
  | "manifest"
  | "yt-dlp"
  | "manual";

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
  qualityLabel: string; // e.g. "1080p", "4K", "audio-only"
  url?: string;
  note?: string;
}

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
  headers?: Record<string, string>;
  cookies?: string;
  detectedAt: number;
  tabId?: number;
}

// ── Download queue ─────────────────────────────────────────────────────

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

export interface DownloadOptions {
  formatId?: string;
  quality?: string; // "best", "1080p", "720p", "audio"
  container?: OutputContainer;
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
  cookiesFromBrowser?: boolean;
}

export interface DownloadJob {
  id: string;
  mediaId?: string;
  url: string;
  pageUrl?: string;
  title: string;
  status: DownloadStatus;
  progress: number; // 0–100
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

export const NATIVE_HOST_NAME = "com.shadowfetch.companion";
export const PROTOCOL_VERSION = 1;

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
  useCompanion: boolean;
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

export function makeId(prefix = "sf"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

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
