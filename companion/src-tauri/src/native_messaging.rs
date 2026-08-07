//! Chrome / Firefox Native Messaging host registration.
//!
//! Writes host manifests that point browsers at `shadowfetch-nm-host` and
//! restrict Chrome origins to extension ids listed in
//! `~/.config/shadowfetch/extension-ids.json` (see `scripts/link-extension.mjs`).

use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tracing::info;

pub const HOST_NAME: &str = "com.shadowfetch.companion";

/// Install native messaging host manifests so browsers can spawn our NM host.
pub fn install_host_manifests(app: &AppHandle) -> Result<(), String> {
    let host_path = resolve_nm_host_path(app)?;
    let allowed_chrome_ids = load_allowed_origins();
    if allowed_chrome_ids.is_empty() {
        tracing::warn!(
            "no extension ids in ~/.config/shadowfetch/extension-ids.json — \
             run: node scripts/link-extension.mjs <id> (from chrome://extensions)"
        );
    }

    write_chrome_manifest(&host_path, &allowed_chrome_ids)?;
    write_firefox_manifest(&host_path)?;
    info!("native messaging manifests installed; host={}", host_path.display());
    Ok(())
}

/// Chrome requires explicit `allowed_origins`; empty list = host never connects.
fn load_allowed_origins() -> Vec<String> {
    let path = dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("shadowfetch/extension-ids.json");
    let Ok(data) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&data) else {
        return Vec::new();
    };
    v.get("ids")
        .and_then(|x| x.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|id| id.as_str())
                .map(|id| {
                    let id = id
                        .trim()
                        .trim_start_matches("chrome-extension://")
                        .trim_end_matches('/');
                    format!("chrome-extension://{id}/")
                })
                .collect()
        })
        .unwrap_or_default()
}

fn resolve_nm_host_path(app: &AppHandle) -> Result<PathBuf, String> {
    // Prefer sibling binary shadowfetch-nm-host next to main executable
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in ["shadowfetch-nm-host", "shadowfetch-nm-host.exe"] {
                let p = dir.join(name);
                if p.is_file() {
                    return Ok(p);
                }
            }
            // fallback: use main binary with --native-messaging flag
            return Ok(exe);
        }
    }
    let _ = app;
    Err("could not resolve native messaging host path".into())
}

fn write_chrome_manifest(host_path: &PathBuf, allowed: &[String]) -> Result<(), String> {
    let manifest = serde_json::json!({
        "name": HOST_NAME,
        "description": "ShadowFetch Companion native messaging host",
        "path": host_path.to_string_lossy(),
        "type": "stdio",
        "allowed_origins": allowed,
    });

    for dir in chrome_nm_dirs() {
        let _ = fs::create_dir_all(&dir);
        let path = dir.join(format!("{HOST_NAME}.json"));
        fs::write(&path, serde_json::to_string_pretty(&manifest).unwrap())
            .map_err(|e| format!("write {path:?}: {e}"))?;
        info!("wrote Chrome NM manifest {}", path.display());
    }
    Ok(())
}

fn write_firefox_manifest(host_path: &PathBuf) -> Result<(), String> {
    let manifest = serde_json::json!({
        "name": HOST_NAME,
        "description": "ShadowFetch Companion native messaging host",
        "path": host_path.to_string_lossy(),
        "type": "stdio",
        "allowed_extensions": ["shadowfetch@local"],
    });

    for dir in firefox_nm_dirs() {
        let _ = fs::create_dir_all(&dir);
        let path = dir.join(format!("{HOST_NAME}.json"));
        fs::write(&path, serde_json::to_string_pretty(&manifest).unwrap())
            .map_err(|e| format!("write {path:?}: {e}"))?;
        info!("wrote Firefox NM manifest {}", path.display());
    }
    Ok(())
}

/// Chromium-family per-user NativeMessagingHosts directories.
fn chrome_nm_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(target_os = "linux")]
    {
        if let Some(home) = dirs::home_dir() {
            dirs.push(home.join(".config/google-chrome/NativeMessagingHosts"));
            dirs.push(home.join(".config/chromium/NativeMessagingHosts"));
            dirs.push(home.join(".config/microsoft-edge/NativeMessagingHosts"));
            dirs.push(home.join(".config/BraveSoftware/Brave-Browser/NativeMessagingHosts"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            dirs.push(home.join("Library/Application Support/Google/Chrome/NativeMessagingHosts"));
            dirs.push(home.join("Library/Application Support/Chromium/NativeMessagingHosts"));
            dirs.push(home.join("Library/Application Support/Microsoft Edge/NativeMessagingHosts"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        // Windows uses registry; also write a file users can register.
        if let Some(data) = dirs::data_local_dir() {
            dirs.push(data.join("shadowfetch/native-messaging/chrome"));
        }
    }
    dirs
}

fn firefox_nm_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    #[cfg(target_os = "linux")]
    {
        if let Some(home) = dirs::home_dir() {
            dirs.push(home.join(".mozilla/native-messaging-hosts"));
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Some(home) = dirs::home_dir() {
            dirs.push(home.join("Library/Application Support/Mozilla/NativeMessagingHosts"));
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(data) = dirs::data_local_dir() {
            dirs.push(data.join("shadowfetch/native-messaging/firefox"));
        }
    }
    dirs
}

// Silence unused Manager import on some targets
#[allow(dead_code)]
fn _use_manager(app: &AppHandle) {
    let _ = app.path();
}
