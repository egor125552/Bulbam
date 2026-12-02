import { afterEach, describe, expect, test, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createJitterBufferController } from "../web/js/call-jitter-controller.js";
import { computeCallPollingIntervals } from "../web/js/call-polling-policy.js";
import { clearDiagnostics, diagnosticText, logDiagnostic } from "../web/js/diagnostics-log.js";

describe("Edge jitter controller adaptive flush & backoff", () => {
  test("scales flush threshold with high Edge jitter to avoid false audio chopping", () => {
    let clock = 10_000;
    const controller = createJitterBufferController({ now: () => clock });
    // High Edge jitter = 120ms -> threshold = max(420, round(120*4.5 + 280)) = 820ms.
    // Playout delay = 650ms (below 820ms) should NOT flush!
    controller.onStatsSample({
      lossRate: 0,
      jitterMs: 120,
      packetDelta: 50,
      actualBufferDelayMs: 650,
      concealedRatio: 0,
      autoDelayDrain: true
    });
    expect(controller.consumeFlushRequest()).toBe(false);

    clock = 11_000;
    controller.onStatsSample({
      lossRate: 0,
      jitterMs: 120,
      packetDelta: 50,
      actualBufferDelayMs: 680,
      concealedRatio: 0,
      autoDelayDrain: true
    });
    expect(controller.consumeFlushRequest()).toBe(false);
  });

  test("exponentially backs off flush cooldown when flushes do not reduce stuck delay", () => {
    let clock = 10_000;
    const controller = createJitterBufferController({ now: () => clock });
    const stuck = {
      lossRate: 0,
      jitterMs: 15,
      packetDelta: 50,
      actualBufferDelayMs: 900,
      concealedRatio: 0,
      autoDelayDrain: true
    };

    // 1st flush after 2 clean ticks (t = 10s, 11s)
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(false);
    clock = 11_000;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(true);

    // 2nd flush allowed after initial 6s cooldown (t = 17.5s, 18.5s) -> still stuck at 900ms!
    clock = 17_500;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(false);
    clock = 18_500;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(true);

    // 3rd flush at +7.5s (t = 25s, 26s) increments ineffectiveFlushes to 2 -> next cooldown backs off to 24s!
    clock = 25_000;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(false);
    clock = 26_000;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(true);

    // Now cooldown is 24s (until t = 50s): at t = 35s and t = 40s it must NOT chop audio!
    clock = 35_000;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(false);
    clock = 40_000;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(false);

    // After 24s cooldown expires (t = 50.5s, since drainStuckStreak is already >= 2), retry fires -> next cooldown 48s!
    clock = 50_500;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(true);

    // During 48s cooldown (t = 70s, 71s) it stays silent
    clock = 70_000;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(false);
    clock = 71_000;
    controller.onStatsSample(stuck);
    expect(controller.consumeFlushRequest()).toBe(false);
  });
});

describe("Edge polling backoff policy", () => {
  test("dramatically reduces HTTP call polling on slow networks", () => {
    expect(computeCallPollingIntervals({
      status: "accepted",
      peerConnected: true,
      realtimeOpen: true,
      recoveryPending: false,
      slowNetwork: true
    })).toEqual({ signalMs: 30_000, stateMs: 30_000 });

    expect(computeCallPollingIntervals({
      status: "accepted",
      peerConnected: false,
      realtimeOpen: true,
      recoveryPending: false,
      slowNetwork: true
    })).toEqual({ signalMs: 5_000, stateMs: 8_000 });

    expect(computeCallPollingIntervals({
      status: "ringing",
      peerConnected: false,
      realtimeOpen: true,
      recoveryPending: false,
      slowNetwork: true
    })).toEqual({ signalMs: null, stateMs: 8_000 });
  });
});

