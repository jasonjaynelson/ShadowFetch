#!/usr/bin/env node
/**
 * Bootstrap ShadowFetch monorepo: install deps, build shared package, fetch tools.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function run(cmd, args, opts = {}) {
  console.log(`\n$ ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { stdio: "inherit", cwd: root, shell: process.platform === "win32", ...opts });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

console.log("ShadowFetch setup");
console.log("=================");

run("npm", ["install"]);
run("npm", ["run", "build", "-w", "packages/shared"]);

// Placeholder icons if missing
const iconScript = join(root, "scripts", "generate-icons.mjs");
if (existsSync(iconScript)) {
  run("node", [iconScript]);
}

const toolsDir = join(root, "companion", "src-tauri", "binaries");
mkdirSync(toolsDir, { recursive: true });

console.log(`
Next steps:
  1. Extension (Chrome):
       npm run build:ext
       chrome://extensions → Load unpacked → extension/dist

  2. Companion (requires Rust + system deps):
       https://v2.tauri.app/start/prerequisites/
       npm run fetch-tools
       cd companion && npm run tauri:dev

  3. CLI only (if Rust installed):
       cd companion/src-tauri && cargo build --release --bin shadowfetch
       ./target/release/shadowfetch tools --update
`);
