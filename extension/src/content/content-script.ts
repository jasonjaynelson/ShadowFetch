/**
 * Content script: DOM media scan + page title/metadata extraction.
 *
 * Complements webRequest detection with element attributes, JSON-LD, and a
 * page-world fetch/XHR hook (for MSE URLs the extension world never sees).
 * Runs in all frames; posts findings to the service worker.
 */
import browser from "webextension-polyfill";
import {
  makeId,
  type DetectedMedia,
  type MediaFormat,
} from "@shadowfetch/shared";
import {
  classifyUrl,
  cleanPageTitle,
  createDetectedMedia,
  resolveMediaTitle,
} from "../shared/media-utils";

const reported = new Set<string>();

function pageUrl(): string {
  return location.href;
}

function pageTitle(): string {
  const og =
    document.querySelector('meta[property="og:title"]')?.getAttribute("content") ||
    document.querySelector('meta[name="twitter:title"]')?.getAttribute("content");
  const h1 = document.querySelector("h1")?.textContent?.trim();
  return cleanPageTitle(og || h1 || document.title || "media");
}

function pageThumbnail(): string | undefined {
  const raw =
    document.querySelector('meta[property="og:image"]')?.getAttribute("content") ||
    document.querySelector('meta[name="twitter:image"]')?.getAttribute("content") ||
    undefined;
  return raw ? absoluteUrl(raw) : undefined;
}

/** Per-element title: aria-label, title, data-*, nearby caption/heading — not just the page. */
function elementTitle(el: Element | null | undefined, mediaUrl: string): string {
  if (!el) {
    return resolveMediaTitle({ pageTitle: pageTitle(), pageUrl: pageUrl(), mediaUrl });
  }
  const mediaEl =
    el.tagName === "SOURCE" ? (el.parentElement as Element | null) : el;

  const attrs = [
    mediaEl?.getAttribute("aria-label"),
    mediaEl?.getAttribute("title"),
    mediaEl?.getAttribute("data-title"),
    mediaEl?.getAttribute("data-name"),
    mediaEl?.getAttribute("data-video-title"),
    mediaEl?.getAttribute("data-media-title"),
    el.getAttribute("aria-label"),
    el.getAttribute("title"),
    el.getAttribute("data-title"),
  ]
    .map((s) => (s || "").trim())
    .filter(Boolean);

  // figcaption / nearby heading in common player shells
  const root =
    mediaEl?.closest(
      "figure, article, li, [class*='video'], [class*='player'], [class*='media'], [data-video], section"
    ) || mediaEl?.parentElement;
  if (root) {
    const cap =
      root.querySelector("figcaption, [class*='title'], [class*='caption'], [class*='name']")
        ?.textContent ||
      root.querySelector("h1, h2, h3, h4")?.textContent;
    if (cap) attrs.push(cap.trim());
  }

  // Track/label from <track> is not useful; skip
  const explicit = attrs.find((a) => a.length >= 2 && a.length < 200 && !/^https?:/i.test(a));
  return resolveMediaTitle({
    explicit,
    pageTitle: pageTitle(),
    pageUrl: pageUrl(),
    mediaUrl,
  });
}

/** Prefer video poster / nearby image over shared og:image when possible. */
function elementThumbnail(
  mediaEl: HTMLMediaElement | null | undefined,
  fallback?: string
): string | undefined {
  if (mediaEl && mediaEl.tagName === "VIDEO") {
    const video = mediaEl as HTMLVideoElement;
    const poster = video.getAttribute("poster") || video.poster;
    if (poster) return absoluteUrl(poster);

    // Common player wrappers store a thumb on a sibling/parent img
    const root =
      video.closest(
        "figure, [class*='video'], [class*='player'], [class*='media'], [data-video], article, li"
      ) || video.parentElement;
    if (root) {
      const img = root.querySelector(
        "img[src]:not([src*='icon']):not([src*='logo']):not([src*='avatar']), img[data-src]"
      ) as HTMLImageElement | null;
      const src = img?.currentSrc || img?.getAttribute("src") || img?.getAttribute("data-src");
      if (src && !src.startsWith("data:image/svg")) return absoluteUrl(src);
    }

    // Capture a small frame when the video has decoded pixels (same-origin only)
    const frame = captureVideoFrame(video);
    if (frame) return frame;
  }
  return fallback;
}

