import { afterEach, describe, expect, test, vi } from "vitest";
import { AUDIO_PROFILES } from "../web/js/audio-profile-core.js";
import {
  clearObservedSlowNetwork,
  getNetworkTier,
  isSlowNetwork,
  isUltraSlowNetwork,
  reportSlowNetworkSignal
} from "../web/js/api.js";
import {
  estimateAudioWireBitrateBps,
  tuneOpusSdp
} from "../web/js/call-sdp-tuning.js";
import {
  bitrateBounds,
  configureAdaptiveBitrate,
  initialBitrateForNetwork,
  stepAdaptiveBitrateWithStats
} from "../web/js/call-bitrate-controller.js";
import { createIceCandidateBatcher } from "../web/js/call-signal-batcher.js";
import { createJitterBufferController } from "../web/js/call-jitter-controller.js";
import { subscribeRealtime } from "../web/js/shared-realtime.js";
import { makeIceServers } from "../worker/src/modules/calls/infrastructure/webrtc-config.ts";
import { clearDiagnostics } from "../web/js/diagnostics-log.js";
import fs from "node:fs";
import path from "node:path";

const SAMPLE_OPUS_SDP = [
  "v=0",
  "o=- 12345 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 0",
  "c=IN IP4 0.0.0.0",
  "a=rtpmap:111 opus/48000/2",
  "a=fmtp:111 minptime=10;usedtx=1",
  "a=ptime:20",
  "a=rtpmap:0 PCMU/8000",
  "a=sendrecv",
  ""
].join("\r\n");

function makeFakeSender() {
  let params = { encodings: [{}] };
  return {
    getParameters: () => structuredClone(params),
    setParameters: async (next) => { params = structuredClone(next); },
    currentApplied: () => params.encodings[0]?.maxBitrate ?? null
  };
}

describe("Ultra-slow network Opus SDP packetization & wire-bandwidth physics", () => {
  test("ptime=40/60 slashes IP/UDP/SRTP/TURN header overhead so total wire rate fits inside 16–20 kbps 2G/GPRS", () => {
    const legacy20 = estimateAudioWireBitrateBps({ opusBitrateBps: 8_000, ptimeMs: 20, turnRelay: true });
    const slow40 = estimateAudioWireBitrateBps({ opusBitrateBps: 8_000, ptimeMs: 40, turnRelay: true });
    const ultra60 = estimateAudioWireBitrateBps({ opusBitrateBps: 6_000, ptimeMs: 60, turnRelay: true });

    // Legacy 20 ms packets waste 21.6 kbps on pure headers -> 29.6 kbps total!
    expect(legacy20.headerBps).toBeGreaterThan(20_000);
    expect(legacy20.totalWireBps).toBeGreaterThan(28_000);

    // 40 ms cuts header overhead by 50% -> ~18.8 kbps total wire rate.
    expect(slow40.headerBps).toBeLessThanOrEqual(11_000);
    expect(slow40.totalWireBps).toBeLessThan(20_000);

    // 60 ms + 6 kbps Opus survival floor -> ~13.2 kbps total wire rate (>55% total reduction!).
    expect(ultra60.headerBps).toBeLessThanOrEqual(7_500);
    expect(ultra60.totalWireBps).toBeLessThan(14_000);
    expect(ultra60.totalWireBps).toBeLessThan(legacy20.totalWireBps * 0.5);
  });

  test("tunes SDP for slow (ptime=40) and ultra-slow (ptime=60, 16 kHz SILK, mono) while preserving FEC and usedtx=0", () => {
    const slowSdp = tuneOpusSdp(SAMPLE_OPUS_SDP, "normal", { slowNetwork: true, initialMaxBitrate: 16_000 });
    const slowLines = slowSdp.split("\r\n");
    const slowFmtp = slowLines.find((l) => l.startsWith("a=fmtp:111 "));
    expect(slowFmtp).toContain("useinbandfec=1");
    expect(slowFmtp).toContain("usedtx=0");
    expect(slowFmtp).not.toContain("usedtx=1");
    expect(slowFmtp).toContain("maxplaybackrate=16000");
    expect(slowFmtp).toContain("sprop-maxcapturerate=16000");
    expect(slowFmtp).toContain("maxaveragebitrate=16000");
    expect(slowLines.filter((l) => l.startsWith("a=ptime:"))).toEqual(["a=ptime:40"]);
    expect(slowLines.filter((l) => l.startsWith("a=maxptime:"))).toEqual(["a=maxptime:60"]);

    // On ultra-slow 2G, even music profile drops to mono wideband 16 kHz + ptime=60 to stay intelligible!
    const ultraMusic = tuneOpusSdp(SAMPLE_OPUS_SDP, "music", { ultraSlowNetwork: true, initialMaxBitrate: 10_000 });
    const ultraLines = ultraMusic.split("\r\n");
    const ultraFmtp = ultraLines.find((l) => l.startsWith("a=fmtp:111 "));
    expect(ultraFmtp).toContain("stereo=0");
    expect(ultraFmtp).toContain("sprop-stereo=0");
    expect(ultraFmtp).toContain("maxplaybackrate=16000");
    expect(ultraFmtp).toContain("maxaveragebitrate=10000");
    expect(ultraFmtp).toContain("useinbandfec=1");
    expect(ultraFmtp).toContain("usedtx=0");
    expect(ultraLines.filter((l) => l.startsWith("a=ptime:"))).toEqual(["a=ptime:60"]);
    expect(ultraLines.filter((l) => l.startsWith("a=maxptime:"))).toEqual(["a=maxptime:60"]);
  });
});

