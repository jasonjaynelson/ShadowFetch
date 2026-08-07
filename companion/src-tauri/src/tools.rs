//! Locate, download, and version-check yt-dlp / FFmpeg.
//!
//! Resolution order prefers managed installs under the local data dir, then
//! dev binaries, then PATH. FFmpeg is never auto-downloaded (large binary;
//! user installs or bundles it).

use crate::types::ToolsStatus;
use parking_lot::RwLock;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::process::Command;
use tracing::{info, warn};

const YTDLP_GITHUB: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download";

pub struct ToolManager {
    yt_dlp: RwLock<Option<PathBuf>>,
    ffmpeg: RwLock<Option<PathBuf>>,
    yt_dlp_ver: RwLock<Option<String>>,
    ffmpeg_ver: RwLock<Option<String>>,
}

impl ToolManager {
    pub fn new() -> Self {
        Self {
            yt_dlp: RwLock::new(None),
            ffmpeg: RwLock::new(None),
            yt_dlp_ver: RwLock::new(None),
            ffmpeg_ver: RwLock::new(None),
        }
    }

    /// Platform data dir for managed tool binaries (`…/shadowfetch/tools`).
    pub fn tools_dir() -> PathBuf {
        dirs::data_local_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join("shadowfetch")
            .join("tools")
    }

    /// Resolve tools; when `update` is true, self-update or download yt-dlp.
    pub async fn ensure_tools(&self, update: bool) -> Result<(), String> {
        let dir = Self::tools_dir();
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|e| e.to_string())?;

        // Prefer bundled binaries next to executable, then tools dir, then PATH
        let yt = self
            .resolve_binary("yt-dlp", &dir)
            .or_else(|| self.resolve_binary("yt-dlp.exe", &dir));
        let ff = self
            .resolve_binary("ffmpeg", &dir)
            .or_else(|| self.resolve_binary("ffmpeg.exe", &dir));

        if let Some(p) = yt {
            *self.yt_dlp.write() = Some(p.clone());
            let ver = version_of(&p, &["--version"]).await;
            *self.yt_dlp_ver.write() = ver;
            if update {
                let _ = self.update_ytdlp().await;
            }
        } else if update {
            self.download_ytdlp(&dir).await?;
        }

        if let Some(p) = ff {
            *self.ffmpeg.write() = Some(p.clone());
            let ver = version_of(&p, &["-version"]).await;
            *self.ffmpeg_ver.write() = ver;
        } else {
            // Try PATH only for ffmpeg; do not auto-download huge builds without consent
            if let Ok(p) = which::which("ffmpeg") {
                *self.ffmpeg.write() = Some(p.clone());
                let ver = version_of(&p, &["-version"]).await;
                *self.ffmpeg_ver.write() = ver;
            } else {
                warn!("ffmpeg not found — place binary in {:?}", dir);
            }
        }

        // Refresh yt-dlp path after possible download
        let missing_yt = self.yt_dlp.read().is_none();
        if missing_yt {
            if let Some(p) = self
                .resolve_binary("yt-dlp", &dir)
                .or_else(|| self.resolve_binary("yt-dlp.exe", &dir))
            {
                *self.yt_dlp.write() = Some(p.clone());
                let ver = version_of(&p, &["--version"]).await;
                *self.yt_dlp_ver.write() = ver;
            }
        }

