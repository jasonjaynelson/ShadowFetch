//! Native Messaging host — stdio JSON protocol with the browser extension.
//!
//! Message framing: 4-byte little-endian length + UTF-8 JSON body (Chrome/Firefox).
//! This process is short-lived per connection; heavy work is delegated to the
//! `shadowfetch` CLI so downloads survive host recycle.

use byteorder::{LittleEndian, ReadBytesExt, WriteBytesExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::process::Command;

const VERSION: &str = env!("CARGO_PKG_VERSION");
const PROTOCOL_V: u32 = 1;

#[derive(Debug, Deserialize)]
struct EnvelopeIn {
    v: Option<u32>,
    id: String,
    #[serde(rename = "type")]
    msg_type: String,
    payload: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
struct EnvelopeOut {
    v: u32,
    id: String,
    #[serde(rename = "type")]
    msg_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    payload: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    ts: i64,
}

fn main() {
    // stdout is the NM wire; never print logs there
    let _ = init_log();

    let stdin = io::stdin();
    let mut stdin = stdin.lock();
    let stdout = io::stdout();
    let mut stdout = stdout.lock();

    loop {
        let msg = match read_message(&mut stdin) {
            Ok(m) => m,
            Err(_) => break,
        };

        let env: EnvelopeIn = match serde_json::from_slice(&msg) {
            Ok(e) => e,
            Err(e) => {
                let _ = write_message(
                    &mut stdout,
                    &EnvelopeOut {
                        v: PROTOCOL_V,
                        id: "err".into(),
                        msg_type: "error".into(),
                        payload: None,
                        error: Some(e.to_string()),
                        ts: now_ms(),
                    },
                );
                continue;
            }
        };

        let response = handle(&env);
        if write_message(&mut stdout, &response).is_err() {
            break;
        }
    }
}

fn handle(env: &EnvelopeIn) -> EnvelopeOut {
    let reply = |msg_type: &str, payload: Option<serde_json::Value>, error: Option<String>| {
        EnvelopeOut {
            v: PROTOCOL_V,
            id: env.id.clone(),
            msg_type: msg_type.into(),
            payload,
            error,
            ts: now_ms(),
        }
    };

    match env.msg_type.as_str() {
        "ping" => {
            let status = companion_status();
            reply("pong", Some(status), None)
        }
        "status" => reply("status", Some(companion_status()), None),
        "enqueue" => match enqueue_via_cli(env.payload.as_ref()) {
            Ok(job) => reply("enqueue", Some(job), None),
            Err(e) => reply("error", None, Some(e)),
        },
        "list_queue" => match run_cli_json(&["queue", "--json"]) {
            Ok(v) => reply("list_queue", Some(v), None),
            Err(e) => reply("error", None, Some(e)),
        },
        "list_history" => match run_cli_json(&["history", "--json"]) {
            Ok(v) => reply("list_history", Some(v), None),
            Err(e) => reply("error", None, Some(e)),
        },
        "pause" | "resume" | "cancel" | "prioritize" => {
            let id = env
                .payload
                .as_ref()
                .and_then(|p| p.get("id"))
                .and_then(|x| x.as_str())
                .unwrap_or("");
            let cmd = env.msg_type.as_str();
            match run_cli_json(&[cmd, id, "--json"]) {
                Ok(v) => reply(cmd, Some(v), None),
                Err(e) => reply("error", None, Some(e)),
            }
        }
        "get_settings" => match run_cli_json(&["settings", "get", "--json"]) {
            Ok(v) => reply("get_settings", Some(v), None),
            Err(e) => reply("error", None, Some(e)),
        },
        "tools_status" => match run_cli_json(&["tools", "--json"]) {
            Ok(v) => reply("tools_status", Some(v), None),
            Err(e) => reply("error", None, Some(e)),
        },
        other => reply(
            "error",
            None,
            Some(format!("unknown message type: {other}")),
        ),
    }
}

fn companion_status() -> serde_json::Value {
    run_cli_json(&["status", "--json"]).unwrap_or_else(|_| {
        json!({
            "version": VERSION,
            "toolsReady": false,
            "queueLength": 0,
            "activeDownloads": 0,
            "outputDir": ""
        })
    })
}

/// Queue a download and return immediately. Previously this blocked until yt-dlp
/// finished the entire file, which made the extension hang on every Download click.
fn enqueue_via_cli(payload: Option<&serde_json::Value>) -> Result<serde_json::Value, String> {
    use std::process::Stdio;

    let p = payload.ok_or("missing payload")?;
    let url = p
        .get("url")
        .and_then(|u| u.as_str())
        .ok_or("missing url")?;
    let title = p.get("title").and_then(|t| t.as_str()).unwrap_or("download");
    let quality = p
        .get("options")
        .and_then(|o| o.get("quality"))
        .and_then(|q| q.as_str())
        .unwrap_or("best");

    let id = format!("job_{}", now_ms());
    let bin = resolve_cli_bin()?;

    let mut args = vec![
        "download".to_string(),
        url.to_string(),
        "--title".into(),
        title.into(),
        "--quality".into(),
        quality.into(),
    ];
    if p
        .get("options")
        .and_then(|o| o.get("extractAudio"))
        .and_then(|v| v.as_bool())
        == Some(true)
    {
        args.push("--audio".into());
    }
    if p
        .get("options")
        .and_then(|o| o.get("sponsorBlock"))
        .and_then(|v| v.as_bool())
        == Some(true)
    {
        args.push("--sponsorblock".into());
    }

    let mut cmd = Command::new(&bin);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    // Detach so the download keeps running if the NM host is recycled.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
        const DETACHED_PROCESS: u32 = 0x00000008;
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS);
    }

    cmd.spawn()
        .map_err(|e| format!("failed to start download: {e}"))?;

    Ok(json!({
        "id": id,
        "url": url,
        "pageUrl": p.get("pageUrl").cloned().unwrap_or(json!(null)),
        "title": title,
        "status": "queued",
        "progress": 0.0,
        "downloadedBytes": null,
        "totalBytes": null,
        "speed": null,
        "eta": null,
        "filepath": null,
        "error": null,
        "createdAt": now_ms(),
        "updatedAt": now_ms(),
        "options": {
            "quality": quality
        }
    }))
}

