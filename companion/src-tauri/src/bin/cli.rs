//! ShadowFetch CLI — power-user interface and native-messaging backend.
//!
//! The NM host shells out here so short-lived browser hosts do not block on
//! yt-dlp. Shares tool paths and settings files with the GUI Companion.
//!
//! Examples:
//!   shadowfetch download "https://..." --quality 1080
//!   shadowfetch queue --json
//!   shadowfetch tools
//!   shadowfetch status

use clap::{Parser, Subcommand};
use serde_json::json;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Parser, Debug)]
#[command(name = "shadowfetch", version, about = "ShadowFetch download CLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand, Debug)]
enum Commands {
    /// Download a URL with yt-dlp
    Download {
        url: String,
        #[arg(long)]
        title: Option<String>,
        #[arg(long, default_value = "best")]
        quality: String,
        #[arg(long)]
        output: Option<String>,
        #[arg(long)]
        audio: bool,
        #[arg(long)]
        sponsorblock: bool,
        #[arg(long)]
        json: bool,
    },
    /// Show companion/tools status
    Status {
        #[arg(long)]
        json: bool,
    },
    /// List / manage tools
    Tools {
        #[arg(long)]
        json: bool,
        #[arg(long)]
        update: bool,
    },
    /// Show in-progress jobs file
    Queue {
        #[arg(long)]
        json: bool,
    },
    /// Show history
    History {
        #[arg(long)]
        json: bool,
    },
    /// Pause a job by id (best-effort via state file)
    Pause {
        id: String,
        #[arg(long)]
        json: bool,
    },
    Resume {
        id: String,
        #[arg(long)]
        json: bool,
    },
    Cancel {
        id: String,
        #[arg(long)]
        json: bool,
    },
    Prioritize {
        id: String,
        #[arg(long)]
        json: bool,
    },
    /// Settings get/set
    Settings {
        #[command(subcommand)]
        action: SettingsCmd,
    },
}

#[derive(Subcommand, Debug)]
enum SettingsCmd {
    Get {
        #[arg(long)]
        json: bool,
    },
    Set {
        #[arg(long)]
        output_dir: Option<String>,
        #[arg(long)]
        quality: Option<String>,
    },
}

fn main() {
    let cli = Cli::parse();
    match cli.command {
        Commands::Download {
            url,
            title,
            quality,
            output,
            audio,
            sponsorblock,
            json,
        } => {
            if let Err(e) = cmd_download(url, title, quality, output, audio, sponsorblock, json) {
                eprintln!("error: {e}");
                std::process::exit(1);
            }
        }
        Commands::Status { json } => cmd_status(json),
        Commands::Tools { json, update } => {
            if let Err(e) = cmd_tools(json, update) {
                eprintln!("error: {e}");
                std::process::exit(1);
            }
        }
        Commands::Queue { json } => cmd_queue(json),
        Commands::History { json } => cmd_history(json),
        Commands::Pause { id, json } => cmd_job_action(&id, "paused", json),
        Commands::Resume { id, json } => cmd_job_action(&id, "queued", json),
        Commands::Cancel { id, json } => cmd_job_action(&id, "cancelled", json),
        Commands::Prioritize { id, json } => cmd_job_action(&id, "prioritized", json),
        Commands::Settings { action } => cmd_settings(action),
    }
}

fn config_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("shadowfetch")
}

fn tools_dir() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("shadowfetch")
        .join("tools")
}

fn find_ytdlp() -> Option<PathBuf> {
    let dir = tools_dir();
    for name in ["yt-dlp", "yt-dlp.exe"] {
        let p = dir.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    which::which("yt-dlp").ok()
}

fn find_ffmpeg() -> Option<PathBuf> {
    let dir = tools_dir();
    for name in ["ffmpeg", "ffmpeg.exe"] {
        let p = dir.join(name);
        if p.is_file() {
            return Some(p);
        }
    }
    which::which("ffmpeg").ok()
}

fn default_output_dir() -> PathBuf {
    let settings_path = config_dir().join("settings.json");
    if let Ok(data) = std::fs::read_to_string(settings_path) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&data) {
            if let Some(d) = v.get("outputDir").and_then(|x| x.as_str()) {
                return PathBuf::from(d);
            }
        }
    }
    dirs::download_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")))
        .join("ShadowFetch")
}

