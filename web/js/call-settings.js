// Persistent user preferences for WebRTC call stability, smart auto-bitrate,
// and telemetry-driven playout delay draining.

const STORAGE_KEY = "bulbam.calls.settings.v1";

export const DEFAULT_CALL_SETTINGS = Object.freeze({
  autoRecovery: true,
  smartAutoBitrate: true,
  autoDelayDrain: true
});

export function normalizeCallSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    autoRecovery: source.autoRecovery !== false,
    smartAutoBitrate: source.smartAutoBitrate !== false,
    autoDelayDrain: source.autoDelayDrain !== false
  };
}

export function getCallSettings(storage = null) {
  try {
    const target = storage ?? globalThis.localStorage;
    const raw = target?.getItem?.(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CALL_SETTINGS };
    return normalizeCallSettings(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_CALL_SETTINGS };
  }
}

export function updateCallSettings(patch, storage = null) {
  const next = normalizeCallSettings({
    ...getCallSettings(storage),
    ...(patch && typeof patch === "object" ? patch : {})
  });
  try {
    const target = storage ?? globalThis.localStorage;
    target?.setItem?.(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Private browsing or storage quota must never block call settings in memory.
  }
  if (typeof window !== "undefined" && typeof CustomEvent !== "undefined") {
    window.dispatchEvent(new CustomEvent("bulbam:call-settings-changed", { detail: { settings: next } }));
  }
  return next;
}
