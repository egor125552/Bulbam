import { afterEach, describe, expect, test, vi } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { validateVoiceStart } from "../worker/src/modules/media/domain/validation";
import { validateFileStart, FILE_CHUNK_SIZE_BYTES } from "../worker/src/modules/media/domain/file-validation";
import { api, clearObservedSlowNetwork, isSlowNetwork, reportSlowNetworkSignal } from "../web/js/api.js";
import { VoiceUploadSocket } from "../web/js/voice-upload-socket.js";

const swSource = readFileSync(new URL("../web/sw.js", import.meta.url), "utf8");
const presenceSource = readFileSync(new URL("../web/js/presence.js", import.meta.url), "utf8");
const voicePlayerSource = readFileSync(new URL("../web/js/voice-player.js", import.meta.url), "utf8");
const fileUploaderSource = readFileSync(new URL("../web/js/file-uploader.js", import.meta.url), "utf8");
const voiceRecorderSource = readFileSync(new URL("../web/js/voice-recorder.js", import.meta.url), "utf8");

afterEach(() => {
  clearObservedSlowNetwork();
  vi.useRealTimers();
});

describe("full-app 2G/GPRS/EDGE optimizations", () => {
  test("Service Worker serves cached content-versioned CSS without background re-download", async () => {
    const hooks = {};
    const fetchSpy = vi.fn(async (req) => ({ ok: true, url: req.url, clone() { return this; } }));
    const cachedResponse = { ok: true, cached: true };
    const cache = {
      match: vi.fn(async () => cachedResponse),
      put: vi.fn(async () => undefined)
    };
    const self = {
      location: { origin: "https://bulbam.test" },
      addEventListener(type, cb) { hooks[type] = cb; },
      skipWaiting() {},
      clients: { claim() {} }
    };
    runInNewContext(swSource, { self, URL, fetch: fetchSpy, caches: { open: async () => cache, match: async () => null }, console });

    // Content-hashed CSS (?v=<12-hex>): cache-first, zero background fetch!
    let responded = null;
    const waitUntil = vi.fn();
    hooks.fetch({
      request: { method: "GET", url: "https://bulbam.test/styles.css?v=c22bb0c9186d", mode: "same-origin" },
      respondWith(p) { responded = p; },
      waitUntil
    });
    expect(await responded).toBe(cachedResponse);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Unversioned CSS: still refreshes in background
    responded = null;
    hooks.fetch({
      request: { method: "GET", url: "https://bulbam.test/styles.css", mode: "same-origin" },
      respondWith(p) { responded = p; },
      waitUntil
    });
    expect(await responded).toBe(cachedResponse);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  test("server validates optional 2G chunkSizeBytes for voice and file uploads while keeping defaults", () => {
    expect(validateVoiceStart({ mimeType: "audio/webm;codecs=opus", bitrateBps: 24000 })).toEqual({
      mimeType: "audio/webm;codecs=opus",
      bitrateBps: 24000
    });
    expect(validateVoiceStart({ mimeType: "audio/webm;codecs=opus", bitrateBps: 24000, chunkSizeBytes: 64 * 1024 })).toEqual({
      mimeType: "audio/webm;codecs=opus",
      bitrateBps: 24000,
      chunkSizeBytes: 64 * 1024
    });
    expect(() => validateVoiceStart({ mimeType: "audio/webm;codecs=opus", bitrateBps: 24000, chunkSizeBytes: 1024 })).toThrow();
    expect(() => validateVoiceStart({ mimeType: "audio/webm;codecs=opus", bitrateBps: 24000, chunkSizeBytes: 512 * 1024 })).toThrow();

    const defaultFile = validateFileStart({ fileName: "doc.pdf", mimeType: "application/pdf", sizeBytes: 500 * 1024 });
    expect(defaultFile.chunkSizeBytes).toBe(FILE_CHUNK_SIZE_BYTES);
    expect(defaultFile.partCount).toBe(1);

    const slowFile = validateFileStart({
      fileName: "doc.pdf",
      mimeType: "application/pdf",
      sizeBytes: 500 * 1024,
      chunkSizeBytes: 128 * 1024
    });
    expect(slowFile.chunkSizeBytes).toBe(128 * 1024);
    expect(slowFile.partCount).toBe(4);
    expect(() => validateFileStart({ fileName: "doc.pdf", sizeBytes: 500 * 1024, chunkSizeBytes: 16 * 1024 })).toThrow();
  });

  test("VoiceUploadSocket extends ACK window when bufferedAmount is actively draining on 2G", async () => {
    vi.useFakeTimers();
    reportSlowNetworkSignal({ severity: "ultra-slow", ttlMs: 120_000 });
    const origWS = globalThis.WebSocket;
    const origLoc = globalThis.location;
    Object.defineProperty(globalThis, "location", { configurable: true, value: { protocol: "https:", host: "bulbam.test" } });

    class DrainingWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor() {
        this.readyState = DrainingWebSocket.OPEN;
        this.bufferedAmount = 64 * 1024;
        this.listeners = new Map();
        queueMicrotask(() => {
          this.emit("message", {
            data: JSON.stringify({
              type: "voice.upload.ready",
              sessionId: "s-2g",
              chunkSizeBytes: 64 * 1024,
              receivedParts: []
            })
          });
        });
      }
      addEventListener(type, cb) {
        const set = this.listeners.get(type) ?? new Set();
        set.add(cb);
        this.listeners.set(type, set);
      }
      emit(type, ev) {
        for (const cb of this.listeners.get(type) ?? []) cb(ev);
      }
      send() {
        // Simulate steady draining over 2G: after 20s buffered drops to 16 KiB, at 50s ACK arrives.
        setTimeout(() => { this.bufferedAmount = 16 * 1024; }, 20_000);
        setTimeout(() => {
          this.bufferedAmount = 0;
          this.emit("message", { data: JSON.stringify({ type: "voice.upload.ack", partNumber: 1, sizeBytes: 64 * 1024 }) });
        }, 50_000);
      }
      close() { this.readyState = DrainingWebSocket.CLOSED; }
    }
    globalThis.WebSocket = DrainingWebSocket;

    try {
      const sock = new VoiceUploadSocket("conv-2g", "s-2g");
      const sendPromise = sock.sendPart(1, new Blob([new Uint8Array(64 * 1024)]));
      await vi.advanceTimersByTimeAsync(51_000);
      const ack = await sendPromise;
      expect(ack).toMatchObject({ partNumber: 1, sizeBytes: 64 * 1024 });
      sock.close();
    } finally {
      globalThis.WebSocket = origWS;
      if (origLoc === undefined) delete globalThis.location;
      else Object.defineProperty(globalThis, "location", { configurable: true, value: origLoc });
    }
  });

  test("presence, voice player, voice recorder, and file uploader guard 2G radio contention", () => {
    // Periodic presence heartbeat skipped during active calls or when hidden + bounded timeoutMs
    expect(presenceSource).toContain('!isCallActive() && (typeof document === "undefined" || document.visibilityState === "visible")');
    expect(presenceSource).toContain("timeoutMs:8_000");

    // Voice player throttles progress heartbeat to 15s and skips redundant cacheVoice re-download on slow networks
    expect(voicePlayerSource).toContain("const SLOW_HEARTBEAT_MS = 15000;");
    expect(voicePlayerSource).toContain("controller.progressInFlight");
    expect(voicePlayerSource).toContain("if (isSlowNetwork() || !window.caches || message.voice.localUrl) return;");

    // Voice recorder requests 64 KiB chunks on slow networks
    expect(voiceRecorderSource).toContain("isSlowNetwork() ? { chunkSizeBytes: 64 * 1024 } : {}");

    // File uploader drops to 1 sequential worker, smaller chunks, and inactivity stall watchdog on 2G
    expect(fileUploaderSource).toContain("const maxConcurrency = isSlowNetwork() ? 1 : PARALLEL_CHUNKS;");
    expect(fileUploaderSource).toContain("SLOW_XHR_STALL_TIMEOUT_MS");
    expect(fileUploaderSource).toContain("armStallTimer");
  });

  test("api() intentional caller abort never latches slow-network mode or logs transport error", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("Aborted");
        err.name = "AbortError";
        reject(err);
      }, { once: true });
    }));
    try {
      clearObservedSlowNetwork();
      const ctrl = new AbortController();
      const promise = api("/api/v1/calls/demo/signals", { method: "POST", signal: ctrl.signal, retries: 2, timeoutMs: 12_000 });
      ctrl.abort();
      await expect(promise).rejects.toMatchObject({ name: "AbortError" });
      expect(isSlowNetwork()).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