describe("Diagnostics log preserves rich call telemetry while still masking secrets", () => {
  afterEach(() => {
    clearDiagnostics();
  });

  test("preserves bitrate transitions, percentages, arrows, and call summary", () => {
    clearDiagnostics();
    logDiagnostic("Звонки", "автобитрейт", "64 -> 8 кбит/с (потери 12%, RTT 920 мс, факт 10)");
    logDiagnostic("Звонки", "телеметрия", "цель 12 кбит/с, отпр 11, приём 9, потери 4%, RTT 640 мс, буфер 180 мс, TURN");
    logDiagnostic("Звонки", "итог звонка", "длит 84 с, битрейт 8/14/64 кбит/с, смен 7, макс потери 18%, ср RTT 710 мс, восст 1");
    logDiagnostic("Звонки", "проверка утечки", "ip 192.168.1.42 token=secret123 https://evil.test");

    const text = diagnosticText();
    expect(text).toContain("64 -> 8 кбит/с (потери 12%, RTT 920 мс, факт 10)");
    expect(text).toContain("цель 12 кбит/с, отпр 11, приём 9, потери 4%, RTT 640 мс, буфер 180 мс, TURN");
    expect(text).toContain("длит 84 с, битрейт 8/14/64 кбит/с, смен 7, макс потери 18%, ср RTT 710 мс, восст 1");
    expect(text).toContain("[данные скрыты]");
    expect(text).not.toContain("192.168.1.42");
    expect(text).not.toContain("secret123");
    expect(text).not.toContain("evil.test");
  });
});

describe("Lazy media loading prevents HTTP preload storms on chat open", () => {
  test("voice-player.js and file-message.js use preload='none' and do not eagerly attach audio.src on render", () => {
    const voiceCode = fs.readFileSync(path.resolve("web/js/voice-player.js"), "utf8");
    const fileCode = fs.readFileSync(path.resolve("web/js/file-message.js"), "utf8");

    expect(voiceCode).toContain('audio.preload = "none"');
    expect(voiceCode).not.toContain('audio.preload = "metadata"');
    expect(voiceCode).toContain("ensureAudioSource");

    expect(fileCode).toContain('audio.preload = "none"');
    expect(fileCode).toContain('video.preload = "none"');
    expect(fileCode).not.toContain('audio.preload = "metadata"');
    expect(fileCode).toContain("ensureAudioSource");
  });
});

