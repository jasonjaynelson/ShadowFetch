# ShadowFetch Architecture

```
┌─────────────────────┐     native messaging      ┌──────────────────────────┐
│  Browser Extension  │ ◄──────────────────────► │  Companion (Tauri/Rust)  │
│  MV3 + TS + React   │                           │  + yt-dlp + FFmpeg       │
└─────────┬───────────┘                           └────────────┬─────────────┘
          │                                                    │
          │ webRequest / DOM                                   │ spawn
          ▼                                                    ▼
   Detected media list                                  Download queue
   chrome.downloads (simple)                            merge / convert / trim
```

## Packages

| Path | Role |
|------|------|
| `packages/shared` | Protocol types, helpers (`DetectedMedia`, `DownloadJob`, NM envelope) |
| `extension` | MV3 service worker, content script, popup, options |
| `companion` | Tauri desktop UI + Rust engine + CLI + NM host |

## Extension data flow

1. **Content script** scans `<video>`/`<audio>`, JSON-LD, data attributes; hooks `fetch`/`XHR` in page world.
2. **Service worker** listens to `webRequest.onHeadersReceived` for manifests (`m3u8`/`mpd`) and progressive media.
3. Media is merged per-tab, badge updated, persisted to session/local storage.
4. **Popup** lists items; download routes to:
   - `chrome.downloads` for progressive URLs
   - **Companion** for HLS/DASH/YouTube/blob/complex post-processing

## Companion

- **Queue** (`queue.rs`): priority FIFO, pause/resume/cancel, duplicate fingerprints, disk persistence.
- **Engine** (`download.rs`): builds yt-dlp argv (format, fragments, embed, SponsorBlock), parses progress lines.
- **Tools** (`tools.rs`): resolves/bundled/PATH yt-dlp + FFmpeg; optional auto-update.
- **Native host** (`nm_host.rs`): length-prefixed JSON on stdio.
- **CLI** (`cli.rs`): same operations headless.

## Security & privacy

- No analytics endpoints.
- Minimal extension privileges still require `<all_urls>` for discovery (document in store listing).
- Native messaging allowed origins restricted to extension id(s).
- DRM (Widevine/FairPlay) is intentionally unsupported.
- SponsorBlock is **opt-in** (only network call besides user-initiated media CDN traffic).

## Protocol

See `@shadowfetch/shared` `NativeEnvelope`:

```json
{ "v": 1, "id": "msg_…", "type": "enqueue", "payload": { … }, "ts": 0 }
```
