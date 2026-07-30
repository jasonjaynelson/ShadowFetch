# ShadowFetch

**Privacy-first video download manager** — Manifest V3 browser extension + Tauri companion app.

> Spiritual successor energy: the convenience of Video DownloadHelper, the muscle of yt-dlp/StreamFab-class tooling, **zero watermarks**, fully local.

```
┌──────────────┐  NM / queue  ┌─────────────────────┐
│  Extension   │◄───────────►│  Companion (Tauri)  │
│  detect UI   │             │  yt-dlp · FFmpeg    │
└──────────────┘             └─────────────────────┘
```

## Features

### Extension (Chrome / Edge / Firefox MV3)

- Auto-detect MP4/WebM, HLS (`m3u8`), DASH (`mpd`), DOM players, late-loaded streams
- Toolbar badge + dark popup with quality selector, multi-select, inline preview
- One-click browser download for progressive media
- Smart titles from page metadata
- Settings: default quality, YouTube-via-companion policy, ignored domains
- No telemetry

### Companion (Windows / macOS / Linux)

- Native Messaging bridge to the extension
- Bundled/managed **yt-dlp** + system/bundled **FFmpeg**
- Queue: pause / resume / cancel / prioritize, history, duplicate detection
- Concurrent fragment downloads, remux/merge, embed thumbs/metadata/subs
- Optional SponsorBlock, audio extract, trim hooks
- Tray icon, background mode, notifications
- **CLI**: `shadowfetch download <url>`

## Quick start

```bash
git clone https://github.com/your-org/ShadowFetch.git
cd ShadowFetch
npm run setup
npm run build:ext          # load extension/dist as unpacked
npm run fetch-tools        # yt-dlp binary for companion
# Install Rust + Tauri deps, then:
cd companion && npm run tauri:dev
```

Full instructions: **[docs/SETUP.md](docs/SETUP.md)**  
Architecture: **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)**  
Limitations / legal: **[docs/LIMITATIONS.md](docs/LIMITATIONS.md)**

## Project layout

```
ShadowFetch/
├── packages/shared/          # Shared TS protocol & types
├── extension/                # MV3 WebExtension (Vite + React)
├── companion/                # Tauri 2 app + React UI
│   └── src-tauri/            # Rust engine, CLI, NM host
├── scripts/                  # setup, icons, pack, fetch-tools
└── docs/
```

## Scripts

| Command | Description |
|---------|-------------|
| `npm run setup` | Install + build shared + icons |
| `npm run build:ext` | Build extension → `extension/dist` |
| `npm run pack:ext` | Zip extension for distribution |
| `npm run fetch-tools` | Download yt-dlp into companion binaries |
| `npm run dev:ext` | Watch-build extension |
| `npm run typecheck` | TS check all workspaces |

## License

MIT — see [LICENSE](LICENSE).

yt-dlp, FFmpeg, and site extractors have their own licenses; redistribute binaries accordingly.

## Contributing

PRs welcome. Prefer small, modular changes. Keep the privacy bar: no analytics, no surprise network calls.

**Rebel against walled gardens. Archive what you're allowed to keep.**
