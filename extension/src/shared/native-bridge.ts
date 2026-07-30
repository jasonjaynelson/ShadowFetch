import browser from "webextension-polyfill";
import {
  NATIVE_HOST_NAME,
  PROTOCOL_VERSION,
  makeId,
  type CompanionStatus,
  type CompanionSettings,
  type DownloadJob,
  type DownloadOptions,
  type NativeEnvelope,
  type NativeMessageType,
} from "@shadowfetch/shared";

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

let port: browser.Runtime.Port | null = null;
let connected = false;
let connecting: Promise<boolean> | null = null;
const pending = new Map<string, Pending>();
const listeners = new Set<(msg: NativeEnvelope) => void>();

export function onNativeMessage(cb: (msg: NativeEnvelope) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function isCompanionConnected(): boolean {
  return connected;
}

function dispatch(msg: NativeEnvelope): void {
  for (const cb of listeners) {
    try {
      cb(msg);
    } catch {
      /* ignore listener errors */
    }
  }
  if (msg.id && pending.has(msg.id)) {
    const p = pending.get(msg.id)!;
    clearTimeout(p.timer);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error));
    else p.resolve(msg.payload);
  }
}

export async function connectCompanion(timeoutMs = 2500): Promise<boolean> {
  if (connected && port) return true;
  if (connecting) return connecting;

  connecting = (async () => {
    try {
      port = browser.runtime.connectNative(NATIVE_HOST_NAME);
      connected = true;

      port.onMessage.addListener((raw) => {
        const msg = raw as NativeEnvelope;
        if (msg && typeof msg === "object" && msg.type) dispatch(msg);
      });

      port.onDisconnect.addListener(() => {
        connected = false;
        port = null;
        const err = browser.runtime.lastError?.message || "Companion disconnected";
        for (const [id, p] of pending) {
          clearTimeout(p.timer);
          p.reject(new Error(err));
          pending.delete(id);
        }
      });

      // Short handshake — do not block downloads for a full 30s if host is missing/slow
      await send("ping", {}, timeoutMs);
      return true;
    } catch {
      try {
        port?.disconnect();
      } catch {
        /* ignore */
      }
      connected = false;
      port = null;
      return false;
    } finally {
      connecting = null;
    }
  })();

  return connecting;
}

export function disconnectCompanion(): void {
  try {
    port?.disconnect();
  } catch {
    /* ignore */
  }
  port = null;
  connected = false;
}

export function send<T = unknown>(
  type: NativeMessageType,
  payload?: unknown,
  timeoutMs = 30000
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (!port || !connected) {
      reject(new Error("Companion not connected"));
      return;
    }
    const id = makeId("msg");
    const envelope: NativeEnvelope = {
      v: PROTOCOL_VERSION,
      id,
      type,
      payload,
      ts: Date.now(),
    };
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout waiting for companion response: ${type}`));
    }, timeoutMs);
    pending.set(id, {
      resolve: resolve as (v: unknown) => void,
      reject,
      timer,
    });
    try {
      port.postMessage(envelope);
    } catch (e) {
      clearTimeout(timer);
      pending.delete(id);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}

export async function companionPing(): Promise<CompanionStatus | null> {
  const ok = await connectCompanion();
  if (!ok) return null;
  try {
    return await send<CompanionStatus>("ping");
  } catch {
    return null;
  }
}

export async function companionEnqueue(
  url: string,
  title: string,
  options: DownloadOptions,
  pageUrl?: string
): Promise<DownloadJob> {
  const ok = await connectCompanion();
  if (!ok) throw new Error("Companion not connected");
  // Enqueue should return as soon as the job is accepted (host spawns download in background)
  return send<DownloadJob>("enqueue", { url, title, options, pageUrl }, 8000);
}

export async function companionListQueue(): Promise<DownloadJob[]> {
  await connectCompanion();
  return send<DownloadJob[]>("list_queue");
}

export async function companionGetSettings(): Promise<CompanionSettings> {
  await connectCompanion();
  return send<CompanionSettings>("get_settings");
}

export async function companionSetSettings(
  partial: Partial<CompanionSettings>
): Promise<CompanionSettings> {
  await connectCompanion();
  return send<CompanionSettings>("set_settings", partial);
}
