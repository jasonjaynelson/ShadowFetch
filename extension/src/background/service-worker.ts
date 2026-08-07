/**
 * ShadowFetch MV3 service worker.
 *
 * Single coordination point: network + content-script detections, badge,
 * download routing (browser vs Companion), and native-messaging bridge.
 * In-memory maps are the hot path; session/local storage is the popup fallback
 * after SW sleep.
 */
import browser from "webextension-polyfill";
import {
  isYouTube,
  qualityLabel,
  sanitizeFilename,
  type DetectedMedia,
  type DownloadOptions,
  type MediaFormat,
} from "@shadowfetch/shared";
import { getSettings, getTabMedia, saveTabMedia, clearTabMedia } from "../shared/storage";
import {
  createDetectedMedia,
  isLikelyMediaUrl,
  isLikelyPreviewMedia,
  isPreviewOrThumbnailUrl,
  mergeMediaLists,
  pickBestFormat,
  classifyUrl,
  inferQualityFromUrl,
  buildFormatFromUrl,
  resolveMediaTitle,
} from "../shared/media-utils";
import {
  isMasterPlaylist,
  isMediaPlaylist,
  parseM3u8Master,
  resolvePlaylistUri,
} from "../shared/hls";
import {
  connectCompanion,
  companionEnqueue,
  companionPing,
  isCompanionConnected,
  onNativeMessage,
} from "../shared/native-bridge";

/** Live detections per tab (authoritative while SW is awake). */
const tabMedia = new Map<number, DetectedMedia[]>();
/** Per-tab URL de-dupe; manifests re-probe even if already seen. */
const seenUrls = new Map<number, Set<string>>();
/** In-flight HLS master probes — avoid stampeding the same playlist. */
const probingHls = new Set<string>();

// ── Lifecycle ──────────────────────────────────────────────────────────

browser.runtime.onInstalled.addListener(async (details) => {
  console.info("[ShadowFetch] installed", details.reason);
  await ensureContextMenus();
  // Soft-connect companion (non-blocking)
  connectCompanion().catch(() => undefined);
});

browser.runtime.onStartup.addListener(() => {
  connectCompanion().catch(() => undefined);
});

// ── Network interception (media discovery) ─────────────────────────────

const MEDIA_TYPES = new Set([
  "media",
  "xmlhttprequest",
  "other",
  "object",
]);

browser.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const headers = details.responseHeaders || [];
    const mime =
      headers
        .find((h) => h.name.toLowerCase() === "content-type")
        ?.value?.split(";")[0]
        ?.trim() || undefined;
    const contentLength = headers.find((h) => h.name.toLowerCase() === "content-length")?.value;
    const filesize = contentLength ? parseInt(contentLength, 10) : undefined;

    if (!isLikelyMediaUrl(details.url, mime)) return;

    // Skip tiny segment-looking URLs without manifest hints unless mime is video
    if (
      !mime?.startsWith("video/") &&
      !mime?.startsWith("audio/") &&
      !/\.(m3u8|mpd|mp4|webm|m4s)(\?|#|$)/i.test(details.url) &&
      details.type === "xmlhttprequest"
    ) {
      // still allow m3u8-ish paths without extension
      if (!/manifest|playlist|master|index.*\.m3u/i.test(details.url)) return;
    }

    void addMediaFromNetwork(
      details.tabId,
      details.url,
      mime,
      details.originUrl || details.initiator,
      Number.isFinite(filesize) && (filesize as number) > 0 ? filesize : undefined
    );
  },
  { urls: ["<all_urls>"], types: [...MEDIA_TYPES] as browser.WebRequest.ResourceType[] },
  ["responseHeaders"]
);

/**
 * Ingest a network response that looked like media.
 * HLS gets a provisional entry immediately, then probe upgrades formats.
 */
