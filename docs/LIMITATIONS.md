# Limitations & Legal Notes

ShadowFetch is a **local** download manager for content you are allowed to save. It is not a DRM cracker.

## Not supported

| Case | Why |
|------|-----|
| Widevine / FairPlay / PlayReady DRM | Encrypted media; circumventing DRM is illegal in many jurisdictions |
| Netflix, Disney+, Amazon Prime, etc. | DRM + ToS |
| Encrypted HLS without keys you legitimately have | Cannot decrypt without keys |
| Some live CDNs with rotating tokens | Tokens expire; re-capture from the live page |
| Pure canvas/WebGL renderers with no media URL | Nothing to capture on the network |

## Platform policy

- **Chrome Web Store** may restrict extensions that download from YouTube. ShadowFetch defaults to routing YouTube through the **local Companion (yt-dlp)** and can refuse in-extension progressive grabs.
- Always comply with site Terms of Service and copyright law in your country.
- Fair use / personal archival does not override DRM prohibitions.

## Technical caveats

- **Blob URLs**: require Companion or page-context capture; service worker cannot read opaque blobs easily.
- **Multi-period DASH / exotic DRM manifests**: yt-dlp handles many cases; exotic CDNs may need cookies (`cookiesFromBrowser` opt-in).
- **Playlists / series**: supported via yt-dlp when you pass a playlist URL; extension auto-detect focuses on the active page.
- **Live recording**: yt-dlp live mode; stop via Cancel. Not a professional NVR.
- **AES-128 HLS**: handled by yt-dlp/FFmpeg when keys are in the playlist (standard).
- **8K**: only if the source exposes it and your disk/CPU can keep up.

## Privacy boundaries

- Default: **no** outbound calls except media CDNs you download from and optional tool updates (GitHub releases for yt-dlp).
- **SponsorBlock** is off by default; enabling it contacts SponsorBlock APIs.
- Cookies leave the browser only when you enable cookie export / `--cookies-from-browser`.

## Test matrix (manual)

| Site class | Expected |
|------------|----------|
| Direct MP4 news clip | Detect + browser download |
| HLS video.js demo | Detect m3u8 → Companion |
| Vimeo (non-private) | Companion yt-dlp |
| YouTube (non-DRM progressive/adaptive) | Companion only |
| Twitter/X native video | Often network detect or yt-dlp |
| DRM streamer | Fail clearly; no crash |

Report extractors issues upstream to [yt-dlp](https://github.com/yt-dlp/yt-dlp) when applicable.