        Ok(())
    }

    /// Search tools dir → dev paths → next-to-exe → PATH.
    fn resolve_binary(&self, name: &str, tools_dir: &Path) -> Option<PathBuf> {
        // 1) tools data dir
        let candidate = tools_dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
        // 2) companion/src-tauri/binaries (dev)
        if let Ok(cwd) = std::env::current_dir() {
            let dev = cwd.join("binaries").join(name);
            if dev.is_file() {
                return Some(dev);
            }
            let dev2 = cwd.join("src-tauri").join("binaries").join(name);
            if dev2.is_file() {
                return Some(dev2);
            }
        }
        // 3) next to executable
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                let p = dir.join(name);
                if p.is_file() {
                    return Some(p);
                }
                let p2 = dir.join("binaries").join(name);
                if p2.is_file() {
                    return Some(p2);
                }
            }
        }
        // 4) PATH
        which::which(name).ok()
    }

    async fn download_ytdlp(&self, dir: &Path) -> Result<(), String> {
        let (asset, dest_name) = ytdlp_asset_name();
        let url = format!("{YTDLP_GITHUB}/{asset}");
        let dest = dir.join(dest_name);
        info!("downloading yt-dlp from {url}");

        let client = reqwest::Client::builder()
            .user_agent("ShadowFetch/0.1")
            .build()
            .map_err(|e| e.to_string())?;

        let resp = client
            .get(&url)
            .send()
            .await
            .map_err(|e| e.to_string())?
            .error_for_status()
            .map_err(|e| e.to_string())?;

        let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
        tokio::fs::write(&dest, &bytes)
            .await
            .map_err(|e| e.to_string())?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = tokio::fs::metadata(&dest)
                .await
                .map_err(|e| e.to_string())?
                .permissions();
            perms.set_mode(0o755);
            tokio::fs::set_permissions(&dest, perms)
                .await
                .map_err(|e| e.to_string())?;
        }

        *self.yt_dlp.write() = Some(dest.clone());
        let ver = version_of(&dest, &["--version"]).await;
        *self.yt_dlp_ver.write() = ver;
        info!("yt-dlp installed at {:?}", dest);
        Ok(())
    }

    /// Prefer yt-dlp's own `-U`; fall back to a fresh release download.
    pub async fn update_ytdlp(&self) -> Result<(), String> {
        let path = self.yt_dlp.read().clone();
        if let Some(path) = path {
            // Prefer self-update
            let status = Command::new(&path)
                .arg("-U")
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .status()
                .await;
            if let Ok(s) = status {
                if s.success() {
                    let ver = version_of(&path, &["--version"]).await;
                    *self.yt_dlp_ver.write() = ver;
                    return Ok(());
                }
            }
        }
        let dir = Self::tools_dir();
        tokio::fs::create_dir_all(&dir)
            .await
            .map_err(|e| e.to_string())?;
        self.download_ytdlp(&dir).await
    }

    pub fn yt_dlp_path(&self) -> Option<PathBuf> {
        self.yt_dlp.read().clone()
    }

    pub fn ffmpeg_path(&self) -> Option<PathBuf> {
        self.ffmpeg.read().clone()
    }

    pub fn status(&self) -> ToolsStatus {
        ToolsStatus {
            yt_dlp_path: self.yt_dlp.read().as_ref().map(|p| p.display().to_string()),
            yt_dlp_version: self.yt_dlp_ver.read().clone(),
            ffmpeg_path: self.ffmpeg.read().as_ref().map(|p| p.display().to_string()),
            ffmpeg_version: self.ffmpeg_ver.read().clone(),
            // yt-dlp alone is enough to start; merge needs ffmpeg later
            ready: self.yt_dlp.read().is_some(),
        }
    }
}

async fn version_of(path: &Path, args: &[&str]) -> Option<String> {
    let output = Command::new(path)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().next().unwrap_or("").trim();
    if line.is_empty() {
        let err = String::from_utf8_lossy(&output.stderr);
        let line = err.lines().next().unwrap_or("").trim();
        if line.is_empty() {
            return None;
        }
        return Some(line.to_string());
    }
    // ffmpeg prints "ffmpeg version X"
    if let Some(rest) = line.strip_prefix("ffmpeg version ") {
        return Some(rest.split_whitespace().next().unwrap_or(rest).to_string());
    }
    Some(line.to_string())
}

fn ytdlp_asset_name() -> (&'static str, &'static str) {
    #[cfg(target_os = "windows")]
    {
        ("yt-dlp.exe", "yt-dlp.exe")
    }
    #[cfg(target_os = "macos")]
    {
        // universal binary preferred when available
        ("yt-dlp_macos", "yt-dlp")
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        ("yt-dlp_linux", "yt-dlp")
    }
}