describe("Safari/iOS WebRTC slow-network feedback & 6 kbps survival floor", () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

  afterEach(() => {
    clearObservedSlowNetwork();
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  });

  test("activates slow/ultra-slow tiers from WebRTC stats even when navigator.connection is missing (Safari/iOS)", async () => {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      writable: true,
      value: { onLine: true }
    });
    clearObservedSlowNetwork();
    expect(getNetworkTier()).toBe("normal");
    expect(isSlowNetwork()).toBe(false);

    const sender = makeFakeSender();
    await configureAdaptiveBitrate(sender, AUDIO_PROFILES.normal, { enabled: true });

    const healthReports = [];
    await stepAdaptiveBitrateWithStats(sender, AUDIO_PROFILES.normal, new Map([
      ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0.2, roundTripTime: 1.1 }],
      ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 1.1, availableOutgoingBitrate: 20_000 }]
    ]), {
      enabled: true,
      onNetworkHealth: (health) => {
        healthReports.push(health);
        reportSlowNetworkSignal({ severity: health.severity });
      }
    });

    expect(healthReports).toHaveLength(1);
    expect(healthReports[0].severity).toBe("ultra-slow");
    expect(isSlowNetwork()).toBe(true);
    expect(isUltraSlowNetwork()).toBe(true);
    expect(getNetworkTier()).toBe("ultra-slow");
  });

  test("unlocks 6 kbps survival floor on ultra-slow 2G and shares uplink across group mesh peers", async () => {
    expect(bitrateBounds(AUDIO_PROFILES.normal, { ultraSlowNetwork: true })).toEqual({
      floorBitrate: 6_000,
      maxBitrate: 64_000
    });
    expect(initialBitrateForNetwork(AUDIO_PROFILES.normal, null, { ultraSlowNetwork: true })).toBe(10_000);

    // 4-peer group mesh on slow network caps each peer to 16 kbps (64 / 4) instead of 64 kbps each!
    const groupBounds = bitrateBounds(AUDIO_PROFILES.normal, { slowNetwork: true, peerCount: 4 });
    expect(groupBounds.maxBitrate).toBe(16_000);
    expect(initialBitrateForNetwork(AUDIO_PROFILES.normal, null, { slowNetwork: true, peerCount: 4 })).toBe(8_000);

    // Mid-call drop from 4G into slow-2g elevator reaches 6 kbps floor smoothly
    const sender = makeFakeSender();
    await configureAdaptiveBitrate(sender, AUDIO_PROFILES.normal, { enabled: true });
    expect(sender.currentApplied()).toBe(64_000);

    let current = 64_000;
    for (let i = 0; i < 4; i += 1) {
      current = await stepAdaptiveBitrateWithStats(sender, AUDIO_PROFILES.normal, new Map([
        ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0.24, roundTripTime: 1.4 }],
        ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 1.4, availableOutgoingBitrate: 14_000 }]
      ]), {
        enabled: true,
        slowNetwork: true,
        ultraSlowNetwork: true,
        ptimeMs: 60
      });
    }
    expect(current).toBe(6_000);
    expect(sender.currentApplied()).toBe(6_000);
  });

  test("ignores stale cached RTCP roundTripTime when live STUN candidate-pair RTT already recovered", async () => {
    const sender = makeFakeSender();
    await configureAdaptiveBitrate(sender, AUDIO_PROFILES.normal, { enabled: true });

    // Baseline healthy TURN sample at 84 ms
    await stepAdaptiveBitrateWithStats(sender, AUDIO_PROFILES.normal, new Map([
      ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0, roundTripTime: 0.084, roundTripTimeMeasurements: 9 }],
      ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.084 }]
    ]), { enabled: true });

    // Sample 2: genuine RTT spike (both RTCP and STUN show 423 ms -> +339 ms inflation -> severe -> 64 -> 36)
    const first = await stepAdaptiveBitrateWithStats(sender, AUDIO_PROFILES.normal, new Map([
      ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0, roundTripTime: 0.423, roundTripTimeMeasurements: 10 }],
      ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.423 }]
    ]), { enabled: true });
    expect(first).toBe(36_000);

    // Samples 3..5: RTCP still returns cached 0.423 (measurements stayed at 10!),
    // while live STUN candidate-pair RTT already dropped to 84 ms -> must NOT keep slashing 36 -> 20 -> 12 -> 8!
    let latest = first;
    for (let i = 0; i < 3; i += 1) {
      latest = await stepAdaptiveBitrateWithStats(sender, AUDIO_PROFILES.normal, new Map([
        ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0, roundTripTime: 0.423, roundTripTimeMeasurements: 10 }],
        ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.084 }]
      ]), { enabled: true });
    }
    expect(latest).toBeGreaterThanOrEqual(36_000);
  });

  test("slow-network jitter flush threshold avoids chopping 620 ms playout buffer under 60 ms Opus frames", () => {
    let clock = 10_000;
    const ctrl = createJitterBufferController({ now: () => clock });

    // At ptime=60 ms on slow network, threshold is 720 ms -> 620 ms must drain gently without audio element chop!
    for (let i = 0; i < 3; i += 1) {
      ctrl.onStatsSample({
        packetDelta: 16,
        lossRate: 0,
        jitterMs: 20,
        actualBufferDelayMs: 620,
        concealedRatio: 0,
        autoDelayDrain: true,
        slowNetwork: true,
        ptimeMs: 60
      });
      expect(ctrl.consumeFlushRequest()).toBe(false);
      clock += 1_000;
    }

    // Genuine > 720 ms stuck buffer still triggers controlled flush
    ctrl.onStatsSample({
      packetDelta: 16,
      lossRate: 0,
      jitterMs: 20,
      actualBufferDelayMs: 900,
      concealedRatio: 0,
      autoDelayDrain: true,
      slowNetwork: true,
      ptimeMs: 60
    });
    clock += 1_000;
    ctrl.onStatsSample({
      packetDelta: 16,
      lossRate: 0,
      jitterMs: 20,
      actualBufferDelayMs: 900,
      concealedRatio: 0,
      autoDelayDrain: true,
      slowNetwork: true,
      ptimeMs: 60
    });
    expect(ctrl.consumeFlushRequest()).toBe(true);
  });

  test("messenger receipts chunk large unread batches <= 80 IDs and push heartbeat throttles during slow calls", () => {
    const messengerCode = fs.readFileSync(path.resolve("web/js/messenger.js"), "utf8");
    const pushCode = fs.readFileSync(path.resolve("web/js/push.js"), "utf8");
    expect(messengerCode).toContain("RECEIPT_CHUNK_SIZE = 80");
    expect(messengerCode).toContain("postReceiptChunks");
    expect(messengerCode).toContain("status >= 400 && status < 500");
    expect(pushCode).toContain("shouldThrottleForegroundHeartbeat");
    expect(pushCode).toContain("foregroundInFlight");
  });
});

