/**
 * Extension options page — detection policy, Companion preferences, appearance.
 * Persists to chrome.storage.local under the same key the service worker reads.
 */
import { useEffect, useState } from "react";
import browser from "webextension-polyfill";
import {
  DEFAULT_EXTENSION_SETTINGS,
  type ExtensionSettings,
  type CompanionStatus,
} from "@shadowfetch/shared";

export function OptionsApp() {
  const [settings, setSettings] = useState<ExtensionSettings>(DEFAULT_EXTENSION_SETTINGS);
  const [companion, setCompanion] = useState<CompanionStatus | null>(null);
  const [saved, setSaved] = useState(false);
  const [ignoredText, setIgnoredText] = useState("");

  useEffect(() => {
    void (async () => {
      const r = await browser.storage.local.get("settings");
      const s = { ...DEFAULT_EXTENSION_SETTINGS, ...(r.settings as Partial<ExtensionSettings>) };
      setSettings(s);
      setIgnoredText((s.ignoredDomains || []).join("\n"));
      const status = (await browser.runtime.sendMessage({ type: "COMPANION_STATUS" })) as CompanionStatus | null;
      setCompanion(status);
    })();
  }, []);

  function patch<K extends keyof ExtensionSettings>(key: K, value: ExtensionSettings[K]) {
    setSettings((prev) => ({ ...prev, [key]: value }));
    setSaved(false);
  }

  async function save() {
    const next: ExtensionSettings = {
      ...settings,
      ignoredDomains: ignoredText
        .split(/[\n,]+/)
        .map((s) => s.trim().replace(/^www\./, ""))
        .filter(Boolean),
    };
    await browser.storage.local.set({ settings: next });
    setSettings(next);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  }

  async function refreshCompanion() {
    const status = (await browser.runtime.sendMessage({ type: "COMPANION_STATUS" })) as CompanionStatus | null;
    setCompanion(status);
  }

  return (
    <div className="wrap">
      <header>
        <h1>ShadowFetch Settings</h1>
        <p>Privacy-first defaults. Nothing leaves your machine unless you download something.</p>
      </header>

      <section className="card">
        <h2>Detection</h2>
        <div className="row">
          <label>
            <span>Auto-detect media</span>
            <small>Scan network + DOM for playable streams</small>
          </label>
          <input
            type="checkbox"
            checked={settings.autoDetect}
            onChange={(e) => patch("autoDetect", e.target.checked)}
          />
        </div>
        <div className="row">
          <label>
            <span>Show badge count</span>
            <small>Number of detected items on the toolbar icon</small>
          </label>
          <input
            type="checkbox"
            checked={settings.showBadge}
            onChange={(e) => patch("showBadge", e.target.checked)}
          />
        </div>
        <div className="row">
          <label>
            <span>Default quality</span>
            <small>Used when no format is chosen in the popup</small>
          </label>
          <select
            value={settings.defaultQuality}
            onChange={(e) => patch("defaultQuality", e.target.value)}
          >
            <option value="best">Best available</option>
            <option value="2160">4K</option>
            <option value="1440">1440p</option>
            <option value="1080">1080p</option>
            <option value="720">720p</option>
            <option value="480">480p</option>
            <option value="audio">Audio only</option>
          </select>
        </div>
        <div className="row">
          <label>
            <span>Ignored domains</span>
            <small>One hostname per line — never scan these sites</small>
          </label>
          <textarea
            value={ignoredText}
            onChange={(e) => {
              setIgnoredText(e.target.value);
              setSaved(false);
            }}
            rows={4}
            style={{
              width: 220,
              background: "var(--bg)",
              color: "var(--text)",
              border: "1px solid var(--border)",
              borderRadius: 8,
              padding: 8,
              font: "inherit",
            }}
          />
        </div>
      </section>

      <section className="card">
        <h2>Companion & policy</h2>
        <div className="row">
          <label>
            <span>Prefer Companion app</span>
            <small>HLS/DASH/yt-dlp extraction, merge, convert</small>
          </label>
          <input
            type="checkbox"
            checked={settings.useCompanion}
            onChange={(e) => patch("useCompanion", e.target.checked)}
          />
        </div>
        <div className="row">
          <label>
            <span>YouTube via Companion only</span>
            <small>
              Extension will not hit YouTube download endpoints; uses yt-dlp in the desktop app
            </small>
          </label>
          <input
            type="checkbox"
            checked={settings.blockYouTubeInExtension}
            onChange={(e) => patch("blockYouTubeInExtension", e.target.checked)}
          />
        </div>
        <div className="row">
          <label>
            <span>Companion status</span>
            <small>
              {companion
                ? `v${companion.version} · yt-dlp ${companion.ytDlpVersion || "?"} · FFmpeg ${companion.ffmpegVersion || "?"} · queue ${companion.queueLength}`
                : "Not connected — install and run ShadowFetch Companion"}
            </small>
          </label>
          <button className="btn btn-ghost" onClick={() => void refreshCompanion()}>
            Recheck
          </button>
        </div>
      </section>

      <section className="card">
        <h2>Appearance</h2>
        <div className="row">
          <label>
            <span>Theme</span>
            <small>Popup follows this preference</small>
          </label>
          <select
            value={String(settings.darkMode)}
            onChange={(e) => {
              const v = e.target.value;
              patch("darkMode", v === "system" ? "system" : v === "true");
            }}
          >
            <option value="system">System</option>
            <option value="true">Dark</option>
            <option value="false">Light</option>
          </select>
        </div>
        <div className="row">
          <label>
            <span>Language</span>
            <small>Uses browser locale packs when available</small>
          </label>
          <select value={settings.language} onChange={(e) => patch("language", e.target.value)}>
            <option value="en">English</option>
            <option value="zh_CN">简体中文</option>
            <option value="ja">日本語</option>
            <option value="es">Español</option>
            <option value="de">Deutsch</option>
            <option value="fr">Français</option>
          </select>
        </div>
      </section>

      <div className="actions">
        <button className="btn btn-primary" onClick={() => void save()}>
          Save settings
        </button>
        <button
          className="btn btn-ghost"
          onClick={() => {
            setSettings(DEFAULT_EXTENSION_SETTINGS);
            setIgnoredText("");
            setSaved(false);
          }}
        >
          Reset defaults
        </button>
      </div>
      {saved && <p className="status ok">Saved.</p>}

      <p className="note">
        ShadowFetch never phones home. Cookies and media URLs stay on your device. For DRM-protected
        streams (Widevine/FairPlay), downloads are not supported — that is by design and by law.
        See docs/LIMITATIONS.md.
      </p>
    </div>
  );
}
