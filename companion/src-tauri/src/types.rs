//! Domain types shared by the queue, download engine, and Tauri IPC.
//!
//! Serde uses camelCase so JSON matches the extension / web UI contract
//! (`@shadowfetch/shared`).

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use uuid::Uuid;

/// Persistent Companion preferences (output path, quality defaults, tooling).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub output_dir: String,
    pub default_quality: String,
    pub default_container: String,
    pub concurrent_downloads: u32,
    pub concurrent_fragments: u32,
    pub output_template: String,
    pub embed_thumbnail: bool,
    pub embed_metadata: bool,
    pub embed_subs: bool,
    pub sponsor_block: bool,
    pub auto_update_tools: bool,
    pub theme: String,
    pub notifications: bool,
    pub global_hotkey: String,
    pub max_history: u32,
    pub proxy: Option<String>,
}

impl Default for AppSettings {
    fn default() -> Self {
        // Prefer OS Downloads/ShadowFetch so users find files without opening settings
        let output_dir = dirs::download_dir()
            .or_else(dirs::home_dir)
            .map(|p| p.join("ShadowFetch").to_string_lossy().to_string())
            .unwrap_or_else(|| "ShadowFetch".into());
        Self {
            output_dir,
            default_quality: "best".into(),
            default_container: "mp4".into(),
            concurrent_downloads: 2,
            concurrent_fragments: 8,
            output_template: "%(title)s [%(id)s].%(ext)s".into(),
            embed_thumbnail: true,
            embed_metadata: true,
            embed_subs: false,
            sponsor_block: false,
            auto_update_tools: true,
            theme: "dark".into(),
            notifications: true,
            global_hotkey: "CommandOrControl+Shift+D".into(),
            max_history: 500,
            proxy: None,
        }
    }
}

impl AppSettings {
    /// XDG/config location for settings + queue-state (not the download output dir).
    pub fn config_dir() -> PathBuf {
        dirs::config_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("shadowfetch")
    }

    pub fn settings_path() -> PathBuf {
        Self::config_dir().join("settings.json")
    }

    /// Load settings or create defaults and ensure output/config dirs exist.
    pub fn load() -> Self {
        let path = Self::settings_path();
        if let Ok(data) = fs::read_to_string(&path) {
            if let Ok(s) = serde_json::from_str::<AppSettings>(&data) {
                let _ = fs::create_dir_all(&s.output_dir);
                return s;
            }
        }
        let s = Self::default();
        let _ = fs::create_dir_all(Self::config_dir());
        let _ = fs::create_dir_all(&s.output_dir);
        let _ = s.save();
        s
    }

    pub fn save(&self) -> Result<(), String> {
        let _ = fs::create_dir_all(Self::config_dir());
        let data = serde_json::to_string_pretty(self).map_err(|e| e.to_string())?;
        fs::write(Self::settings_path(), data).map_err(|e| e.to_string())
    }
}

/// Job lifecycle — mirrors extension `DownloadStatus` string values via serde.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum JobStatus {
    Queued,
    Extracting,
    Downloading,
    Merging,
    Processing,
    Paused,
    Completed,
    Failed,
    Cancelled,
}

/// Per-job yt-dlp overrides; `None` means inherit from [`AppSettings`].
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DownloadOptions {
    pub format_id: Option<String>,
    pub quality: Option<String>,
    pub container: Option<String>,
    pub output_template: Option<String>,
    pub output_dir: Option<String>,
    pub embed_subs: Option<bool>,
    pub embed_thumbnail: Option<bool>,
    pub embed_metadata: Option<bool>,
    pub extract_audio: Option<bool>,
    pub audio_format: Option<String>,
    pub trim_start: Option<f64>,
    pub trim_end: Option<f64>,
    pub sponsor_block: Option<bool>,
    pub concurrent_fragments: Option<u32>,
    pub rate_limit: Option<String>,
    /// Opt-in cookie import from a local browser profile (privacy-sensitive).
    pub cookies_from_browser: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadJob {
    pub id: String,
    pub url: String,
    pub page_url: Option<String>,
    pub title: String,
    pub status: JobStatus,
    pub progress: f64,
    pub speed_bps: Option<f64>,
    pub eta_seconds: Option<f64>,
    pub downloaded_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    pub output_path: Option<String>,
    pub error: Option<String>,
    pub options: DownloadOptions,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub priority: i32,
    pub logs: Vec<String>,
}

impl DownloadJob {
    pub fn new(url: String, title: String, options: DownloadOptions, page_url: Option<String>) -> Self {
        let now = Utc::now();
        Self {
            id: Uuid::new_v4().to_string(),
            url,
            page_url,
            title,
            status: JobStatus::Queued,
            progress: 0.0,
            speed_bps: None,
            eta_seconds: None,
            downloaded_bytes: None,
            total_bytes: None,
            output_path: None,
            error: None,
            options,
            created_at: now,
            updated_at: now,
            priority: 0,
            logs: Vec::new(),
        }
    }

    /// Append a log line; cap length so history files stay bounded.
    pub fn log(&mut self, line: impl Into<String>) {
        let line = line.into();
        tracing::info!(job = %self.id, "{line}");
        self.logs.push(line);
        if self.logs.len() > 200 {
            self.logs.drain(0..self.logs.len() - 200);
        }
        self.updated_at = Utc::now();
    }
}

/// Lightweight status payload for extension ping / UI sidebar.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanionStatus {
    pub version: String,
    pub yt_dlp_version: Option<String>,
    pub ffmpeg_version: Option<String>,
    pub tools_ready: bool,
    pub queue_length: usize,
    pub active_downloads: usize,
    pub output_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolsStatus {
    pub yt_dlp_path: Option<String>,
    pub yt_dlp_version: Option<String>,
    pub ffmpeg_path: Option<String>,
    pub ffmpeg_version: Option<String>,
    pub ready: bool,
}

/// Native messaging envelope (shared wire format with the extension).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NativeEnvelope {
    pub v: u32,
    pub id: String,
    #[serde(rename = "type")]
    pub msg_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub ts: i64,
}

/// Tauri / NM enqueue body.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnqueueRequest {
    pub url: String,
    pub title: Option<String>,
    pub options: Option<DownloadOptions>,
    pub page_url: Option<String>,
}