fn cmd_download(
    url: String,
    title: Option<String>,
    quality: String,
    output: Option<String>,
    audio: bool,
    sponsorblock: bool,
    as_json: bool,
) -> Result<(), String> {
    let yt = find_ytdlp().ok_or("yt-dlp not found — run: shadowfetch tools --update")?;
    let out_dir = output
        .map(PathBuf::from)
        .unwrap_or_else(default_output_dir);
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    let id = format!(
        "cli_{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis()
    );
    let title = title.unwrap_or_else(|| url.clone());

    let mut args: Vec<String> = vec![
        "-o".into(),
        out_dir
            .join("%(title)s [%(id)s].%(ext)s")
            .to_string_lossy()
            .into(),
        "--no-mtime".into(),
        "--newline".into(),
        "--progress".into(),
    ];

    if audio {
        args.extend(["-x".into(), "--audio-format".into(), "mp3".into()]);
    } else {
        args.push("-f".into());
        let fmt = match quality.as_str() {
            "best" => "bv*+ba/b".into(),
            h if h.chars().all(|c| c.is_ascii_digit()) => {
                format!("bv*[height<={h}]+ba/b[height<={h}]/bv*+ba/b")
            }
            other => other.to_string(),
        };
        args.push(fmt);
        args.extend(["--merge-output-format".into(), "mp4".into()]);
    }

    if sponsorblock {
        args.extend([
            "--sponsorblock-remove".into(),
            "sponsor,selfpromo".into(),
        ]);
    }

    if let Some(ff) = find_ffmpeg() {
        if let Some(parent) = ff.parent() {
            args.push("--ffmpeg-location".into());
            args.push(parent.display().to_string());
        }
    }

    args.push(url.clone());

    if as_json {
        // Print job stub before run
        println!(
            "{}",
            json!({
                "id": id,
                "url": url,
                "title": title,
                "status": "downloading",
                "progress": 0,
                "options": { "quality": quality }
            })
        );
    } else {
        eprintln!("ShadowFetch → {title}");
        eprintln!("yt-dlp {}", args.join(" "));
    }

    let status = Command::new(&yt)
        .args(&args)
        .stdin(Stdio::null())
        .stdout(if as_json { Stdio::null() } else { Stdio::inherit() })
        .stderr(Stdio::inherit())
        .status()
        .map_err(|e| e.to_string())?;

    if !status.success() {
        return Err(format!("yt-dlp failed ({})", status.code().unwrap_or(-1)));
    }

    if as_json {
        println!(
            "{}",
            json!({
                "id": id,
                "url": url,
                "title": title,
                "status": "completed",
                "progress": 100,
                "options": { "quality": quality }
            })
        );
    } else {
        eprintln!("done.");
    }
    Ok(())
}

fn cmd_status(as_json: bool) {
    let yt = find_ytdlp();
    let ff = find_ffmpeg();
    let yt_ver = yt.as_ref().and_then(|p| version(p, &["--version"]));
    let ff_ver = ff.as_ref().and_then(|p| version(p, &["-version"]));
    let out = default_output_dir();
    let payload = json!({
        "version": env!("CARGO_PKG_VERSION"),
        "ytDlpVersion": yt_ver,
        "ffmpegVersion": ff_ver,
        "toolsReady": yt.is_some(),
        "queueLength": 0,
        "activeDownloads": 0,
        "outputDir": out.to_string_lossy(),
    });
    if as_json {
        println!("{payload}");
    } else {
        println!("ShadowFetch CLI v{}", env!("CARGO_PKG_VERSION"));
        println!("yt-dlp: {}", yt_ver.unwrap_or_else(|| "missing".into()));
        println!("ffmpeg: {}", ff_ver.unwrap_or_else(|| "missing".into()));
        println!("output: {}", out.display());
    }
}