describe("Slow-network ICE batching, candidate prioritization, WS pong tolerance, and TURN timeout", () => {
  const originalSocket = globalThis.WebSocket;
  const originalLocation = globalThis.location;

  afterEach(() => {
    clearObservedSlowNetwork();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    globalThis.WebSocket = originalSocket;
    if (originalLocation === undefined) delete globalThis.location;
    else globalThis.location = originalLocation;
  });

  test("coalesces slow .local host candidates and orders relay > srflx > host on flush", () => {
    vi.useFakeTimers();
    const batches = [];
    const batcher = createIceCandidateBatcher({
      flush: (items) => batches.push(items),
      windowMs: 220,
      maxBatch: 8,
      immediateFirst: true,
      shouldDelayFirst: (item) => !/\btyp relay\b/.test(item?.payload?.candidate ?? ""),
      isUrgent: (item) => /\btyp relay\b/.test(item?.payload?.candidate ?? ""),
      prioritize: (item) => {
        const c = item?.payload?.candidate ?? "";
        if (/\btyp relay\b/.test(c)) return 3;
        if (/\btyp srflx\b/.test(c)) return 2;
        return 0;
      }
    });

    // .local host candidate does NOT burn a solo HTTP POST on 2G!
    batcher.push({ kind: "ice", payload: { candidate: "candidate:1 1 udp 1 abc.local 5000 typ host" } });
    expect(batches).toHaveLength(0);

    // srflx joins the same batch window
    batcher.push({ kind: "ice", payload: { candidate: "candidate:2 1 udp 2 1.2.3.4 5001 typ srflx" } });
    expect(batches).toHaveLength(0);

    // TURN relay arrives -> flushes all 3 in ONE POST sorted relay -> srflx -> host!
    batcher.push({ kind: "ice", payload: { candidate: "candidate:3 1 udp 3 5.6.7.8 3478 typ relay" } });
    expect(batches).toHaveLength(1);
    expect(batches[0].map((i) => i.payload.candidate)).toEqual([
      "candidate:3 1 udp 3 5.6.7.8 3478 typ relay",
      "candidate:2 1 udp 2 1.2.3.4 5001 typ srflx",
      "candidate:1 1 udp 1 abc.local 5000 typ host"
    ]);
  });

  test("WebSocket heartbeat tolerates 15s congested 2G pong without dropping, but still closes dead socket at 20s", () => {
    vi.useFakeTimers();
    reportSlowNetworkSignal({ severity: "slow", ttlMs: 120_000 });

    class FakeSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      static instances = [];
      constructor() {
        this.readyState = 0;
        this.listeners = new Map();
        this.sent = [];
        FakeSocket.instances.push(this);
      }
      addEventListener(name, cb) {
        const list = this.listeners.get(name) ?? [];
        list.push(cb);
        this.listeners.set(name, list);
      }
      emit(name, event = {}) {
        for (const cb of this.listeners.get(name) ?? []) cb(event);
      }
      open() { this.readyState = 1; this.emit("open"); }
      send(text) { this.sent.push(text); }
      close() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close"); }
    }

    globalThis.WebSocket = FakeSocket;
    globalThis.location = { protocol: "https:", host: "bulbam.test" };
    const unsub = subscribeRealtime("edge-2g-user", {});
    const ws = FakeSocket.instances[0];
    ws.open();

    // Ping sent at 25s
    vi.advanceTimersByTime(25_000);
    expect(ws.sent).toEqual(["ping"]);

    // 15s later (exceeds normal 8s timeout!) -> MUST stay open on slow 2G!
    vi.advanceTimersByTime(15_000);
    expect(ws.readyState).toBe(1);

    // Delayed pong arrives at +15s -> keeps socket alive cleanly
    ws.emit("message", { data: JSON.stringify({ type: "pong" }) });
    vi.advanceTimersByTime(10_000);
    expect(ws.readyState).toBe(1);

    // Next ping gets NO pong -> closes cleanly at 20s slow timeout
    expect(ws.sent).toEqual(["ping", "ping"]);
    vi.advanceTimersByTime(19_900);
    expect(ws.readyState).toBe(1);
    vi.advanceTimersByTime(200);
    expect(ws.readyState).toBe(3);

    unsub();
  });

  test("Cloudflare TURN issuer passes AbortSignal timeout and falls back to STUN on abort", async () => {
    let receivedSignal = null;
    vi.stubGlobal("fetch", async (_url, init) => {
      receivedSignal = init?.signal ?? null;
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    });

    const servers = await makeIceServers({
      WEBRTC_CLOUDFLARE_TURN_KEY_ID: "key-1",
      WEBRTC_CLOUDFLARE_TURN_API_TOKEN: "tok-1"
    }, "user-1");

    expect(receivedSignal).toBeTruthy();
    expect(servers.some((s) => String(s.urls).startsWith("stun:"))).toBe(true);
  });
});