describe("calls.js Edge race guards (no ghost mic, no tearing down connected calls)", () => {
  const originalGlobals = new Map();

  function replaceGlobal(name, value) {
    originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }

  function restoreGlobals() {
    for (const [name, descriptor] of originalGlobals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    originalGlobals.clear();
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreGlobals();
    clearDiagnostics();
  });

  test("ignores stale remote resume when audio is actively flowing and logs telemetry summary on hangup", async () => {
    vi.useFakeTimers();

    class EventHub {
      constructor() { this.listeners = new Map(); }
      addEventListener(type, listener) {
        const list = this.listeners.get(type) ?? [];
        list.push(listener);
        this.listeners.set(type, list);
      }
      dispatchEvent(event) {
        for (const listener of this.listeners.get(event.type) ?? []) listener(event);
        return true;
      }
    }

    class FakeElement extends EventHub {
      constructor() {
        super();
        this.hidden = false;
        this.disabled = false;
        this.textContent = "";
        this.srcObject = null;
        this.value = "";
        const classes = new Set();
        this.classList = {
          add(name) { classes.add(name); },
          remove(name) { classes.delete(name); },
          contains(name) { return classes.has(name); }
        };
      }
      click() {
        for (const listener of this.listeners.get("click") ?? []) listener({ type: "click" });
      }
      focus() {}
      replaceChildren() {}
      play() { return Promise.resolve(); }
    }

    class FakeDocument extends EventHub {
      constructor() {
        super();
        this.visibilityState = "visible";
        this.elements = new Map();
      }
      querySelector(selector) {
        if (!this.elements.has(selector)) this.elements.set(selector, new FakeElement());
        return this.elements.get(selector);
      }
    }

    class FakeWebSocket extends EventHub {
      static OPEN = 1;
      static CONNECTING = 0;
      static instances = [];
      constructor() {
        super();
        this.readyState = FakeWebSocket.OPEN;
        FakeWebSocket.instances.push(this);
        queueMicrotask(() => this.emit("open", {}));
      }
      emit(type, event) {
        for (const listener of this.listeners.get(type) ?? []) listener(event);
      }
      send() {}
      close() {
        this.readyState = 3;
        this.emit("close", {});
      }
    }

    class FakePeerConnection extends EventHub {
      static instances = [];
      constructor(configuration) {
        super();
        this.configuration = configuration;
        this.connectionState = "new";
        this.iceConnectionState = "new";
        this.signalingState = "stable";
        this.closed = false;
        this.statsPackets = 200;
        this.statsBytes = 12_000;
        this.receiver = { track: { kind: "audio" }, jitterBufferTarget: null };
        this.senderParams = { encodings: [{}] };
        FakePeerConnection.instances.push(this);
      }
      addTrack(track) {
        return {
          track,
          getParameters: () => structuredClone(this.senderParams),
          setParameters: async (next) => { this.senderParams = structuredClone(next); }
        };
      }
      async createOffer() { return { type: "offer", sdp: "offer-sdp" }; }
      async createAnswer() { return { type: "answer", sdp: "answer-sdp" }; }
      async setLocalDescription(d) { this.localDescription = d; }
      async setRemoteDescription(d) { this.remoteDescription = d; }
      async addIceCandidate() {}
      getConfiguration() { return this.configuration; }
      setConfiguration(c) { this.configuration = c; }
      restartIce() {}
      getReceivers() { return [this.receiver]; }
      async getStats() {
        this.statsPackets += 50;
        this.statsBytes += 4_000;
        return new Map([
          ["in", {
            id: "in",
            type: "inbound-rtp",
            kind: "audio",
            packetsReceived: this.statsPackets,
            packetsLost: 0,
            bytesReceived: this.statsBytes,
            jitter: 0.01,
            timestamp: Date.now()
          }],
          ["out", {
            id: "out",
            type: "outbound-rtp",
            kind: "audio",
            bytesSent: this.statsBytes,
            timestamp: Date.now()
          }],
          ["pair", {
            id: "pair",
            type: "candidate-pair",
            selected: true,
            currentRoundTripTime: 0.12
          }]
        ]);
      }
      close() {
        this.closed = true;
        this.connectionState = "closed";
        this.iceConnectionState = "closed";
      }
      emitConnection(state, ice = state) {
        this.connectionState = state;
        this.iceConnectionState = ice;
        for (const l of this.listeners.get("connectionstatechange") ?? []) l({});
        for (const l of this.listeners.get("iceconnectionstatechange") ?? []) l({});
      }
    }

    const document = new FakeDocument();
    const window = new EventHub();
    const signalBodies = [];
    let signalSequence = 0;
    let serverStatus = "ringing";

    const call = {
      callId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      conversationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      status: "ringing",
      direction: "outgoing",
      peer: { userId: "beta", username: "beta", displayName: "Бета" }
    };

    document.querySelector("#conversation-peer").textContent = "@beta";
    document.querySelector("#message-form").hidden = false;

    const track = {
      kind: "audio",
      enabled: true,
      label: "Test Mic",
      contentHint: "",
      stop: vi.fn(),
      async applyConstraints() {},
      getSettings: () => ({ channelCount: 1, sampleRate: 48000 })
    };
    const stream = { getTracks: () => [track], getAudioTracks: () => [track] };

    const fakeFetch = vi.fn(async (input, options = {}) => {
      const url = typeof input === "string" ? input : input.url;
      let status = 200;
      let payload = {};
      if (url === "/api/v1/chats") {
        payload = { chats: [{ conversationId: call.conversationId, peer: call.peer }] };
      } else if (url === `/api/v1/chats/${call.conversationId}/calls` && options.method === "POST") {
        status = 201;
        payload = { call: { ...call } };
      } else if (url === "/api/v1/calls/ice") {
        payload = { iceServers: [{ urls: ["turn:edge.test:3478"] }] };
      } else if (url.endsWith("/signals") && options.method === "POST") {
        const body = JSON.parse(options.body);
        signalBodies.push(body);
        status = 201;
        payload = { signal: { sequence: ++signalSequence, ...body } };
      } else if (url.includes("/signals?after=")) {
        payload = { signals: [] };
      } else if (url.endsWith("/end") && options.method === "POST") {
        serverStatus = "ended";
        payload = { call: { ...call, status: "ended" } };
      } else if (url.includes(`/calls/${call.callId}`)) {
        payload = { call: { ...call, status: serverStatus } };
      }
      return { ok: status >= 200 && status < 300, status, async json() { return payload; } };
    });

    replaceGlobal("window", window);
    replaceGlobal("document", document);
    replaceGlobal("CustomEvent", class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } });
    replaceGlobal("MutationObserver", class { observe() {} });
    replaceGlobal("navigator", {
      onLine: true,
      mediaDevices: {
        getSupportedConstraints: () => ({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }),
        getUserMedia: async () => stream
      }
    });
    replaceGlobal("localStorage", { getItem: () => null, setItem: () => {} });
    replaceGlobal("location", { protocol: "https:", host: "bulbam.test", href: "https://bulbam.test/" });
    replaceGlobal("history", { replaceState() {} });
    replaceGlobal("MediaStream", class { constructor(tracks = []) { this.tracks = tracks; } });
    replaceGlobal("WebSocket", FakeWebSocket);
    replaceGlobal("RTCPeerConnection", FakePeerConnection);
    replaceGlobal("fetch", fakeFetch);

    vi.resetModules();
    const { setupCalls } = await import("../web/js/calls.js");
    const { elements } = await import("../web/js/ui.js");
    const { diagnosticText: freshDiagnosticText } = await import("../web/js/diagnostics-log.js");

    const flush = async (n = 60) => {
      for (let i = 0; i < n; i += 1) await Promise.resolve();
    };

    setupCalls();
    window.dispatchEvent(new CustomEvent("bulbam:account-changed", { detail: { account: { userId: "alpha" } } }));
    await flush();

    elements.callStartButton.click();
    await flush();

    serverStatus = "accepted";
    FakeWebSocket.instances[0].emit("message", {
      data: JSON.stringify({ type: "call.answered", callId: call.callId, answeredAt: Date.now() })
    });
    await flush(100);

    const pc = FakePeerConnection.instances[0];
    expect(pc).toBeDefined();
    pc.emitConnection("connected", "connected");
    await flush();

    // Advance 2 seconds so audio monitor observes live inbound packets
    await vi.advanceTimersByTimeAsync(2_200);
    await flush();

    const offersBeforeStaleResume = signalBodies.filter((s) => s.kind === "offer").length;

    // Stale remote resume arrives (e.g. delayed over Edge) while audio is actively flowing!
    FakeWebSocket.instances[0].emit("message", {
      data: JSON.stringify({
        type: "call.signal",
        callId: call.callId,
        signal: {
          callId: call.callId,
          senderUserId: "beta",
          sequence: 500,
          kind: "resume",
          payload: { reason: "connection-failed", mode: "ice-restart" }
        }
      })
    });
    await flush();

    // Must NOT tear down or send another offer when connected & audio is actively flowing!
    expect(FakePeerConnection.instances).toHaveLength(1);
    expect(pc.closed).toBe(false);
    expect(signalBodies.filter((s) => s.kind === "offer")).toHaveLength(offersBeforeStaleResume);

    // Advance 6 seconds: now the remote peer genuinely drops on its side (one-sided ICE
    // disconnected) and sends a FRESH resume with createdAt > lastConnectedAt + 5s.
    // The caller MUST honor it immediately instead of rejecting with "аудиопоток активен"!
    await vi.advanceTimersByTimeAsync(6_000);
    await flush();
    FakeWebSocket.instances[0].emit("message", {
      data: JSON.stringify({
        type: "call.signal",
        callId: call.callId,
        signal: {
          callId: call.callId,
          senderUserId: "beta",
          sequence: 501,
          kind: "resume",
          createdAt: Date.now(),
          payload: { reason: "ice-disconnected", mode: "ice-restart" }
        }
      })
    });
    await flush();
    expect(signalBodies.filter((s) => s.kind === "offer")).toHaveLength(offersBeforeStaleResume + 1);

    // Hang up cleanly -> stops mic and writes call telemetry summary to diagnostics log!
    elements.callEndButton.click();
    await flush();
    expect(track.stop).toHaveBeenCalled();

    const diag = freshDiagnosticText();
    expect(diag).toContain("итог звонка");
    expect(diag).toContain("аудиопоток активен");
    vi.clearAllTimers();
  });
});