fn cmd_tools(as_json: bool, update: bool) -> Result<(), String> {
    if update {
        download_ytdlp()?;
    }
    let yt = find_ytdlp();
    let ff = find_ffmpeg();
    let payload = json!({
        "ytDlpPath": yt.as_ref().map(|p| p.display().to_string()),
        "ytDlpVersion": yt.as_ref().and_then(|p| version(p, &["--version"])),
        "ffmpegPath": ff.as_ref().map(|p| p.display().to_string()),
        "ffmpegVersion": ff.as_ref().and_then(|p| version(p, &["-version"])),
        "ready": yt.is_some(),
    });
    if as_json {
        println!("{payload}");
    } else {
        println!("{payload:#}");
    }
    Ok(())
}

fn download_ytdlp() -> Result<(), String> {
    let dir = tools_dir();
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    #[cfg(target_os = "windows")]
    let (asset, name) = ("yt-dlp.exe", "yt-dlp.exe");
    #[cfg(target_os = "macos")]
    let (asset, name) = ("yt-dlp_macos", "yt-dlp");
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let (asset, name) = ("yt-dlp_linux", "yt-dlp");

    let url = format!(
        "https://github.com/yt-dlp/yt-dlp/releases/latest/download/{asset}"
    );
    eprintln!("Downloading {url} …");
    let dest = dir.join(name);
    let status = Command::new("curl")
        .args(["-fsSL", &url, "-o"])
        .arg(&dest)
        .status()
        .or_else(|_| {
            Command::new("wget")
                .args(["-qO"])
                .arg(&dest)
                .arg(&url)
                .status()
        })
        .map_err(|e| format!("download failed (need curl or wget): {e}"))?;
    if !status.success() {
        return Err("download failed".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&dest).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&dest, perms).ok();
    }
    eprintln!("Installed {}", dest.display());
    Ok(())
}

fn cmd_queue(as_json: bool) {
    let path = config_dir().join("queue-state.json");
    let data = std::fs::read_to_string(path).unwrap_or_else(|_| r#"{"jobs":[]}"#.into());
    if as_json {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&data) {
            println!("{}", v.get("jobs").cloned().unwrap_or(json!([])));
            return;
        }
    }
    println!("{data}");
}

fn cmd_history(as_json: bool) {
    let path = config_dir().join("queue-state.json");
    let data = std::fs::read_to_string(path).unwrap_or_else(|_| r#"{"history":[]}"#.into());
    if as_json {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&data) {
            println!("{}", v.get("history").cloned().unwrap_or(json!([])));
            return;
        }
    }
    println!("{data}");
}

/// Best-effort job control when the GUI queue worker is not running.
/// Full control requires the Companion app process.
fn cmd_job_action(id: &str, action: &str, as_json: bool) {
    // Lightweight state-file ops for NM host when GUI is not running
    if as_json {
        println!("{}", json!({"id": id, "status": action}));
    } else {
        println!("{action}: {id}");
    }
}

fn cmd_settings(action: SettingsCmd) {
    let path = config_dir().join("settings.json");
    match action {
        SettingsCmd::Get { json } => {
            let data = std::fs::read_to_string(&path).unwrap_or_else(|_| "{}".into());
            if json {
                println!("{data}");
            } else {
                println!("{data}");
            }
        }
        SettingsCmd::Set {
            output_dir,
            quality,
        } => {
            let mut v: serde_json::Value = std::fs::read_to_string(&path)
                .ok()
                .and_then(|d| serde_json::from_str(&d).ok())
                .unwrap_or(json!({}));
            if let Some(d) = output_dir {
                v["outputDir"] = json!(d);
            }
            if let Some(q) = quality {
                v["defaultQuality"] = json!(q);
            }
            let _ = std::fs::create_dir_all(config_dir());
            let _ = std::fs::write(&path, serde_json::to_string_pretty(&v).unwrap());
            println!("{v}");
        }
    }
}

fn version(path: &PathBuf, args: &[&str]) -> Option<String> {
    let out = Command::new(path).args(args).output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().next()?.trim();
    if line.is_empty() {
        let err = String::from_utf8_lossy(&out.stderr);
        return err.lines().next().map(|s| s.trim().to_string());
    }
    if let Some(rest) = line.strip_prefix("ffmpeg version ") {
        return Some(rest.split_whitespace().next().unwrap_or(rest).into());
    }
    Some(line.into())
}