describe("End-to-end simulated slow-2G/GPRS call lifecycle in calls.js", () => {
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
    clearObservedSlowNetwork();
    vi.useRealTimers();
    vi.restoreAllMocks();
    restoreGlobals();
    clearDiagnostics();
  });

  test("applies ptime=60 SDP, poolSize=1, 10 kbps start, deferred-mic poll acceptance, duplicate-answer guard, and silent blackhole recovery", async () => {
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
        this.dataset = {};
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
        this.documentElement = { dataset: {} };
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

    let simulateBlackhole = false;
    let simulateRemoteMicPaused = false;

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
        this.statsBytes = 10_000;
        this.stunResponses = 50;
        this.setRemoteCalls = 0;
        this.receiver = { track: { kind: "audio", readyState: "live" }, jitterBufferTarget: null };
        this.senderParams = { encodings: [{}] };
        this.sender = null;
        FakePeerConnection.instances.push(this);
      }
      addTrack(track) {
        this.sender = {
          track,
          getParameters: () => structuredClone(this.senderParams),
          setParameters: async (next) => { this.senderParams = structuredClone(next); },
          replaceTrack: async (nextTrack) => { this.sender.track = nextTrack; }
        };
        return this.sender;
      }
      getSenders() { return this.sender ? [this.sender] : []; }
      getTransceivers() { return []; }
      addTransceiver() {
        this.sender = {
          track: null,
          getParameters: () => structuredClone(this.senderParams),
          setParameters: async (next) => { this.senderParams = structuredClone(next); },
          replaceTrack: async (nextTrack) => { this.sender.track = nextTrack; }
        };
        return { sender: this.sender, receiver: this.receiver, direction: "sendrecv" };
      }
      async createOffer() { return { type: "offer", sdp: SAMPLE_OPUS_SDP }; }
      async createAnswer() { return { type: "answer", sdp: SAMPLE_OPUS_SDP }; }
      async setLocalDescription(d) {
        this.localDescription = d;
        this.signalingState = d.type === "offer" ? "have-local-offer" : "stable";
      }
      async setRemoteDescription(d) {
        this.setRemoteCalls += 1;
        this.remoteDescription = d;
        this.signalingState = "stable";
      }
      async addIceCandidate() {}
      getConfiguration() { return this.configuration; }
      setConfiguration(c) { this.configuration = c; }
      restartIce() {}
      getReceivers() { return [this.receiver]; }
      async getStats() {
        if (!simulateBlackhole && !simulateRemoteMicPaused) {
          this.statsPackets += 16;
          this.statsBytes += 1_500;
          this.stunResponses += 1;
        } else if (simulateRemoteMicPaused && !simulateBlackhole) {
          // Remote iOS mic paused in background: 0 audio packets, BUT STUN keepalive responses still arrive!
          this.stunResponses += 1;
        }
        return new Map([
          ["in", {
            id: "in",
            type: "inbound-rtp",
            kind: "audio",
            packetsReceived: this.statsPackets,
            packetsLost: 0,
            bytesReceived: this.statsBytes,
            jitter: 0.04,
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
            currentRoundTripTime: 0.95,
            responsesReceived: this.stunResponses,
            bytesReceived: this.statsBytes,
            availableOutgoingBitrate: 18_000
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
    let releaseMic;
    const delayedMicPromise = new Promise((resolve) => { releaseMic = resolve; });

    const call = {
      callId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      conversationId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      status: "ringing",
      direction: "outgoing",
      peer: { userId: "beta", username: "beta", displayName: "Бета" }
    };

    document.querySelector("#conversation-peer").textContent = "@beta";
    document.querySelector("#message-form").hidden = false;

    const track = {
      kind: "audio",
      enabled: true,
      readyState: "live",
      label: "2G Mic",
      contentHint: "",
      stop: vi.fn(),
      addEventListener() {},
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
        payload = { iceServers: [{ urls: ["turn:edge2g.test:3478"] }] };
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
      connection: { effectiveType: "slow-2g", rtt: 1100, downlink: 0.08, saveData: true },
      mediaDevices: {
        getSupportedConstraints: () => ({ echoCancellation: true, noiseSuppression: true, autoGainControl: true }),
        getUserMedia: () => delayedMicPromise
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

    const flush = async (n = 80) => {
      for (let i = 0; i < n; i += 1) await Promise.resolve();
    };

    setupCalls();
    window.dispatchEvent(new CustomEvent("bulbam:account-changed", { detail: { account: { userId: "alpha" } } }));
    await flush();

    // Start outgoing call while mic is STILL initializing (simulating slow iOS gUM!)
    elements.callStartButton.click();
    await flush();

    // Server marks call accepted; HTTP poll discovers acceptance BEFORE WS and BEFORE mic finishes!
    serverStatus = "accepted";
    await vi.advanceTimersByTimeAsync(8_100);
    await flush(100);

    // Deferred-mic HTTP poll fix: must NOT strand on manual "Восстановить звук"!
    expect(elements.callResumeButton.hidden).toBe(true);

    const pc = FakePeerConnection.instances[0];
    expect(pc).toBeDefined();
    // Ultra-slow network reduces ICE candidate pool from 4 -> 1 to avoid 2G radio contention!
    expect(pc.configuration.iceCandidatePoolSize).toBe(1);

    // Outgoing SDP offer must contain ultra-slow ptime=60 + 16 kHz SILK + 10 kbps cap + FEC + usedtx=0!
    const offerSignal = signalBodies.find((s) => s.kind === "offer");
    expect(offerSignal).toBeTruthy();
    expect(offerSignal.payload.sdp).toContain("a=ptime:60");
    expect(offerSignal.payload.sdp).toContain("a=maxptime:60");
    expect(offerSignal.payload.sdp).toContain("maxplaybackrate=16000");
    expect(offerSignal.payload.sdp).toContain("maxaveragebitrate=10000");
    expect(offerSignal.payload.sdp).toContain("useinbandfec=1");
    expect(offerSignal.payload.sdp).toContain("usedtx=0");

    // Release delayed microphone -> attaches seamlessly and tunes sender to 10 kbps (NOT 64 kbps)!
    releaseMic(stream);
    await flush(100);
    expect(pc.senderParams.encodings[0].maxBitrate).toBe(10_000);

    // Deliver the same SDP answer twice (WS + poll race) -> setRemoteDescription called ONLY ONCE!
    const negId = offerSignal.payload.negotiationId;
    FakeWebSocket.instances[0].emit("message", {
      data: JSON.stringify({
        type: "call.signal",
        callId: call.callId,
        signal: {
          callId: call.callId,
          senderUserId: "beta",
          sequence: 50,
          kind: "answer",
          payload: { type: "answer", sdp: SAMPLE_OPUS_SDP, negotiationId: negId }
        }
      })
    });
    await flush();
    expect(pc.setRemoteCalls).toBe(1);

    FakeWebSocket.instances[0].emit("message", {
      data: JSON.stringify({
        type: "call.signal",
        callId: call.callId,
        signal: {
          callId: call.callId,
          senderUserId: "beta",
          sequence: 51,
          kind: "answer",
          payload: { type: "answer", sdp: SAMPLE_OPUS_SDP, negotiationId: negId }
        }
      })
    });
    await flush();
    expect(pc.setRemoteCalls).toBe(1);

    // Empty Chrome end-of-candidates string must NOT be posted as an ICE signal!
    const icePostsBeforeEmpty = signalBodies.filter((s) => s.kind === "ice").length;
    pc.dispatchEvent({ type: "icecandidate", candidate: { candidate: "", sdpMid: "0", sdpMLineIndex: 0 } });
    await flush();
    expect(signalBodies.filter((s) => s.kind === "ice")).toHaveLength(icePostsBeforeEmpty);

    // Connect peer and let live audio flow for 2 seconds
    pc.emitConnection("connected", "connected");
    await vi.advanceTimersByTimeAsync(2_200);
    await flush();

    // Remote iOS Safari backgrounds mic (0 audio packets, BUT STUN responses still arrive!)
    // Must NOT falsely trigger an ICE restart!
    const offersBeforeBgMic = signalBodies.filter((s) => s.kind === "offer").length;
    simulateRemoteMicPaused = true;
    await vi.advanceTimersByTimeAsync(15_000);
    await flush(80);
    expect(signalBodies.filter((s) => s.kind === "offer")).toHaveLength(offersBeforeBgMic);
    simulateRemoteMicPaused = false;

    // Now simulate a REAL silent cellular NAT/UDP blackhole (0 inbound packets AND 0 STUN responses)!
    const offersBeforeBlackhole = signalBodies.filter((s) => s.kind === "offer").length;
    simulateBlackhole = true;
    await vi.advanceTimersByTimeAsync(13_500);
    await flush(120);

    // Must automatically detect the silent media blackhole and trigger a soft ICE restart!
    const offersAfterBlackhole = signalBodies.filter((s) => s.kind === "offer");
    expect(offersAfterBlackhole.length).toBeGreaterThan(offersBeforeBlackhole);
    expect(offersAfterBlackhole.at(-1).payload.recoveryMode).toBe("ice-restart");

    elements.callEndButton.click();
    await flush();
    vi.clearAllTimers();
  });
});
