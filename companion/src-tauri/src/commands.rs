//! Tauri command handlers — thin IPC surface over queue / tools / settings.
//!
//! Keep logic out of this module so the CLI and native-messaging host can share
//! the same `DownloadQueue` / `ToolManager` paths.

use crate::types::{
    AppSettings, CompanionStatus, DownloadJob, EnqueueRequest, ToolsStatus,
};
use crate::AppState;
use tauri::{AppHandle, State};

#[tauri::command]
pub fn get_status(state: State<'_, AppState>) -> CompanionStatus {
    let tools = state.tools.status();
    let settings = state.settings.read();
    CompanionStatus {
        version: env!("CARGO_PKG_VERSION").into(),
        yt_dlp_version: tools.yt_dlp_version,
        ffmpeg_version: tools.ffmpeg_version,
        tools_ready: tools.ready,
        queue_length: state.queue.queue_len(),
        active_downloads: state.queue.active_count(),
        output_dir: settings.output_dir.clone(),
    }
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> AppSettings {
    state.settings.read().clone()
}

#[tauri::command]
pub fn set_settings(state: State<'_, AppState>, settings: AppSettings) -> Result<AppSettings, String> {
    settings.save()?;
    *state.settings.write() = settings.clone();
    // Queue worker reads concurrent_downloads from its own settings handle
    state.queue.update_settings(settings.clone());
    Ok(settings)
}

#[tauri::command]
pub fn enqueue(state: State<'_, AppState>, req: EnqueueRequest) -> Result<DownloadJob, String> {
    let title = req
        .title
        .filter(|t| !t.trim().is_empty())
        .unwrap_or_else(|| req.url.clone());
    let options = req.options.unwrap_or_default();
    state.queue.enqueue(req.url, title, options, req.page_url)
}

#[tauri::command]
pub fn pause_job(state: State<'_, AppState>, id: String) -> Result<DownloadJob, String> {
    state.queue.pause(&id)
}

#[tauri::command]
pub fn resume_job(state: State<'_, AppState>, id: String) -> Result<DownloadJob, String> {
    state.queue.resume(&id)
}

#[tauri::command]
pub fn cancel_job(state: State<'_, AppState>, id: String) -> Result<DownloadJob, String> {
    state.queue.cancel(&id)
}

#[tauri::command]
pub fn prioritize_job(state: State<'_, AppState>, id: String) -> Result<DownloadJob, String> {
    state.queue.prioritize(&id)
}

#[tauri::command]
pub fn list_queue(state: State<'_, AppState>) -> Vec<DownloadJob> {
    state.queue.list()
}

#[tauri::command]
pub fn list_history(state: State<'_, AppState>) -> Vec<DownloadJob> {
    state.queue.history()
}

#[tauri::command]
pub fn clear_history(state: State<'_, AppState>) {
    state.queue.clear_history();
}

#[tauri::command]
pub fn tools_status(state: State<'_, AppState>) -> ToolsStatus {
    state.tools.status()
}

#[tauri::command]
pub async fn update_tools(state: State<'_, AppState>) -> Result<ToolsStatus, String> {
    state.tools.ensure_tools(true).await?;
    Ok(state.tools.status())
}

/// Open the configured output folder in the OS file manager.
#[tauri::command]
pub fn open_output_dir(_app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.settings.read().output_dir.clone();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // Cross-platform folder open without deprecated shell plugin API
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}