function captureVideoFrame(video: HTMLVideoElement): string | undefined {
  try {
    if (!video.videoWidth || !video.videoHeight) return undefined;
    // Avoid huge data URLs in session storage
    if (video.videoWidth < 32 || video.videoHeight < 32) return undefined;
    const maxW = 320;
    const w = Math.min(maxW, video.videoWidth);
    const h = Math.round((video.videoHeight / video.videoWidth) * w);
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return undefined;
    ctx.drawImage(video, 0, 0, w, h);
    // JPEG keeps size small for list thumbs
    const data = canvas.toDataURL("image/jpeg", 0.72);
    // Bail if capture failed / empty-ish
    if (!data || data.length < 200 || data.length > 120_000) return undefined;
    return data;
  } catch {
    // Cross-origin videos taint the canvas
    return undefined;
  }
}

function videoDims(el: HTMLMediaElement | null | undefined): { width?: number; height?: number } {
  if (!el || el.tagName !== "VIDEO") return {};
  const v = el as HTMLVideoElement;
  const width = v.videoWidth || undefined;
  const height = v.videoHeight || undefined;
  if (width && height) return { width, height };
  return {};
}

function qualityFromLabel(label: string | null | undefined): { height?: number; label?: string } {
  if (!label) return {};
  const p = label.match(/(\d{3,4})\s*p/i);
  if (p) return { height: parseInt(p[1], 10), label: `${p[1]}p` };
  const n = parseInt(label.replace(/[^\d]/g, ""), 10);
  if (n >= 144 && n <= 8640) return { height: n, label: `${n}p` };
  if (/4k|uhd/i.test(label)) return { height: 2160, label: "4K" };
  if (/8k/i.test(label)) return { height: 4320, label: "8K" };
  return { label };
}

function scanMediaElements(): DetectedMedia[] {
  const out: DetectedMedia[] = [];
  const fallbackTitle = pageTitle();
  const pageThumb = pageThumbnail();
  const page = pageUrl();

  const elements = document.querySelectorAll("video, audio, source, video source, audio source");
  elements.forEach((el) => {
    const src =
      (el as HTMLMediaElement).currentSrc ||
      el.getAttribute("src") ||
      el.getAttribute("data-src") ||
      "";
    if (!src || reported.has(src)) return;

    const mediaEl =
      el.tagName === "SOURCE" ? (el.parentElement as HTMLMediaElement | null) : (el as HTMLMediaElement);

    const duration = mediaEl && Number.isFinite(mediaEl.duration) ? mediaEl.duration : undefined;
    const kind = classifyUrl(src, mediaEl?.tagName === "AUDIO" ? "audio/*" : undefined);
    const dims = videoDims(mediaEl);

    // Collect <source> quality variants
    const formats: MediaFormat[] = [];
    if (mediaEl) {
      mediaEl.querySelectorAll("source").forEach((s, i) => {
        const u = s.getAttribute("src");
        if (!u) return;
        const rawLabel =
          s.getAttribute("data-quality") ||
          s.getAttribute("size") ||
          s.getAttribute("label") ||
          s.getAttribute("data-res") ||
          s.getAttribute("res");
        const q = qualityFromLabel(rawLabel);
        const height = q.height;
        formats.push({
          formatId: `dom-${i}-${height || i}`,
          ext: kind === "webm" ? "webm" : "mp4",
          height,
          width: height && dims.width && dims.height ? Math.round((dims.width / dims.height) * height) : undefined,
          hasVideo: mediaEl.tagName === "VIDEO",
          hasAudio: true,
          qualityLabel: q.label || (height ? `${height}p` : "default"),
          url: absoluteUrl(u),
        });
      });
    }

    const abs = absoluteUrl(src);
    reported.add(src);
    reported.add(abs);

    // Player videoWidth/Height is the *currently playing* adaptive rung — NOT max quality.
    // Only attach as a hint labeled "playing", and always offer a "best (source)" slot.
    if (kind !== "audio") {
      if (dims.height || dims.width) {
        formats.push({
          formatId: "playing",
          ext: kind === "webm" ? "webm" : "mp4",
          width: dims.width,
          height: dims.height,
          hasVideo: true,
          hasAudio: true,
          qualityLabel: dims.height
            ? `playing ${dims.height >= 2160 ? (dims.height >= 4320 ? "8K" : "4K") : `${dims.height}p`}`
            : "playing",
          url: abs,
          note: "playing-only",
        });
      }
      // Always expose a companion-friendly "best available" choice (yt-dlp / full stream)
      if (!formats.some((f) => f.formatId === "best")) {
        formats.push({
          formatId: "best",
          ext: kind === "webm" ? "webm" : "mp4",
          hasVideo: true,
          hasAudio: true,
          qualityLabel: "best (source)",
          url: abs,
          note: "Use Companion / full stream — not limited to current player quality",
        });
      }
    }

    // Skip obvious thumbnail/preview clips from the list
    const maxH = Math.max(0, ...formats.map((f) => f.height || 0));
    if (
      duration != null &&
      duration < 2.5 &&
      maxH > 0 &&
      maxH <= 360 &&
      !/m3u8|mpd/i.test(abs)
    ) {
      return;
    }

    const title = elementTitle(el, abs);
    const thumbnail = elementThumbnail(mediaEl, pageThumb);

    out.push(
      createDetectedMedia({
        url: abs,
        pageUrl: page,
        title,
        source: "dom",
        duration,
        thumbnail,
        kind,
        formats: formats.length ? formats : undefined,
      })
    );
  });

  // Common player data attributes / JSON-LD
  out.push(...scanJsonLd(fallbackTitle, page, pageThumb));
  out.push(...scanDataAttributes(fallbackTitle, page, pageThumb));

  return out;
}

