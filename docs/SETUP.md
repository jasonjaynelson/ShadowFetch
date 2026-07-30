# Setup Guide

## Prerequisites

- **Node.js 20+** and npm
- **Rust** (stable) + [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for the companion GUI
- Optional: `ffmpeg` on PATH (strongly recommended)
- Chrome/Edge 120+ or Firefox 121+

## 1. Clone & install

```bash
cd ShadowFetch
npm run setup
# or:
npm install
npm run build -w packages/shared
node scripts/generate-icons.mjs
```

## 2. Browser extension

```bash
npm run build:ext
```

### Chrome / Edge / Brave

1. Open `chrome://extensions` (or `edge://extensions`)
2. Enable **Developer mode**
3. **Load unpacked** → select `extension/dist`
4. Pin ShadowFetch to the toolbar

### Firefox

1. Open `about:debugging#/runtime/this-firefox`
2. **Load Temporary Add-on** → select `extension/dist/manifest.json`  
   (For permanent installs, sign via AMO or use `web-ext`.)

### Development

```bash
npm run dev:ext   # vite watch rebuild
```

Reload the extension after rebuilds.

## 3. Companion app

```bash
npm run fetch-tools          # download yt-dlp into companion/src-tauri/binaries
cd companion
npm run tauri:dev            # GUI + Rust hot reload
# release:
npm run tauri:build
```

On first launch the app:

- Creates `~/Downloads/ShadowFetch` (or OS downloads dir)
- Writes config under OS config dir `shadowfetch/`
- Installs **Native Messaging** host manifests for Chrome/Firefox user profiles
- Optionally updates yt-dlp

### Wire extension ↔ companion

1. Install/run Companion once (writes NM host manifests)
2. Set your unpacked extension id in  
   `~/.config/google-chrome/NativeMessagingHosts/com.shadowfetch.companion.json`  
   (`allowed_origins`: `chrome-extension://<YOUR_ID>/`)
3. Restart the browser
4. Popup status should show **Companion ready**

### Windows registry note

Chrome on Windows also needs a registry key pointing at the manifest. The installer path is documented in `docs/NATIVE_MESSAGING.md`.

## 4. CLI only

```bash
cd companion/src-tauri
cargo build --release --bin shadowfetch
./target/release/shadowfetch tools --update
./target/release/shadowfetch download "https://example.com/watch?v=…" --quality 1080
```

## 5. Keyboard shortcuts

| Where | Shortcut | Action |
|-------|----------|--------|
| Extension | `Alt+Shift+S` | Download best detected media |
| Extension | `Alt+Shift+D` | Open popup (browser-dependent) |
| Companion | `Ctrl/Cmd+Shift+D` | Grab clipboard/URL (configurable) |

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| Badge stays empty | Play the video; many sites only request HLS after playback |
| Companion offline | Run companion; fix NM `allowed_origins` to your extension id |
| yt-dlp missing | `shadowfetch tools --update` or Companion → Update tools |
| FFmpeg errors on merge | Install FFmpeg system-wide or drop binary in tools dir |
| YouTube fails in extension | Expected if "YouTube via Companion only" is on — use companion |
