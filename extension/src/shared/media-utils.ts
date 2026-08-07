/**
 * Media classification, ranking, and title hygiene for detection pipelines.
 *
 * Goals: surface real playable streams, hide thumbs/previews, pick stable
 * filenames, and merge multi-source detections without flooding the UI.
 */
import {
  qualityLabel,
  sanitizeFilename,
  type DetectedMedia,
  type MediaFormat,
  type MediaKind,
  makeId,
} from "@shadowfetch/shared";

const HLS_RE = /\.m3u8(\?|#|$)/i;
const DASH_RE = /\.mpd(\?|#|$)/i;
const MP4_RE = /\.mp4(\?|#|$)/i;
const WEBM_RE = /\.webm(\?|#|$)/i;
const AUDIO_RE = /\.(mp3|m4a|aac|ogg|opus|flac|wav)(\?|#|$)/i;
const TS_RE = /\.ts(\?|#|$)/i;

/** Infer container/protocol from URL + Content-Type (mime wins when present). */
export function classifyUrl(url: string, mime?: string): MediaKind {
  const m = (mime || "").toLowerCase();
  if (m.includes("mpegurl") || m.includes("m3u8") || HLS_RE.test(url)) return "hls";
  if (m.includes("dash+xml") || DASH_RE.test(url)) return "dash";
  if (m.startsWith("audio/") || AUDIO_RE.test(url)) return "audio";
  if (m.includes("webm") || WEBM_RE.test(url)) return "webm";
  if (m.includes("mp4") || m.includes("mpeg") || MP4_RE.test(url)) return "mp4";
  if (url.startsWith("blob:")) return "blob";
  if (TS_RE.test(url)) return "hls";
  return "unknown";
}

/**
 * Cheap gate for network interception: keep masters/progressive files,
 * drop extension chrome, captions, and bare segment URLs.
 */
export function isLikelyMediaUrl(url: string, mime?: string): boolean {
  if (!url || url.startsWith("data:") || url.startsWith("chrome") || url.startsWith("moz-extension")) {
    return false;
  }
  // Skip pure image posters / storyboards
  if (/\.(jpe?g|png|gif|webp|avif|vtt|srt)(\?|#|$)/i.test(url)) return false;
  if (isPreviewOrThumbnailUrl(url)) return false;
  // Skip individual HLS/DASH segments (noise)
  if (/\.(ts|m4s|cmfv|cmfa)(\?|#|$)/i.test(url) && !/mpegurl|m3u8|mpd/i.test(mime || "")) {
    return false;
  }
  const kind = classifyUrl(url, mime);
  if (kind !== "unknown") return true;
  if (mime && (mime.startsWith("video/") || mime.startsWith("audio/") || mime.includes("mpegurl"))) {
    return true;
  }
  // Common CDN patterns without extension
  if (/\/videoplayback|\/manifest|\/playlist|\/master\.|/i.test(url)) return true;
  return false;
}

/** Previews, posters, sprites, storyboards — not the main stream. */
export function isPreviewOrThumbnailUrl(url: string): boolean {
  const u = url.toLowerCase();
  return (
    /thumbnail|thumb_|_thumb|\/thumbs?\/|poster|storyboard|sprite|preview[_-]?video|preview\.|\/preview\/|previews\/|trailer[_-]?thumb|blur(red)?|placeholder|cover[_-]?still|keyframe|seekbar|scrubber/i.test(
      u
    ) ||
    // common tiny preview sizes in path
    /[_/-](16|32|48|64|96|120|128|160|180|240)p?[_/.-]/i.test(u) &&
      /thumb|preview|poster|image|img|still/i.test(u)
  );
}

/** Tiny progressive files / GIFs-as-video used as UI chrome. */
export function isLikelyPreviewMedia(opts: {
  url: string;
  height?: number;
  width?: number;
  filesize?: number;
  duration?: number;
  kind?: MediaKind;
}): boolean {
  if (isPreviewOrThumbnailUrl(opts.url)) return true;
  const h = opts.height || 0;
  const w = opts.width || 0;
  // DOM often reports current adaptive rung (can be low) — only treat as preview if ALSO tiny file or very short
  if (opts.filesize != null && opts.filesize > 0 && opts.filesize < 80_000 && (h > 0 || w > 0)) {
    return true; // <80KB "video" is almost always a thumb/preview
  }
  if (opts.filesize != null && opts.filesize > 0 && opts.filesize < 250_000 && h > 0 && h <= 240) {
    return true;
  }
  if (opts.duration != null && opts.duration > 0 && opts.duration < 2.5 && h > 0 && h <= 360) {
    return true; // micro-clip preview
  }
  // Extremely small pixel size with progressive (not HLS master)
  if (h > 0 && h < 144 && opts.kind !== "hls" && opts.kind !== "dash") return true;
  if (w > 0 && w < 200 && h > 0 && h < 200 && opts.kind !== "hls" && opts.kind !== "dash") return true;
  return false;
}

/** Score for ranking media items — higher is better (prefer real streams over thumbs). */
export function mediaScore(m: DetectedMedia): number {
  let score = 0;
  const bestH = Math.max(0, ...m.formats.map((f) => f.height || 0));
  const bestBr = Math.max(0, ...m.formats.map((f) => f.bitrate || 0));
  const bestSz = Math.max(0, ...m.formats.map((f) => f.filesize || 0));
  score += bestH * 10;
  score += Math.min(bestBr / 1000, 50_000);
  score += Math.min(bestSz / 10_000, 50_000);
  score += m.formats.length * 500; // multi-variant ladders win
  if (m.source === "manifest") score += 5000;
  if (m.kind === "hls" || m.kind === "dash") score += 2000;
  if (m.kind === "mp4" || m.kind === "webm") score += 500;
  if (isPreviewOrThumbnailUrl(m.url)) score -= 100_000;
  if (m.formats.some((f) => f.note === "playing-only")) score -= 800; // current adaptive rung
  if (m.duration != null && m.duration >= 10) score += 300;
  return score;
}

/** Default container extension for a kind (HLS/DASH remux to mp4 after download). */
export function extFromKind(kind: MediaKind): string {
  switch (kind) {
    case "hls":
      return "mp4";
    case "dash":
      return "mp4";
    case "webm":
      return "webm";
    case "audio":
      return "mp3";
    case "blob":
      return "mp4";
    case "live":
      return "mp4";
    default:
      return "mp4";
  }
}

/** Infer resolution / quality hints from URL path and query strings. */
export function inferQualityFromUrl(url: string): Partial<MediaFormat> {
  const out: Partial<MediaFormat> = {};
  try {
    const u = new URL(url);
    const hay = `${u.pathname} ${u.search} ${decodeURIComponent(u.pathname)}`;

    // Explicit resolution 1920x1080 / 1280x720
    const res = hay.match(/(?:^|[^\d])(\d{3,4})\s*[xX×]\s*(\d{3,4})(?:[^\d]|$)/);
    if (res) {
      const w = parseInt(res[1], 10);
      const h = parseInt(res[2], 10);
      if (w >= 160 && h >= 120) {
        out.width = w;
        out.height = h;
      }
    }

    // Common height labels: 2160p, 1080p, 720p, 4k, 8k, uhd, fhd, hd
    if (!out.height) {
      const p = hay.match(/(?:^|[^\d])(4320|2160|1440|1080|720|480|360|240)p(?:[^\d]|$)/i);
      if (p) out.height = parseInt(p[1], 10);
    }
    if (!out.height) {
      if (/\b8k\b/i.test(hay)) out.height = 4320;
      else if (/\b(4k|uhd|2160)\b/i.test(hay)) out.height = 2160;
      else if (/\b(qhd|1440|2k)\b/i.test(hay)) out.height = 1440;
      else if (/\b(fhd|full[\s_-]?hd|1080)\b/i.test(hay)) out.height = 1080;
      else if (/\b(hd|720)\b/i.test(hay) && !/\bhdcp\b/i.test(hay)) out.height = 720;
      else if (/\b(sd|480)\b/i.test(hay)) out.height = 480;
    }

    // Query params used by CDNs / players
    for (const key of ["quality", "q", "res", "resolution", "height", "h", "vq", "fmt"]) {
      const v = u.searchParams.get(key);
      if (!v) continue;
      const n = parseInt(v.replace(/[^\d]/g, ""), 10);
      if (n >= 144 && n <= 8640 && !out.height) out.height = n;
      if (/^\d{3,4}p$/i.test(v) && !out.height) out.height = parseInt(v, 10);
      if (/x/i.test(v) && !out.height) {
        const m = v.match(/(\d+)\s*[xX]\s*(\d+)/);
        if (m) {
          out.width = parseInt(m[1], 10);
          out.height = parseInt(m[2], 10);
        }
      }
    }

    // Bitrate hints (kbps)
    const br = hay.match(/(?:^|[^\d])(\d{3,5})\s*k(?:bps)?(?:[^\d]|$)/i);
    if (br) {
      const kbps = parseInt(br[1], 10);
      if (kbps >= 100 && kbps <= 100000) out.bitrate = kbps * 1000;
    }

    // FPS
    const fps = hay.match(/(?:^|[^\d])(24|25|30|48|50|60|120)\s*fps(?:[^\d]|$)/i);
    if (fps) out.fps = parseInt(fps[1], 10);
  } catch {
    /* ignore bad URLs */
  }
  return out;
}

/** Build a single format entry from a URL, layering URL-inferred quality under extras. */
export function buildFormatFromUrl(
  url: string,
  mime?: string,
  extras?: Partial<MediaFormat>
): MediaFormat {
  const kind = classifyUrl(url, mime);
  const ext = extras?.ext || extFromKind(kind);
  const hasVideo = kind !== "audio";
  const hasAudio = true;
  const inferred = inferQualityFromUrl(url);
  const height = extras?.height ?? inferred.height;
  const width = extras?.width ?? inferred.width;
  const fps = extras?.fps ?? inferred.fps;
  const bitrate = extras?.bitrate ?? inferred.bitrate;
  const label =
    extras?.qualityLabel ||
    qualityLabel({ hasVideo, hasAudio, height, width, ext });

  return {
    formatId: extras?.formatId || (height ? `${height}p` : "direct"),
    ext,
    hasVideo,
    hasAudio,
    qualityLabel: label,
    url,
    width,
    height,
    fps,
    vcodec: extras?.vcodec,
    acodec: extras?.acodec,
    bitrate,
    filesize: extras?.filesize,
    tbr: extras?.tbr,
    protocol: extras?.protocol || kind,
    note: extras?.note,
  };
}

/** Best quality label for a media item (for badges / lists). */
export function bestQualityLabel(media: DetectedMedia): string {
  const formats = (media.formats || []).filter((f) => f.note !== "playing-only");
  if (!formats.length) {
    const f = buildFormatFromUrl(media.url, media.mimeType);
    return f.qualityLabel;
  }
  if (formats.some((f) => f.formatId === "best") && !formats.some((f) => f.height && f.formatId !== "best")) {
    const withH = formats.filter((f) => f.height);
    if (withH.length) {
      const h = Math.max(...withH.map((f) => f.height || 0));
      return qualityLabel({ hasVideo: true, hasAudio: true, height: h });
    }
    return "best";
  }
  const ranked = [...formats].sort((a, b) => {
    const ah = a.height || 0;
    const bh = b.height || 0;
    if (bh !== ah) return bh - ah;
    return (b.bitrate || 0) - (a.bitrate || 0);
  });
  const best = ranked[0];
  if (best.height) return qualityLabel(best);
  if (best.qualityLabel && best.qualityLabel !== "unknown" && !best.qualityLabel.includes("probe")) {
    return best.qualityLabel;
  }
  if (!best.hasVideo && best.hasAudio) return "audio";
  return best.ext?.toUpperCase() || media.kind.toUpperCase();
}

/** Human summary e.g. "1080p · 3 formats" or "720p–4K". */
export function qualityRangeLabel(media: DetectedMedia): string {
  const heights = (media.formats || [])
    .map((f) => f.height)
    .filter((h): h is number => typeof h === "number" && h > 0)
    .sort((a, b) => a - b);
  if (heights.length >= 2) {
    const lo = qualityLabel({ hasVideo: true, hasAudio: true, height: heights[0] });
    const hi = qualityLabel({ hasVideo: true, hasAudio: true, height: heights[heights.length - 1] });
    if (lo !== hi) return `${lo}–${hi}`;
    return hi;
  }
  return bestQualityLabel(media);
}

/** Factory for DetectedMedia with id, timestamps, and resolved title/kind defaults. */
export function createDetectedMedia(input: {
  url: string;
  pageUrl: string;
  title?: string;
  mimeType?: string;
  source?: DetectedMedia["source"];
  tabId?: number;
  formats?: MediaFormat[];
  duration?: number;
  thumbnail?: string;
  headers?: Record<string, string>;
  kind?: MediaKind;
}): DetectedMedia {
  const kind = input.kind || classifyUrl(input.url, input.mimeType);
  const formats =
    input.formats && input.formats.length > 0
      ? input.formats
      : [buildFormatFromUrl(input.url, input.mimeType)];

  return {
    id: makeId("media"),
    url: input.url,
    pageUrl: input.pageUrl,
    title: resolveMediaTitle({
      explicit: input.title,
      pageUrl: input.pageUrl,
      mediaUrl: input.url,
    }),
    kind,
    source: input.source || "network",
    formats,
    duration: input.duration,
    thumbnail: input.thumbnail,
    mimeType: input.mimeType,
    headers: input.headers,
    detectedAt: Date.now(),
    tabId: input.tabId,
  };
}

/** Strip site suffixes ("Title | Site", "Title - Site") and junk. */
export function cleanPageTitle(raw: string | undefined | null): string {
  if (!raw) return "";
  let t = raw.replace(/\s+/g, " ").trim();
  // Common "video title | Site Name" / "title - Site"
  t = t.replace(/\s*[\|·•–—-]\s*(YouTube|Vimeo|Twitch|Facebook|Instagram|TikTok|X|Twitter|Reddit|Dailymotion|Bilibili|Niconico).*$/i, "");
  // Trailing brand after last separator when right side is short (site name)
  const parts = t.split(/\s*[\|·•]\s*/);
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    if (last.length > 0 && last.length <= 28 && !/\d{3,4}p/i.test(last)) {
      t = parts.slice(0, -1).join(" · ").trim();
    }
  }
  return t.trim();
}

/** Meaningful title from media URL path/query (unique per file when possible). */
export function titleFromMediaUrl(mediaUrl: string): string {
  try {
    const u = new URL(mediaUrl);
    // Query keys that often hold human titles / ids
    for (const key of ["title", "name", "filename", "file", "video_id", "v", "id"]) {
      const v = u.searchParams.get(key);
      if (v && v.length >= 3 && v.length < 120 && !/^https?:/i.test(v)) {
        const cleaned = decodeURIComponent(v).replace(/[_+]+/g, " ").trim();
        if (cleaned && !isHashyId(cleaned)) return cleaned;
      }
    }
    const segments = u.pathname.split("/").filter(Boolean);
    // Prefer last non-generic segment
    for (let i = segments.length - 1; i >= 0; i--) {
      let seg = decodeURIComponent(segments[i]);
      seg = seg.replace(/\.(m3u8|mpd|mp4|webm|m4a|mp3|ts|m4s)$/i, "");
      if (/^(master|index|playlist|manifest|chunklist|media|video|stream|hls|dash|play|source|default)$/i.test(seg)) {
        continue;
      }
      // Skip pure quality labels
      if (/^\d{3,4}p$/i.test(seg) || /^(best|audio|video)$/i.test(seg)) continue;
      if (seg.length < 3 || seg.length > 140) continue;
      if (isHashyId(seg)) {
        // Keep short hash only as last resort later
        continue;
      }
      return seg.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
    }
    // Fall back to last segment even if hashy (better than site name alone)
    const last = segments[segments.length - 1];
    if (last) {
      return decodeURIComponent(last)
        .replace(/\.(m3u8|mpd|mp4|webm|m4a|mp3|ts|m4s)$/i, "")
        .slice(0, 80);
    }
  } catch {
    /* ignore */
  }
  return "";
}

/** Heuristic: UUID/hex/token strings make poor human titles. */
function isHashyId(s: string): boolean {
  const t = s.replace(/[^a-zA-Z0-9]/g, "");
  if (t.length < 8) return false;
  // Mostly hex / uuid / random tokens
  if (/^[a-f0-9-]{8,}$/i.test(s) && (s.match(/[a-f]/gi) || []).length >= 4) return true;
  if (/^[a-z0-9_-]{16,}$/i.test(s) && !/[aeiou]{2}/i.test(s) && s.replace(/[^a-z]/gi, "").length < s.length * 0.4) {
    return true;
  }
  return false;
}

function hostLabel(pageUrl: string): string {
  try {
    return new URL(pageUrl).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** True when title is basically just the site/domain name. */
export function isGenericSiteTitle(title: string, pageUrl: string): boolean {
  const t = title.toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (!t || t === "media" || t === "video" || t === "download" || t === "untitled") return true;
  const host = hostLabel(pageUrl).toLowerCase();
  if (!host) return false;
  const hostCore = host.replace(/\.[a-z]{2,}$/i, "").replace(/[^a-z0-9]+/g, "");
  if (t === hostCore || t === host.replace(/[^a-z0-9]+/g, "")) return true;
  // "Watch on Example" style
  if (t.length <= hostCore.length + 6 && t.includes(hostCore) && hostCore.length >= 4) return true;
  return false;
}

/**
 * Pick the best human title for a media item.
 * Prefers element-specific / URL-derived names over the shared page/site title
 * so multi-video pages don't all download as "Example.com".
 */
export function resolveMediaTitle(opts: {
  explicit?: string | null;
  pageTitle?: string | null;
  pageUrl: string;
  mediaUrl: string;
}): string {
  const explicit = cleanPageTitle(opts.explicit || "");
  const page = cleanPageTitle(opts.pageTitle || "");
  const fromUrl = titleFromMediaUrl(opts.mediaUrl);
  const host = hostLabel(opts.pageUrl);

  const candidates = [explicit, page, fromUrl].filter(Boolean) as string[];
  // Score candidates: specific + non-generic wins
  let best = "";
  let bestScore = -1;
  for (const c of candidates) {
    let score = Math.min(c.length, 80);
    if (isGenericSiteTitle(c, opts.pageUrl)) score -= 100;
    if (c === fromUrl && fromUrl && !isHashyId(fromUrl.replace(/\s/g, ""))) score += 40;
    if (c === explicit && explicit && !isGenericSiteTitle(explicit, opts.pageUrl)) score += 60;
    if (c === page && page && !isGenericSiteTitle(page, opts.pageUrl)) score += 25;
    if (isHashyId(c.replace(/\s/g, ""))) score -= 30;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }

  // If we only have a generic page title, combine with URL slug for uniqueness
  if (best && isGenericSiteTitle(best, opts.pageUrl) && fromUrl && fromUrl !== best) {
    best = `${best} - ${fromUrl}`;
  } else if (!best && fromUrl) {
    best = fromUrl;
  } else if (!best) {
    best = host || "media";
  }

  return sanitizeFilename(best);
}

/** When several items share one title, append URL slug or quality so filenames differ. */
export function disambiguateTitles(items: DetectedMedia[]): DetectedMedia[] {
  const byTitle = new Map<string, DetectedMedia[]>();
  for (const m of items) {
    const key = m.title.toLowerCase();
    const list = byTitle.get(key) || [];
    list.push(m);
    byTitle.set(key, list);
  }
  const out: DetectedMedia[] = [];
  for (const group of byTitle.values()) {
    if (group.length === 1) {
      out.push(group[0]);
      continue;
    }
    // Same title, different streams — make names unique
    group.forEach((m, i) => {
      const slug = titleFromMediaUrl(m.url);
      const q = bestQualityLabel(m);
      let suffix = "";
      if (slug && slug.toLowerCase() !== m.title.toLowerCase() && !m.title.toLowerCase().includes(slug.toLowerCase())) {
        suffix = slug;
      } else if (q && q !== "best" && q !== "unknown") {
        suffix = q;
      } else {
        suffix = String(i + 1);
      }
      out.push({
        ...m,
        title: sanitizeFilename(`${m.title} - ${suffix}`),
      });
    });
  }
  // Preserve score order
  const order = new Map(items.map((m, i) => [m.id, i]));
  return out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

/** Deduplicate media by normalized URL (strip ephemeral query params). */
export function mergeMediaLists(existing: DetectedMedia[], incoming: DetectedMedia[]): DetectedMedia[] {
  const map = new Map<string, DetectedMedia>();
  for (const m of existing) {
    if (shouldDropMedia(m)) continue;
    map.set(normalizeKey(m.url), m);
  }
  for (const m of incoming) {
    if (shouldDropMedia(m)) continue;
    const key = normalizeKey(m.url);
    const prev = map.get(key);
    if (!prev) {
      map.set(key, m);
      continue;
    }
    // Prefer richer title / more formats; keep higher-score source
    const mergedFormats = mergeFormats(prev.formats, m.formats);
    const preferIncoming =
      mediaScore({ ...m, formats: mergedFormats }) > mediaScore({ ...prev, formats: mergedFormats });
    map.set(key, {
      ...(preferIncoming ? prev : m),
      ...(preferIncoming ? m : prev),
      id: prev.id,
      title: preferTitle(prev, m),
      thumbnail: m.thumbnail || prev.thumbnail,
      formats: mergedFormats,
      source: preferSource(prev.source, m.source),
      kind: preferKind(prev.kind, m.kind),
      detectedAt: Math.min(prev.detectedAt, m.detectedAt),
      url: preferIncoming ? m.url : prev.url,
    });
  }

  // Collapse low-value progressive thumbs when a multi-format HLS/DASH exists on same page
  const list = [...map.values()];
  const hasLadder = list.some(
    (m) => (m.kind === "hls" || m.kind === "dash" || m.source === "manifest") && m.formats.length > 1
  );
  const filtered = hasLadder
    ? list.filter((m) => {
        if (m.formats.length > 1) return true;
        if (m.kind === "hls" || m.kind === "dash" || m.source === "manifest") return true;
        // Drop tiny progressive when we already have adaptive ladders
        const h = Math.max(0, ...m.formats.map((f) => f.height || 0));
        if (h > 0 && h <= 480 && (m.kind === "mp4" || m.kind === "webm" || m.kind === "blob")) {
          return false;
        }
        return true;
      })
    : list;

  return disambiguateTitles(filtered.sort((a, b) => mediaScore(b) - mediaScore(a)));
}

function preferTitle(a: DetectedMedia, b: DetectedMedia): string {
  const score = (m: DetectedMedia): number => {
    let s = Math.min(m.title.length, 100);
    if (isGenericSiteTitle(m.title, m.pageUrl)) s -= 80;
    const urlTitle = titleFromMediaUrl(m.url);
    if (urlTitle && m.title.toLowerCase().includes(urlTitle.toLowerCase().slice(0, 24))) s += 30;
    if (m.source === "dom" || m.source === "manifest") s += 10;
    return s;
  };
  return score(b) > score(a) ? b.title : a.title;
}

function shouldDropMedia(m: DetectedMedia): boolean {
  if (isPreviewOrThumbnailUrl(m.url)) return true;
  const bestH = Math.max(0, ...m.formats.map((f) => f.height || 0));
  const bestSz = Math.max(0, ...m.formats.map((f) => f.filesize || 0));
  if (
    isLikelyPreviewMedia({
      url: m.url,
      height: bestH || undefined,
      filesize: bestSz || undefined,
      duration: m.duration,
      kind: m.kind,
    })
  ) {
    // Keep if it's the only HLS/DASH master candidate (probe may fill formats later)
    if ((m.kind === "hls" || m.kind === "dash") && m.source === "manifest") return false;
    if (m.formats.length > 1) return false;
    return true;
  }
  return false;
}

function preferSource(a: DetectedMedia["source"], b: DetectedMedia["source"]): DetectedMedia["source"] {
  const rank: Record<string, number> = {
    manifest: 5,
    network: 4,
    mse: 3,
    dom: 2,
    "yt-dlp": 4,
    manual: 1,
  };
  return (rank[b] || 0) >= (rank[a] || 0) ? b : a;
}

function preferKind(a: MediaKind, b: MediaKind): MediaKind {
  const rank: Record<string, number> = {
    hls: 5,
    dash: 5,
    mp4: 3,
    webm: 3,
    live: 4,
    blob: 2,
    audio: 1,
    unknown: 0,
  };
  return (rank[b] || 0) >= (rank[a] || 0) ? b : a;
}

/** Dedup key: same asset under rotating cache-buster query params. */
function normalizeKey(url: string): string {
  try {
    const u = new URL(url);
    // Drop common cache-busters
    ["t", "timestamp", "cache", "_", "r", "rn"].forEach((k) => u.searchParams.delete(k));
    return `${u.origin}${u.pathname}${u.search}`;
  } catch {
    return url;
  }
}

function mergeFormats(a: MediaFormat[], b: MediaFormat[]): MediaFormat[] {
  const map = new Map<string, MediaFormat>();
  for (const f of [...a, ...b]) {
    const key =
      f.url ||
      f.formatId ||
      `${f.qualityLabel}:${f.ext}:${f.height || 0}:${f.bitrate || 0}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, f);
      continue;
    }
    // Prefer entry with more quality metadata
    map.set(key, {
      ...prev,
      ...f,
      height: f.height ?? prev.height,
      width: f.width ?? prev.width,
      fps: f.fps ?? prev.fps,
      bitrate: f.bitrate ?? prev.bitrate,
      filesize: f.filesize ?? prev.filesize,
      qualityLabel:
        (f.height || f.qualityLabel !== "unknown" ? f.qualityLabel : prev.qualityLabel) ||
        prev.qualityLabel,
    });
  }
  return [...map.values()].sort((x, y) => {
    const dh = (y.height || 0) - (x.height || 0);
    if (dh) return dh;
    return (y.bitrate || 0) - (x.bitrate || 0);
  });
}

/**
 * Choose a format for download given a quality preference string.
 * Skips "playing-only" rungs (current adaptive height, not max available).
 */
export function pickBestFormat(media: DetectedMedia, preference = "best"): MediaFormat {
  const formats = media.formats;
  if (!formats.length) {
    return buildFormatFromUrl(media.url, media.mimeType);
  }
  if (preference === "audio" || preference === "audio-only") {
    const audio = formats.find((f) => f.hasAudio && !f.hasVideo) || formats.find((f) => f.hasAudio);
    return audio || formats[0];
  }

  // Never treat "playing-only" adaptive rung as best
  const real = formats.filter((f) => f.note !== "playing-only");

  if (preference === "best" || preference === "best (source)") {
    const explicit = real.find((f) => f.formatId === "best");
    if (explicit) return explicit;
  }

  if (preference !== "best") {
    const target = parseInt(preference, 10);
    if (target > 0) {
      const pool = real.length ? real : formats;
      const match =
        pool.find((f) => f.hasVideo && f.height === target) ||
        pool
          .filter((f) => f.hasVideo && (f.height || 0) <= target)
          .sort((a, b) => (b.height || 0) - (a.height || 0))[0];
      if (match) return match;
    }
    const byId = formats.find((f) => f.formatId === preference);
    if (byId) return byId;
  }

  const pool = real.length ? real : formats;
  const combined = pool
    .filter((f) => f.hasVideo && f.hasAudio)
    .sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));
  if (combined[0]) return combined[0];
  return [...pool].sort((a, b) => (b.height || 0) - (a.height || 0))[0];
}
