//! ShadowFetch Companion — Tauri desktop host for yt-dlp downloads.
//!
//! Boots tools, queue worker, system tray, and native-messaging manifests so
//! the browser extension can enqueue jobs without embedding download logic.

mod commands;
mod download;
mod native_messaging;
mod queue;
mod tools;
mod types;

use parking_lot::RwLock;
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WindowEvent,
};
use tracing_subscriber::EnvFilter;

use crate::queue::DownloadQueue;
use crate::tools::ToolManager;
use crate::types::AppSettings;

/// Shared app state injected into every Tauri command.
pub struct AppState {
    pub queue: Arc<DownloadQueue>,
    pub tools: Arc<ToolManager>,
    pub settings: Arc<RwLock<AppSettings>>,
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let settings = AppSettings::load();
    let tools = Arc::new(ToolManager::new());
    let queue = Arc::new(DownloadQueue::new(tools.clone(), settings.clone()));

    let state = AppState {
        queue: queue.clone(),
        tools: tools.clone(),
        settings: Arc::new(RwLock::new(settings)),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(state)
        .setup(move |app| {
            // Ensure yt-dlp/ffmpeg exist before the first enqueue from the extension
            let tools_bg = tools.clone();
            let settings_bg = app.state::<AppState>().settings.clone();
            tauri::async_runtime::spawn(async move {
                let auto = settings_bg.read().auto_update_tools;
                if auto {
                    if let Err(e) = tools_bg.ensure_tools(true).await {
                        tracing::warn!("tool bootstrap: {e}");
                    }
                } else {
                    let _ = tools_bg.ensure_tools(false).await;
                }
            });

            // Queue worker runs for the process lifetime
            let q = queue.clone();
            tauri::async_runtime::spawn(async move {
                q.run_loop().await;
            });

            // System tray: companion is meant to stay resident for native messaging
            let show_i = MenuItem::with_id(app, "show", "Show ShadowFetch", true, None::<&str>)?;
            let quit_i = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_i, &quit_i])?;

            let _tray = TrayIconBuilder::new()
                .icon(app.default_window_icon().unwrap().clone())
                .menu(&menu)
                .tooltip("ShadowFetch Companion")
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "quit" => app.exit(0),
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show();
                            let _ = w.set_focus();
                        }
                    }
                })
                .build(app)?;

            // Close → hide: killing the process would drop the NM host registration path
            if let Some(window) = app.get_webview_window("main") {
                let window_ = window.clone();
                window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = window_.hide();
                    }
                });
            }

            // Register native messaging host manifests for browsers
            if let Err(e) = native_messaging::install_host_manifests(app.handle()) {
                tracing::warn!("native messaging install: {e}");
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_status,
            commands::get_settings,
            commands::set_settings,
            commands::enqueue,
            commands::pause_job,
            commands::resume_job,
            commands::cancel_job,
            commands::prioritize_job,
            commands::list_queue,
            commands::list_history,
            commands::clear_history,
            commands::tools_status,
            commands::update_tools,
            commands::open_output_dir,
        ])
        .run(tauri::generate_context!())
        .expect("error while running ShadowFetch Companion");
}