/// Run CLI and parse the last JSON line (CLI may emit progress on other streams).
fn run_cli_json(args: &[&str]) -> Result<serde_json::Value, String> {
    let bin = resolve_cli_bin()?;
    let output = Command::new(&bin)
        .args(args)
        .output()
        .map_err(|e| format!("spawn cli: {e}"))?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    // Last JSON object line
    let line = stdout
        .lines()
        .rev()
        .find(|l| l.trim_start().starts_with('{') || l.trim_start().starts_with('['))
        .unwrap_or(stdout.trim());
    serde_json::from_str(line).map_err(|e| format!("parse cli json: {e} · {line}"))
}

/// Prefer sibling `shadowfetch` next to this host binary (installed together).
fn resolve_cli_bin() -> Result<PathBuf, String> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in ["shadowfetch", "shadowfetch.exe"] {
                let p = dir.join(name);
                if p.is_file() {
                    return Ok(p);
                }
            }
        }
    }
    which::which("shadowfetch").map_err(|_| "shadowfetch CLI not found".into())
}

/// Chrome NM max practical size; reject pathological lengths early.
fn read_message(reader: &mut impl Read) -> io::Result<Vec<u8>> {
    let len = reader.read_u32::<LittleEndian>()? as usize;
    if len > 1024 * 1024 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf)?;
    Ok(buf)
}

fn write_message(writer: &mut impl Write, env: &EnvelopeOut) -> io::Result<()> {
    let data = serde_json::to_vec(env).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    writer.write_u32::<LittleEndian>(data.len() as u32)?;
    writer.write_all(&data)?;
    writer.flush()?;
    Ok(())
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn init_log() -> Result<(), String> {
    let dir = dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("shadowfetch")
        .join("logs");
    fs_create(&dir)?;
    Ok(())
}

fn fs_create(p: &PathBuf) -> Result<(), String> {
    std::fs::create_dir_all(p).map_err(|e| e.to_string())
}
