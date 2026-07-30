#!/usr/bin/env node
/**
 * Download yt-dlp (and optionally point users to FFmpeg) into companion binaries.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const destDir = join(root, "companion", "src-tauri", "binaries");
mkdirSync(destDir, { recursive: true });

const platform = process.platform;
let asset, name;
if (platform === "win32") {
  asset = "yt-dlp.exe";
  name = "yt-dlp.exe";
} else if (platform === "darwin") {
  asset = "yt-dlp_macos";
  name = "yt-dlp";
} else {
  asset = "yt-dlp_linux";
  name = "yt-dlp";
}

const url = `https://github.com/yt-dlp/yt-dlp/releases/latest/download/${asset}`;
const dest = join(destDir, name);

console.log(`Fetching ${url}`);
console.log(`→ ${dest}`);

try {
  const res = await fetch(url, {
    headers: { "User-Agent": "ShadowFetch-setup/0.1" },
    redirect: "follow",
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
  if (platform !== "win32") chmodSync(dest, 0o755);
  console.log("yt-dlp ready.");
} catch (e) {
  console.warn("fetch() failed, trying curl…", e.message);
  const r = spawnSync("curl", ["-fsSL", url, "-o", dest], { stdio: "inherit" });
  if (r.status !== 0) {
    console.error("Could not download yt-dlp. Install manually into", destDir);
    process.exit(1);
  }
  if (platform !== "win32") chmodSync(dest, 0o755);
}

// FFmpeg: prefer system package; document if missing
const ffmpegCheck = spawnSync(platform === "win32" ? "where" : "which", ["ffmpeg"], {
  encoding: "utf8",
});
if (ffmpegCheck.status === 0) {
  console.log("ffmpeg found on PATH:", (ffmpegCheck.stdout || "").trim());
} else {
  console.log(`
ffmpeg not on PATH. Install via:
  Linux:  sudo apt install ffmpeg
  macOS:  brew install ffmpeg
  Windows: https://www.gyan.dev/ffmpeg/builds/
Or place ffmpeg binary in ${destDir}
`);
}