async function addMediaFromNetwork(
  tabId: number,
  url: string,
  mime?: string,
  pageHint?: string,
  filesize?: number
): Promise<void> {
  const settings = await getSettings();
  if (!settings.autoDetect) return;

  if (isPreviewOrThumbnailUrl(url)) return;

  const tab = await browser.tabs.get(tabId).catch(() => null);
  const pageUrl = tab?.url || pageHint || "";
  if (!pageUrl || pageUrl.startsWith("chrome") || pageUrl.startsWith("about:")) return;

  if (settings.blockYouTubeInExtension && isYouTube(pageUrl)) {
    // Still record for companion-only path, mark specially
  }

  const domain = safeHost(pageUrl);
  if (domain && settings.ignoredDomains.includes(domain)) return;

  const kind = classifyUrl(url, mime);
  const inferred = inferQualityFromUrl(url);

  // Drop tiny progressive "preview" files early (common 100–300KB thumbs)
  if (
    isLikelyPreviewMedia({
      url,
      height: inferred.height,
      width: inferred.width,
      filesize,
      kind,
    })
  ) {
    return;
  }

  // Always probe HLS/DASH manifests (even if URL was seen) so we upgrade to full ladder
  const isManifest =
    kind === "hls" ||
    kind === "dash" ||
    /\.m3u8(\?|#|$)/i.test(url) ||
    /\.mpd(\?|#|$)/i.test(url) ||
    /mpegurl|dash\+xml/i.test(mime || "");

  const seen = seenUrls.get(tabId) || new Set<string>();
  if (seen.has(url) && !isManifest) return;
  seen.add(url);
  seenUrls.set(tabId, seen);

  // For HLS: don't register a single low media-playlist as the only quality —
  // probe first and only add multi-variant (or unknown-quality master).
  if (kind === "hls" || /\.m3u8(\?|#|$)/i.test(url) || /mpegurl/i.test(mime || "")) {
    void probeHlsMaster(tabId, url, pageUrl, tab?.title);
    // Still register master URL as a downloadable entry with "best" if probe is slow
    const format = buildFormatFromUrl(url, mime, {
      formatId: "hls-source",
      qualityLabel: "HLS (probe qualities…)",
      note: "manifest",
    });
    const media = createDetectedMedia({
      url,
      pageUrl,
      title: resolveMediaTitle({
        pageTitle: tab?.title,
        pageUrl,
        mediaUrl: url,
      }),
      mimeType: mime,
      source: "network",
      tabId,
      kind: "hls",
      formats: [
        format,
        {
          formatId: "best",
          ext: "mp4",
          hasVideo: true,
          hasAudio: true,
          qualityLabel: "best (source)",
          url,
          note: "Full adaptive stream via Companion",
        },
      ],
    });
    await upsertMedia(tabId, [media]);
    return;
  }

  const format = buildFormatFromUrl(url, mime, {
    ...inferred,
    filesize,
    formatId: inferred.height ? `${inferred.height}p` : "direct",
  });

  // Progressive: add best slot so user isn't stuck on URL-inferred (often wrong) height
  const formats: MediaFormat[] = [format];
  if (!inferred.height || inferred.height < 720) {
    formats.push({
      formatId: "best",
      ext: format.ext,
      hasVideo: true,
      hasAudio: true,
      qualityLabel: "best (source)",
      url,
      note: "Prefer Companion when site uses adaptive streaming",
    });
  }

  const media = createDetectedMedia({
    url,
    pageUrl,
    title: resolveMediaTitle({
      pageTitle: tab?.title,
      pageUrl,
      mediaUrl: url,
    }),
    mimeType: mime,
    source: "network",
    tabId,
    kind,
    formats,
  });

  await upsertMedia(tabId, [media]);
}

/**
 * Fetch and parse an m3u8. Masters yield a full quality ladder; media playlists
 * trigger guesses for a parent master so we don't lock users to one rung.
 */
async function probeHlsMaster(
  tabId: number,
  masterUrl: string,
  pageUrl: string,
  title?: string
): Promise<void> {
  if (probingHls.has(masterUrl)) return;
  probingHls.add(masterUrl);
  try {
    const res = await fetch(masterUrl, { credentials: "include" });
    if (!res.ok) return;
    const text = await res.text();

    // If this is a media playlist (single quality), try sibling/parent master candidates
    if (!isMasterPlaylist(text)) {
      if (isMediaPlaylist(text)) {
        for (const candidate of guessMasterUrls(masterUrl)) {
          void probeHlsMaster(tabId, candidate, pageUrl, title);
        }
      }
      return;
    }

    const variants = parseM3u8Master(text);
    if (!variants.length) return;

    const formats: MediaFormat[] = variants.map((v, i) => {
      const uri = resolvePlaylistUri(masterUrl, v.uri);
      const height = v.height;
      const width = v.width;
      return {
        formatId: height ? `hls-${height}p` : `hls-${i}`,
        ext: "mp4",
        width,
        height,
        fps: v.frameRate,
        bitrate: v.bandwidth,
        hasVideo: true,
        hasAudio: true,
        qualityLabel: height
          ? qualityLabel({ hasVideo: true, hasAudio: true, height })
          : v.bandwidth
            ? `${Math.round(v.bandwidth / 1000)}kbps`
            : `variant-${i + 1}`,
        url: uri,
        vcodec: v.codecs,
        protocol: "hls",
        note: v.resolution,
      };
    });

    // Prepend best (master URL) for Companion
    formats.unshift({
      formatId: "best",
      ext: "mp4",
      hasVideo: true,
      hasAudio: true,
      height: Math.max(...formats.map((f) => f.height || 0)) || undefined,
      qualityLabel: "best (all variants)",
      url: masterUrl,
      note: "Master playlist — Companion picks best",
    });

    const media = createDetectedMedia({
      url: masterUrl,
      pageUrl,
      title: resolveMediaTitle({
        pageTitle: title,
        pageUrl,
        mediaUrl: masterUrl,
      }),
      source: "manifest",
      tabId,
      kind: "hls",
      formats,
      mimeType: "application/vnd.apple.mpegurl",
    });

    await upsertMedia(tabId, [media]);
  } catch (e) {
    console.debug("[ShadowFetch] HLS probe failed", masterUrl, e);
  } finally {
    probingHls.delete(masterUrl);
  }
}

/** When we only see a media playlist, try common master playlist names nearby. */
function guessMasterUrls(mediaUrl: string): string[] {
  try {
    const u = new URL(mediaUrl);
    const path = u.pathname;
    const dir = path.replace(/\/[^/]*$/, "/");
    const names = [
      "master.m3u8",
      "index.m3u8",
      "playlist.m3u8",
      "manifest.m3u8",
      "prog_index.m3u8",
      "all.m3u8",
    ];
    const out: string[] = [];
    for (const name of names) {
      u.pathname = dir + name;
      out.push(u.href);
    }
    // strip quality segment in path: /720p/index.m3u8 → /index.m3u8 or /master.m3u8
    const stripped = path.replace(/\/(\d{3,4}p|high|med|low|audio)\/[^/]*$/i, "/master.m3u8");
    if (stripped !== path) {
      u.pathname = stripped;
      out.push(u.href);
    }
    return out;
  } catch {
    return [];
  }
}

// ── Messages from content scripts / popup ──────────────────────────────

browser.runtime.onMessage.addListener(
  (message: unknown, sender: browser.Runtime.MessageSender) => {
    return handleMessage(message as { type: string; payload?: unknown }, sender);
  }
);

async function handleMessage(
  message: { type: string; payload?: unknown },
  sender: browser.Runtime.MessageSender
): Promise<unknown> {
  const tabId = sender.tab?.id;
  switch (message.type) {
    case "MEDIA_DETECTED": {
      if (tabId == null) return { ok: false };
      const items = message.payload as DetectedMedia[];
      await upsertMedia(tabId, items.map((m) => ({ ...m, tabId })));
      return { ok: true };
    }
    case "GET_TAB_MEDIA": {
      const id = (message.payload as { tabId?: number })?.tabId ?? tabId;
      if (id == null) return [];
      return tabMedia.get(id) || (await getTabMedia(id));
    }
    case "GET_ACTIVE_MEDIA": {
      const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) return { media: [], tab: null, companion: null };
      const media = tabMedia.get(tab.id) || (await getTabMedia(tab.id));
      const companion = await companionPing().catch(() => null);
      return { media, tab: { id: tab.id, url: tab.url, title: tab.title }, companion };
    }
    case "DOWNLOAD_MEDIA": {
      return downloadMedia(message.payload as DownloadRequest);
    }
    case "BATCH_DOWNLOAD": {
      const reqs = message.payload as DownloadRequest[];
      const results = [];
      for (const r of reqs) results.push(await downloadMedia(r));
      return results;
    }
    case "COMPANION_STATUS": {
      return companionPing();
    }
    case "CLEAR_TAB_MEDIA": {
      const id = (message.payload as { tabId: number }).tabId;
      tabMedia.delete(id);
      seenUrls.delete(id);
      await clearTabMedia(id);
      await updateBadge(id);
      return { ok: true };
    }
    case "OPEN_OPTIONS": {
      await browser.runtime.openOptionsPage();
      return { ok: true };
    }
    case "PING":
      return { ok: true, version: browser.runtime.getManifest().version };
    default:
      return { error: `Unknown message type: ${message.type}` };
  }
}

interface DownloadRequest {
  media: DetectedMedia;
  formatId?: string;
  quality?: string;
  /** Explicit override; undefined means "policy decides from stream kind + settings". */
  useCompanion?: boolean;
  options?: DownloadOptions;
}

/**
 * Route a download: progressive → chrome.downloads when possible;
 * HLS/DASH/blob/YouTube policy → Companion. Falls back only when the stream
 * does not strictly need Companion.
 */
async function downloadMedia(req: DownloadRequest): Promise<{ ok: boolean; method: string; error?: string; jobId?: string }> {
  const settings = await getSettings();
  const media = req.media;
  const quality = req.quality || settings.defaultQuality;
  const format = req.formatId
    ? media.formats.find((f) => f.formatId === req.formatId) || pickBestFormat(media, quality)
    : pickBestFormat(media, quality);

  const url = format.url || media.url;
  const pageIsYt = isYouTube(media.pageUrl) || isYouTube(media.url);

  // Direct progressive files can go through chrome.downloads immediately (Save As is snappy).
  // HLS/DASH/live/blob need Companion + yt-dlp.
  const needsCompanion =
    media.kind === "hls" ||
    media.kind === "dash" ||
    media.kind === "live" ||
    media.kind === "blob" ||
    !url ||
    url.startsWith("blob:") ||
    (pageIsYt && settings.blockYouTubeInExtension);

  // Explicit true/false from caller wins; otherwise companion only when the stream needs it.
  const preferCompanion =
    req.useCompanion === true
      ? true
      : req.useCompanion === false
        ? false
        : Boolean(settings.useCompanion && needsCompanion);

  // Policy: YouTube via companion only when blocked in extension
  if (pageIsYt && settings.blockYouTubeInExtension) {
    if (!settings.useCompanion && req.useCompanion !== true) {
      return { ok: false, method: "none", error: "YouTube downloads require the ShadowFetch Companion app." };
    }
    try {
      const job = await companionEnqueue(media.pageUrl || media.url, media.title, {
        formatId: format.formatId,
        quality,
        ...req.options,
      }, media.pageUrl);
      return { ok: true, method: "companion", jobId: job.id };
    } catch (e) {
      return {
        ok: false,
        method: "companion",
        error: e instanceof Error ? e.message : "Companion unavailable. Install ShadowFetch Companion.",
      };
    }
  }

  if (preferCompanion) {
    try {
      // Fail fast if companion is offline so we can fall back to browser download
      const ok = isCompanionConnected() || (await connectCompanion(2000));
      if (ok) {
        const job = await companionEnqueue(
          media.kind === "hls" || media.kind === "dash" ? media.url : media.pageUrl || media.url,
          media.title,
          {
            formatId: format.formatId,
            quality,
            ...req.options,
          },
          media.pageUrl
        );
        return { ok: true, method: "companion", jobId: job.id };
      }
    } catch {
      /* fall through to browser download when possible */
    }
    // Companion was required but unavailable
    if (needsCompanion) {
      return {
        ok: false,
        method: "companion",
        error: "Companion unavailable. Install ShadowFetch Companion for HLS/DASH streams.",
      };
    }
  }

  // Simple progressive download via chrome.downloads — starts immediately
  if (!url || url.startsWith("blob:")) {
    return {
      ok: false,
      method: "browser",
      error: "This stream requires the Companion app (blob/HLS/DASH).",
    };
  }

  try {
    const filename = `${sanitizeFilename(media.title)}.${format.ext || "mp4"}`;
    const downloadId = await browser.downloads.download({
      url,
      filename: `ShadowFetch/${filename}`,
      saveAs: false,
      conflictAction: "uniquify",
    });
    return { ok: true, method: "browser", jobId: String(downloadId) };
  } catch (e) {
    return {
      ok: false,
      method: "browser",
      error: e instanceof Error ? e.message : "Download failed",
    };
  }
}

// ── Tab media state ────────────────────────────────────────────────────

async function upsertMedia(tabId: number, incoming: DetectedMedia[]): Promise<void> {
  const prev = tabMedia.get(tabId) || [];
  const merged = mergeMediaLists(prev, incoming);
  tabMedia.set(tabId, merged);
  await saveTabMedia(tabId, merged);
  await updateBadge(tabId);

  // Notify popup if open
  browser.runtime
    .sendMessage({ type: "MEDIA_UPDATED", payload: { tabId, media: merged } })
    .catch(() => undefined);
}

async function updateBadge(tabId: number): Promise<void> {
  const settings = await getSettings();
  if (!settings.showBadge) {
    await browser.action.setBadgeText({ tabId, text: "" });
    return;
  }
  const count = (tabMedia.get(tabId) || []).length;
  await browser.action.setBadgeText({ tabId, text: count > 0 ? String(count) : "" });
  await browser.action.setBadgeBackgroundColor({ tabId, color: "#6C5CE7" });
}

browser.tabs.onRemoved.addListener((tabId) => {
  tabMedia.delete(tabId);
  seenUrls.delete(tabId);
  void clearTabMedia(tabId);
});

browser.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" && changeInfo.url) {
    tabMedia.delete(tabId);
    seenUrls.delete(tabId);
    void clearTabMedia(tabId);
    void updateBadge(tabId);
  }
});

