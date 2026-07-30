/**
 * Offscreen document for work that service workers cannot do well
 * (e.g. parsing large m3u8 text, future audio decode).
 */
chrome.runtime.onMessage.addListener(
  (
    msg: { type?: string; payload?: unknown },
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response?: unknown) => void
  ) => {
    if (msg?.type === "OFFSCREEN_PARSE_M3U8") {
      try {
        const text = msg.payload as string;
        sendResponse({ ok: true, variants: parseM3u8Master(text) });
      } catch (e) {
        sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) });
      }
      return true;
    }
    return false;
  }
);

export interface HlsVariant {
  bandwidth?: number;
  resolution?: string;
  width?: number;
  height?: number;
  codecs?: string;
  uri: string;
  frameRate?: number;
}

function parseM3u8Master(text: string): HlsVariant[] {
  const lines = text.split(/\r?\n/);
  const variants: HlsVariant[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line.startsWith("#EXT-X-STREAM-INF:")) continue;
    const attrs = parseAttrs(line.slice("#EXT-X-STREAM-INF:".length));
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

function parseAttrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Z0-9-]+)=(".*?"|[^,]*)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    out[m[1].toUpperCase()] = m[2].replace(/^"|"$/g, "");
  }
  return out;
}
