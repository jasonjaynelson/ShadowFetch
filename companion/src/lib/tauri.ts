/**
 * Typed wrappers around Tauri `invoke` commands.
 *
 * When opened as a plain Vite page (no webview), mocks keep the UI workable
 * for layout/dev without a Rust backend.
 */
import { invoke } from "@tauri-apps/api/core";

export interface DownloadOptions {
  formatId?: string;
  quality?: string;
  container?: string;
  outputDir?: string;
  embedSubs?: boolean;
  embedThumbnail?: boolean;
  embedMetadata?: boolean;
  extractAudio?: boolean;
  audioFormat?: string;
  sponsorBlock?: boolean;
  concurrentFragments?: number;
  cookiesFromBrowser?: boolean;
}

export interface DownloadJob {
  id: string;
  url: string;
  pageUrl?: string;
  title: string;
  status: string;
  progress: number;
  speedBps?: number;
  etaSeconds?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  outputPath?: string;
  error?: string;
  options: DownloadOptions;
  createdAt: string;
  updatedAt: string;
  priority: number;
  logs: string[];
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

export interface AppSettings {
  outputDir: string;
  defaultQuality: string;
  defaultContainer: string;
  concurrentDownloads: number;
  concurrentFragments: number;
  outputTemplate: string;
  embedThumbnail: boolean;
  embedMetadata: boolean;
  embedSubs: boolean;
  sponsorBlock: boolean;
  autoUpdateTools: boolean;
  theme: string;
  notifications: boolean;
  globalHotkey: string;
  maxHistory: number;
  proxy?: string;
}

export interface ToolsStatus {
  ytDlpPath?: string;
  ytDlpVersion?: string;
  ffmpegPath?: string;
  ffmpegVersion?: string;
  ready: boolean;
}

/** Detect if running inside Tauri webview. */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function getStatus(): Promise<CompanionStatus> {
  if (!isTauri()) return mockStatus();
  return invoke("get_status");
}

export async function getSettings(): Promise<AppSettings> {
  if (!isTauri()) return mockSettings();
  return invoke("get_settings");
}

export async function setSettings(settings: AppSettings): Promise<AppSettings> {
  if (!isTauri()) return settings;
  return invoke("set_settings", { settings });
}

export async function enqueue(
  url: string,
  title?: string,
  options?: DownloadOptions
): Promise<DownloadJob> {
  if (!isTauri()) {
    return {
      id: `mock_${Date.now()}`,
      url,
      title: title || url,
      status: "queued",
      progress: 0,
      options: options || {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      priority: 0,
      logs: ["Queued (browser preview mode)"],
    };
  }
  return invoke("enqueue", {
    req: { url, title, options, pageUrl: url },
  });
}

export async function listQueue(): Promise<DownloadJob[]> {
  if (!isTauri()) return [];
  return invoke("list_queue");
}

export async function listHistory(): Promise<DownloadJob[]> {
  if (!isTauri()) return [];
  return invoke("list_history");
}

export async function pauseJob(id: string): Promise<DownloadJob> {
  return invoke("pause_job", { id });
}

export async function resumeJob(id: string): Promise<DownloadJob> {
  return invoke("resume_job", { id });
}

export async function cancelJob(id: string): Promise<DownloadJob> {
  return invoke("cancel_job", { id });
}

export async function prioritizeJob(id: string): Promise<DownloadJob> {
  return invoke("prioritize_job", { id });
}

export async function clearHistory(): Promise<void> {
  if (!isTauri()) return;
  return invoke("clear_history");
}

export async function toolsStatus(): Promise<ToolsStatus> {
  if (!isTauri()) return { ready: false };
  return invoke("tools_status");
}

export async function updateTools(): Promise<ToolsStatus> {
  if (!isTauri()) return { ready: false };
  return invoke("update_tools");
}

export async function openOutputDir(): Promise<void> {
  if (!isTauri()) return;
  return invoke("open_output_dir");
}

function mockStatus(): CompanionStatus {
  return {
    version: "0.1.0-dev",
    toolsReady: false,
    queueLength: 0,
    activeDownloads: 0,
    outputDir: "~/Downloads/ShadowFetch",
  };
}

function mockSettings(): AppSettings {
  return {
    outputDir: "~/Downloads/ShadowFetch",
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
}