// ── Commands & context menus ───────────────────────────────────────────

browser.commands.onCommand.addListener(async (command) => {
  if (command === "download-best") {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    const media = tabMedia.get(tab.id) || (await getTabMedia(tab.id));
    if (!media[0]) {
      await notify("ShadowFetch", "No media detected on this page.");
      return;
    }
    const result = await downloadMedia({ media: media[0] });
    await notify(
      "ShadowFetch",
      result.ok ? `Downloading: ${media[0].title}` : result.error || "Download failed"
    );
  }
});

async function ensureContextMenus(): Promise<void> {
  await browser.contextMenus.removeAll().catch(() => undefined);
  browser.contextMenus.create({
    id: "sf-download-link",
    title: "Download with ShadowFetch",
    contexts: ["link", "video", "audio"],
  });
  browser.contextMenus.create({
    id: "sf-download-page",
    title: "Grab page with Companion (yt-dlp)",
    contexts: ["page"],
  });
}

browser.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "sf-download-link") {
    const url = info.srcUrl || info.linkUrl;
    if (!url || !tab?.id) return;
    const media = createDetectedMedia({
      url,
      pageUrl: tab.url || url,
      title: tab.title,
      source: "manual",
      tabId: tab.id,
    });
    // Smart path: progressive → browser (instant); HLS/DASH → companion
    await downloadMedia({ media });
  }
  if (info.menuItemId === "sf-download-page" && tab?.url) {
    try {
      await companionEnqueue(tab.url, tab.title || "page", { quality: "best" }, tab.url);
      await notify("ShadowFetch", "Queued in Companion");
    } catch (e) {
      await notify("ShadowFetch", e instanceof Error ? e.message : "Companion not available");
    }
  }
});

// ── Companion progress fan-out ─────────────────────────────────────────

onNativeMessage((msg) => {
  if (msg.type === "progress" || msg.type === "job_update") {
    browser.runtime.sendMessage({ type: "COMPANION_EVENT", payload: msg }).catch(() => undefined);
  }
});

// Periodic ping keeps the native port warm while connected; MV3 SW otherwise sleeps.
browser.alarms.create("sf-keepalive", { periodInMinutes: 1 });
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "sf-keepalive" && isCompanionConnected()) {
    companionPing().catch(() => undefined);
  }
});

async function notify(title: string, message: string): Promise<void> {
  try {
    await browser.notifications.create({
      type: "basic",
      iconUrl: "icons/icon-128.png",
      title,
      message,
    });
  } catch {
    console.info(`[ShadowFetch] ${title}: ${message}`);
  }
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

console.info("[ShadowFetch] service worker ready");
