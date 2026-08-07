/**
 * Extension persistence: settings (local) and per-tab media (session-first).
 *
 * Session storage is preferred for media so navigating away naturally drops
 * noise; we fall back to local with a timestamp when session APIs are missing.
 */
import browser from "webextension-polyfill";
import {
  DEFAULT_EXTENSION_SETTINGS,
  type ExtensionSettings,
  type DetectedMedia,
} from "@shadowfetch/shared";

const SETTINGS_KEY = "settings";
const MEDIA_PREFIX = "media:";

/** Merge stored settings over defaults so new keys appear without migration. */
export async function getSettings(): Promise<ExtensionSettings> {
  const r = await browser.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_EXTENSION_SETTINGS, ...(r[SETTINGS_KEY] as Partial<ExtensionSettings> | undefined) };
}

export async function setSettings(partial: Partial<ExtensionSettings>): Promise<ExtensionSettings> {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await browser.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

/**
 * Persist the working set of media for a tab.
 * Prefer session (ephemeral, tab-scoped lifetime); local is a compatibility shim.
 */
export async function saveTabMedia(tabId: number, items: DetectedMedia[]): Promise<void> {
  await browser.storage.session?.set?.({ [`${MEDIA_PREFIX}${tabId}`]: items }).catch(async () => {
    // session storage may be unavailable; fall back to local with short TTL marker
    await browser.storage.local.set({
      [`${MEDIA_PREFIX}${tabId}`]: { items, ts: Date.now() },
    });
  });
}

export async function getTabMedia(tabId: number): Promise<DetectedMedia[]> {
  try {
    if (browser.storage.session) {
      const r = await browser.storage.session.get(`${MEDIA_PREFIX}${tabId}`);
      const v = r[`${MEDIA_PREFIX}${tabId}`];
      if (Array.isArray(v)) return v as DetectedMedia[];
    }
  } catch {
    /* fall through */
  }
  const r = await browser.storage.local.get(`${MEDIA_PREFIX}${tabId}`);
  const v = r[`${MEDIA_PREFIX}${tabId}`];
  if (Array.isArray(v)) return v as DetectedMedia[];
  // Local fallback wraps items + ts from saveTabMedia's catch path
  if (v && typeof v === "object" && Array.isArray((v as { items: DetectedMedia[] }).items)) {
    return (v as { items: DetectedMedia[] }).items;
  }
  return [];
}

export async function clearTabMedia(tabId: number): Promise<void> {
  try {
    await browser.storage.session?.remove?.(`${MEDIA_PREFIX}${tabId}`);
  } catch {
    /* ignore */
  }
  await browser.storage.local.remove(`${MEDIA_PREFIX}${tabId}`);
}
