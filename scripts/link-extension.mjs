#!/usr/bin/env node
/**
 * Wire browser extension ↔ Companion native messaging.
 *
 * Usage:
 *   node scripts/link-extension.mjs <extension-id>
 *   node scripts/link-extension.mjs --auto   # try Preferences
 *
 * Extension id is on chrome://extensions (Developer mode).
 */
import { existsSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOST = "com.shadowfetch.companion";
const home = homedir();

const chromeDirs = [
  join(home, ".config/google-chrome/NativeMessagingHosts"),
  join(home, ".config/chromium/NativeMessagingHosts"),
  join(home, ".config/microsoft-edge/NativeMessagingHosts"),
  join(home, ".config/BraveSoftware/Brave-Browser/NativeMessagingHosts"),
  join(home, ".config/opera/NativeMessagingHosts"),
  join(home, ".config/vivaldi/NativeMessagingHosts"),
];
const firefoxDirs = [join(home, ".mozilla/native-messaging-hosts")];

function findNmHost() {
  const candidates = [
    join(root, "companion/src-tauri/target/debug/shadowfetch-nm-host"),
    join(root, "companion/src-tauri/target/release/shadowfetch-nm-host"),
    join(home, ".local/bin/shadowfetch-nm-host"),
    "/usr/local/bin/shadowfetch-nm-host",
  ];
  for (const p of candidates) {
    if (existsSync(p) && statSync(p).isFile()) return p;
  }
  // build if missing
  console.log("Building shadowfetch-nm-host + CLI…");
  const r = spawnSync(
    "cargo",
    ["build", "--bin", "shadowfetch-nm-host", "--bin", "shadowfetch"],
    {
      cwd: join(root, "companion/src-tauri"),
      stdio: "inherit",
      env: {
        ...process.env,
        PATH: `${join(home, ".cargo/bin")}:${process.env.PATH}`,
      },
    }
  );
  if (r.status !== 0) {
    console.error("cargo build failed");
    process.exit(1);
  }
  const p = join(root, "companion/src-tauri/target/debug/shadowfetch-nm-host");
  if (!existsSync(p)) {
    console.error("nm-host binary still missing");
    process.exit(1);
  }
  return p;
}

function discoverExtensionIds() {
  const ids = new Set();
  const roots = [
    join(home, ".config/google-chrome"),
    join(home, ".config/chromium"),
    join(home, ".config/microsoft-edge"),
    join(home, ".config/BraveSoftware/Brave-Browser"),
  ];
  function walk(dir, depth = 0) {
    if (depth > 4 || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (["Cache", "Code Cache", "GPUCache", "GrShaderCache", "ShaderCache"].includes(e.name))
          continue;
        walk(p, depth + 1);
      } else if (e.name === "Preferences" || e.name === "Secure Preferences") {
        try {
          const text = readFileSync(p, "utf8");
          if (!/shadowfetch|ShadowFetch/i.test(text)) continue;
          // chrome extension ids are 32 chars a-p
          const re = /"([a-p]{32})"\s*:\s*\{[^]{0,4000}?(?:ShadowFetch|shadowfetch|path[^,]{0,200}ShadowFetch)/gi;
          let m;
          while ((m = re.exec(text))) ids.add(m[1]);
          // looser: any id near our path
          const re2 = /"path"\s*:\s*"([^"]*ShadowFetch[^"]*)"/gi;
          while ((m = re2.exec(text))) {
            const around = text.slice(Math.max(0, m.index - 200), m.index + 200);
            const idm = around.match(/"([a-p]{32})"/);
            if (idm) ids.add(idm[1]);
          }
        } catch {
          /* ignore */
        }
      }
    }
  }
  for (const r of roots) walk(r);
  return [...ids];
}

function writeChrome(hostPath, extensionIds) {
  const origins = extensionIds.map((id) => `chrome-extension://${id}/`);
  const manifest = {
    name: HOST,
    description: "ShadowFetch Companion native messaging host",
    path: hostPath,
    type: "stdio",
    allowed_origins: origins,
  };
  for (const dir of chromeDirs) {
    mkdirSync(dir, { recursive: true });
    const out = join(dir, `${HOST}.json`);
    writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
    console.log("wrote", out);
  }
}

function writeFirefox(hostPath) {
  const manifest = {
    name: HOST,
    description: "ShadowFetch Companion native messaging host",
    path: hostPath,
    type: "stdio",
    allowed_extensions: ["shadowfetch@local"],
  };
  for (const dir of firefoxDirs) {
    mkdirSync(dir, { recursive: true });
    const out = join(dir, `${HOST}.json`);
    writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
    console.log("wrote", out);
  }
}

// also ensure CLI is next to nm-host (nm_host resolves sibling shadowfetch)
function ensureCliSibling(hostPath) {
  const cliDebug = join(root, "companion/src-tauri/target/debug/shadowfetch");
  if (!existsSync(cliDebug)) {
    console.warn("CLI binary missing — downloads via NM may fail until built");
  } else {
    console.log("CLI:", cliDebug);
  }
  console.log("NM host:", hostPath);
}

const arg = process.argv[2];
if (!arg || arg === "-h" || arg === "--help") {
  console.log(`Usage:
  node scripts/link-extension.mjs <extension-id>
  node scripts/link-extension.mjs --auto

Find the id on chrome://extensions with Developer mode ON
(looks like: abcdefghijklmnopabcdefghijklmnop)`);
  process.exit(arg ? 0 : 1);
}

let ids = [];
if (arg === "--auto") {
  ids = discoverExtensionIds();
  if (!ids.length) {
    console.error("Could not auto-detect extension id.");
    console.error("Open chrome://extensions → enable Developer mode → copy the ID under ShadowFetch");
    console.error("Then run: node scripts/link-extension.mjs <that-id>");
    process.exit(1);
  }
  console.log("Detected extension id(s):", ids.join(", "));
} else {
  const id = arg.replace(/^chrome-extension:\/\//, "").replace(/\/$/, "");
  if (!/^[a-p]{32}$/.test(id)) {
    console.error("Invalid extension id. Expected 32 lowercase letters a–p.");
    console.error("Got:", id);
    process.exit(1);
  }
  ids = [id];
}

const hostPath = findNmHost();
ensureCliSibling(hostPath);
writeChrome(hostPath, ids);
writeFirefox(hostPath);

// persist for companion reinstall
const confDir = join(home, ".config/shadowfetch");
mkdirSync(confDir, { recursive: true });
writeFileSync(
  join(confDir, "extension-ids.json"),
  JSON.stringify({ ids, updatedAt: new Date().toISOString() }, null, 2) + "\n"
);

console.log(`
Done.

1. Fully quit and reopen your browser (or restart it).
2. Reload the ShadowFetch extension on chrome://extensions.
3. Open the popup — status should say Companion ready / connected.

Host: ${HOST}
Allowed: ${ids.map((i) => `chrome-extension://${i}/`).join(", ")}
`);
