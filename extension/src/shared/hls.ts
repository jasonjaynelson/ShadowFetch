/**
 * Lightweight HLS master playlist helpers (service worker / offscreen).
 *
 * Only masters matter for quality ladders: media playlists are single-rung
 * and get upgraded by probing sibling master names when possible.
 */

export interface HlsVariant {
  bandwidth?: number;
  resolution?: string;
  width?: number;
  height?: number;
  codecs?: string;
  uri: string;
  frameRate?: number;
}

/**
 * Parse `#EXT-X-STREAM-INF` variants from a master playlist.
 * Sorted highest resolution first so UI defaults land on the top rung.
 */
export function parseM3u8Master(text: string): HlsVariant[] {
  const lines = text.split(/\r?\n/);
  const variants: HlsVariant[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = parseAttrs(line.slice("#EXT-X-STREAM-INF:".length));
    // RFC: URI is the next non-empty line after STREAM-INF
    const uri = (lines[i + 1] || "").trim();
    if (!uri || uri.startsWith("#")) continue;
    const res = attrs.RESOLUTION || "";
    const [w, h] = res.split("x").map((n) => parseInt(n, 10));
    variants.push({
      bandwidth: attrs.BANDWIDTH ? parseInt(attrs.BANDWIDTH, 10) : undefined,
      resolution: res || undefined,
      width: Number.isFinite(w) ? w : undefined,
      height: Number.isFinite(h) ? h : undefined,
      codecs: attrs.CODECS?.replace(/"/g, ""),
      uri,
      frameRate: attrs["FRAME-RATE"] ? parseFloat(attrs["FRAME-RATE"]) : undefined,
    });
  }
  return variants.sort((a, b) => (b.height || 0) - (a.height || 0));
}

/** Masters list alternate renditions; media playlists list segments. */
export function isMasterPlaylist(text: string): boolean {
  return text.includes("#EXT-X-STREAM-INF");
}

export function isMediaPlaylist(text: string): boolean {
  return text.includes("#EXTINF") || text.includes("#EXT-X-TARGETDURATION");
}

/** Parse `KEY=VALUE,KEY="quoted"` attribute lists from EXT tags. */
function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=(".*?"|[^,]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    out[m[1].toUpperCase()] = m[2].replace(/^"|"$/g, "");
  }
  return out;
}

/** Resolve relative variant URIs against the master playlist URL. */
export function resolvePlaylistUri(masterUrl: string, relative: string): string {
  try {
    return new URL(relative, masterUrl).href;
  } catch {
    return relative;
  }
}
