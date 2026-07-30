#!/usr/bin/env node
import { createWriteStream, existsSync, readFileSync, writeFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "extension", "dist");
const outZip = join(root, "dist", "shadowfetch-extension.zip");

if (!existsSync(dist)) {
  console.error("extension/dist missing — run npm run build:ext first");
  process.exit(1);
}

// Fix manifest paths for packaged build (vite may leave src/ paths)
const manifestPath = join(dist, "manifest.json");
if (existsSync(manifestPath)) {
  const m = JSON.parse(readFileSync(manifestPath, "utf8"));
  // Popup / options HTML are under src/ in vite multi-page output
  // Keep as produced by vite; ensure service_worker is background.js
  m.background = { service_worker: "background.js", type: "module" };
  if (existsSync(join(dist, "src/popup/index.html"))) {
    m.action.default_popup = "src/popup/index.html";
  }
  if (existsSync(join(dist, "src/options/index.html"))) {
    m.options_ui = { page: "src/options/index.html", open_in_tab: true };
  }
  if (existsSync(join(dist, "content.js"))) {
    m.content_scripts = [
      {
        matches: ["http://*/*", "https://*/*"],
        js: ["content.js"],
        run_at: "document_idle",
        all_frames: true,
      },
    ];
  }
  writeFileSync(manifestPath, JSON.stringify(m, null, 2));
}

mkdirSync(join(root, "dist"), { recursive: true });

// Prefer system zip
import { spawnSync } from "node:child_process";
const r = spawnSync("zip", ["-r", outZip, "."], { cwd: dist, stdio: "inherit" });
if (r.status !== 0) {
  // Fallback: copy folder
  const outDir = join(root, "dist", "shadowfetch-extension");
  rmSync(outDir, { recursive: true, force: true });
  cpSync(dist, outDir, { recursive: true });
  console.log(`Packed folder: ${outDir}`);
} else {
  console.log(`Packed: ${outZip}`);
}