function absoluteUrl(url: string): string {
  try {
    return new URL(url, location.href).href;
  } catch {
    return url;
  }
}

function scanJsonLd(fallbackTitle: string, page: string, thumb?: string): DetectedMedia[] {
  const out: DetectedMedia[] = [];
  document.querySelectorAll('script[type="application/ld+json"]').forEach((script) => {
    try {
      const data = JSON.parse(script.textContent || "null");
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        walkJsonLd(item, (contentUrl, name, image) => {
          const abs = absoluteUrl(contentUrl);
          if (reported.has(abs)) return;
          reported.add(abs);
          const title = resolveMediaTitle({
            explicit: name,
            pageTitle: fallbackTitle,
            pageUrl: page,
            mediaUrl: abs,
          });
          const thumbnail = image ? absoluteUrl(image) : thumb;
          out.push(
            createDetectedMedia({
              url: abs,
              pageUrl: page,
              title,
              source: "dom",
              thumbnail,
            })
          );
        });
      }
    } catch {
      /* invalid JSON-LD */
    }
  });
  return out;
}

function walkJsonLd(
  obj: unknown,
  cb: (contentUrl: string, name?: string, image?: string) => void
): void {
  if (!obj || typeof obj !== "object") return;
  const rec = obj as Record<string, unknown>;
  const name = typeof rec.name === "string" ? rec.name : undefined;
  const image =
    typeof rec.thumbnailUrl === "string"
      ? rec.thumbnailUrl
      : typeof rec.image === "string"
        ? rec.image
        : Array.isArray(rec.thumbnailUrl) && typeof rec.thumbnailUrl[0] === "string"
          ? rec.thumbnailUrl[0]
          : undefined;
  if (typeof rec.contentUrl === "string") cb(rec.contentUrl, name, image);
  if (typeof rec.embedUrl === "string" && /\.(mp4|m3u8|mpd|webm)/i.test(rec.embedUrl)) {
    cb(rec.embedUrl, name, image);
  }
  for (const v of Object.values(rec)) {
    if (Array.isArray(v)) v.forEach((x) => walkJsonLd(x, cb));
    else if (v && typeof v === "object") walkJsonLd(v, cb);
  }
}

function scanDataAttributes(fallbackTitle: string, page: string, thumb?: string): DetectedMedia[] {
  const out: DetectedMedia[] = [];
  const attrs = ["data-video-url", "data-src", "data-stream", "data-hls", "data-mp4", "data-dash"];
  document.querySelectorAll(attrs.map((a) => `[${a}]`).join(",")).forEach((el) => {
    for (const a of attrs) {
      const v = el.getAttribute(a);
      if (!v || (!v.startsWith("http") && !v.startsWith("/") && !v.startsWith("blob:"))) continue;
      if (!/\.(mp4|m3u8|mpd|webm|m4a)(\?|#|$)/i.test(v) && !a.includes("hls") && !a.includes("dash") && !a.includes("video")) {
        continue;
      }
      const abs = absoluteUrl(v);
      if (reported.has(abs)) continue;
      reported.add(abs);
      const title = elementTitle(el, abs) || resolveMediaTitle({
        pageTitle: fallbackTitle,
        pageUrl: page,
        mediaUrl: abs,
      });
      const poster =
        el.getAttribute("data-poster") ||
        el.getAttribute("data-thumbnail") ||
        el.getAttribute("data-thumb") ||
        el.getAttribute("poster");
      out.push(
        createDetectedMedia({
          url: abs,
          pageUrl: page,
          title,
          source: "dom",
          thumbnail: poster ? absoluteUrl(poster) : thumb,
        })
      );
    }
  });
  return out;
}

// ── MSE / performance observers for late media ─────────────────────────

function observeMutations(): void {
  const mo = new MutationObserver(() => {
    scheduleScan();
  });
  mo.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["src", "data-src", "data-video-url"],
  });
}

let scanTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleScan(): void {
  if (scanTimer) return;
  scanTimer = setTimeout(() => {
    scanTimer = null;
    watchVideoMetadata();
    publish(scanMediaElements());
  }, 400);
}

function publish(items: DetectedMedia[]): void {
  if (!items.length) return;
  // Only send new ones
  const fresh = items.filter((m) => m.id); // all have ids
  try {
    void browser.runtime.sendMessage({ type: "MEDIA_DETECTED", payload: fresh });
  } catch {
    /* extension context invalidated */
  }
}

/**
 * Inject into the page JS world so we see same-origin fetch/XHR media URLs
 * that never surface as extension-isolated network events (common with MSE).
 * CSP may block injection; network listener remains the safety net.
 */
function injectPageHook(): void {
  const script = document.createElement("script");
  script.textContent = `(${pageHook.toString()})();`;
  (document.documentElement || document.head).appendChild(script);
  script.remove();
}

/** Runs in page context — must stay self-contained (no extension imports). */
function pageHook(): void {
  const emit = (url: string, mime?: string) => {
    window.postMessage({ source: "shadowfetch-page", type: "MEDIA_URL", url, mime }, "*");
  };

  const origFetch = window.fetch;
  window.fetch = function (...args: Parameters<typeof fetch>) {
    const p = origFetch.apply(this, args);
    try {
      const input = args[0];
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
      if (/\.(m3u8|mpd|mp4|webm|m4s)(\?|#|$)/i.test(url) || /manifest|playlist|master/i.test(url)) {
        emit(url);
      }
    } catch {
      /* ignore */
    }
    return p;
  };

  const XO = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async?: boolean,
    username?: string | null,
    password?: string | null
  ) {
    try {
      const u = String(url);
      if (/\.(m3u8|mpd|mp4|webm|m4s)(\?|#|$)/i.test(u) || /manifest|playlist|master/i.test(u)) {
        emit(u);
      }
    } catch {
      /* ignore */
    }
    return XO.call(this, method, url, async ?? true, username, password);
  };
}

window.addEventListener("message", (ev) => {
  if (ev.source !== window) return;
  const data = ev.data;
  if (!data || data.source !== "shadowfetch-page" || data.type !== "MEDIA_URL") return;
  const url = absoluteUrl(data.url as string);
  if (reported.has(url)) return;
  reported.add(url);
  publish([
    createDetectedMedia({
      url,
      pageUrl: pageUrl(),
      title: resolveMediaTitle({
        pageTitle: pageTitle(),
        pageUrl: pageUrl(),
        mediaUrl: url,
      }),
      mimeType: data.mime as string | undefined,
      source: "mse",
      thumbnail: pageThumbnail(),
    }),
  ]);
});

// ── Init ───────────────────────────────────────────────────────────────

/** Re-scan when video metadata loads (resolution becomes available). */
function watchVideoMetadata(): void {
  document.querySelectorAll("video").forEach((video) => {
    if ((video as HTMLVideoElement & { __sfMeta?: boolean }).__sfMeta) return;
    (video as HTMLVideoElement & { __sfMeta?: boolean }).__sfMeta = true;
    const bump = () => {
      // Allow re-report with dimensions
      const src = video.currentSrc || video.getAttribute("src");
      if (src) {
        reported.delete(src);
        try {
          reported.delete(new URL(src, location.href).href);
        } catch {
          /* ignore */
        }
      }
      scheduleScan();
    };
    video.addEventListener("loadedmetadata", bump);
    video.addEventListener("loadeddata", bump);
    video.addEventListener("resize", bump);
  });
}

function init(): void {
  try {
    injectPageHook();
  } catch {
    /* CSP may block; network listener still works */
  }
  observeMutations();
  watchVideoMetadata();
  publish(scanMediaElements());
  // Rescan after players hydrate / dimensions resolve
  setTimeout(() => {
    watchVideoMetadata();
    publish(scanMediaElements());
  }, 1500);
  setTimeout(() => {
    watchVideoMetadata();
    publish(scanMediaElements());
  }, 4000);
  setTimeout(() => {
    watchVideoMetadata();
    publish(scanMediaElements());
  }, 8000);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init);
} else {
  init();
}

// Silence unused import in some bundlers
void makeId;
