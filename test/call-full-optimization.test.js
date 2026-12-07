import { describe, expect, test, vi } from "vitest";
import { AUDIO_PROFILES } from "../web/js/audio-profile-core.js";
import {
  configureAdaptiveBitrate,
  getAdaptiveBitrateSnapshot,
  stepAdaptiveBitrateWithStats,
  stopAdaptiveBitrate
} from "../web/js/call-bitrate-controller.js";
import { createJitterBufferController } from "../web/js/call-jitter-controller.js";
import { createOneWayAudioWatchdog } from "../web/js/call-media-watchdog.js";
import { createIceCandidateBatcher } from "../web/js/call-signal-batcher.js";
import { MessagingService } from "../worker/src/modules/messaging/application/messaging-service.ts";

function makeEphemeralSenderFactory() {
  const shared = { params: { encodings: [{}] } };
  return {
    shared,
    // Simulates Safari/WebKit returning a brand-new RTCRtpSender wrapper on every pc.getSenders() call!
    mintWrapper() {
      return {
        getParameters: () => structuredClone(shared.params),
        setParameters: async (next) => {
          shared.params = structuredClone(next);
        }
      };
    }
  };
}

describe("Safari/iPhone real-world call optimizations", () => {
  test("keeps adaptive bitrate state & byte counters across ephemeral Safari RTCRtpSender wrappers when keyed by stateOwner", async () => {
    const pc = { id: "fake-pc-1" };
    const factory = makeEphemeralSenderFactory();
    const events = [];

    await configureAdaptiveBitrate(factory.mintWrapper(), AUDIO_PROFILES.normal, {
      enabled: true,
      slowNetwork: true,
      stateOwner: pc,
      onBitrateChange: (event) => events.push(event)
    });
    expect(factory.shared.params.encodings[0].maxBitrate).toBe(16_000);

    // Tick 1 with brand-new wrapper: drops 16 -> 8 kbps under Edge RTT
    const step1 = await stepAdaptiveBitrateWithStats(
      factory.mintWrapper(),
      AUDIO_PROFILES.normal,
      new Map([
        ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 1.4 }],
        ["out", { type: "outbound-rtp", kind: "audio", bytesSent: 2_000, timestamp: 1_000 }]
      ]),
      { enabled: true, slowNetwork: true, stateOwner: pc }
    );
    expect(step1).toBe(8_000);

    // Tick 2 & Tick 3 with DIFFERENT wrapper instances: must stay at 8 kbps (NO repeated 16 -> 8 spam!)
    // AND actualSentKbps must be computed cleanly from preserved prevCounters!
    const eventsBefore = events.length;
    const step2 = await stepAdaptiveBitrateWithStats(
      factory.mintWrapper(),
      AUDIO_PROFILES.normal,
      new Map([
        ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 1.3 }],
        ["out", { type: "outbound-rtp", kind: "audio", bytesSent: 3_000, timestamp: 2_000 }]
      ]),
      { enabled: true, slowNetwork: true, stateOwner: pc }
    );
    const step3 = await stepAdaptiveBitrateWithStats(
      factory.mintWrapper(),
      AUDIO_PROFILES.normal,
      new Map([
        ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 1.25 }],
        ["out", { type: "outbound-rtp", kind: "audio", bytesSent: 4_000, timestamp: 3_000 }]
      ]),
      { enabled: true, slowNetwork: true, stateOwner: pc }
    );

    expect(step2).toBe(8_000);
    expect(step3).toBe(8_000);
    expect(events.length).toBe(eventsBefore);
    const snapshot = getAdaptiveBitrateSnapshot(factory.mintWrapper(), pc);
    expect(snapshot.currentBitrate).toBe(8_000);
    expect(snapshot.actualSentKbps).toBe(8);
    expect(snapshot.changeCount).toBe(1);

    stopAdaptiveBitrate(null, pc);
  });

  test("ignores frozen stale remote-inbound-rtp RTT (8173 ms) once live candidate-pair RTT recovers to 80 ms", async () => {
    const pc = { id: "fake-pc-stale-rtt" };
    const factory = makeEphemeralSenderFactory();
    await configureAdaptiveBitrate(factory.mintWrapper(), AUDIO_PROFILES.normal, {
      enabled: true,
      slowNetwork: true,
      stateOwner: pc
    });

    // Drop to 8 kbps first
    await stepAdaptiveBitrateWithStats(
      factory.mintWrapper(),
      AUDIO_PROFILES.normal,
      new Map([
        ["rem", { type: "remote-inbound-rtp", kind: "audio", roundTripTime: 8.173, roundTripTimeMeasurements: 5, timestamp: 1_000 }],
        ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 1.5 }],
        ["in", { type: "inbound-rtp", kind: "audio", packetsReceived: 100, packetsLost: 0, timestamp: 1_000 }]
      ]),
      { enabled: true, stateOwner: pc }
    );
    expect(getAdaptiveBitrateSnapshot(null, pc).currentBitrate).toBe(8_000);

    // Network recovers to clean 4G (live candidate-pair RTT = 80ms, BWE = 400kbps),
    // but Safari's remote-inbound-rtp stays frozen at 8.173s with unchanged measurements!
    let bitrate = 8_000;
    for (let i = 0; i < 6; i += 1) {
      bitrate = await stepAdaptiveBitrateWithStats(
        factory.mintWrapper(),
        AUDIO_PROFILES.normal,
        new Map([
          ["rem", { type: "remote-inbound-rtp", kind: "audio", roundTripTime: 8.173, roundTripTimeMeasurements: 5, timestamp: 1_000 }],
          ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.08, availableOutgoingBitrate: 400_000 }],
          ["in", { type: "inbound-rtp", kind: "audio", packetsReceived: 100 + (i + 1) * 50, packetsLost: 0, timestamp: 2_000 + i * 1_000 }]
        ]),
        { enabled: true, stateOwner: pc }
      );
    }

    // Must recover UP from 8 kbps instead of staying crushed forever by the ghost 8173ms RTT!
    expect(bitrate).toBeGreaterThan(8_000);
    stopAdaptiveBitrate(null, pc);
  });

  test("preserves current adapted bitrate when switching mic profiles mid-call on Edge", async () => {
    const pc = { id: "fake-pc-profile-switch" };
    const factory = makeEphemeralSenderFactory();

    await configureAdaptiveBitrate(factory.mintWrapper(), AUDIO_PROFILES.normal, {
      enabled: true,
      slowNetwork: true,
      stateOwner: pc
    });
    // Drop to 8 kbps on Edge
    await stepAdaptiveBitrateWithStats(
      factory.mintWrapper(),
      AUDIO_PROFILES.normal,
      new Map([["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 1.4 }]]),
      { enabled: true, slowNetwork: true, stateOwner: pc }
    );
    expect(factory.shared.params.encodings[0].maxBitrate).toBe(8_000);

    // User switches to clean -> studio -> music mid-call on Edge!
    for (const profile of [AUDIO_PROFILES.clean, AUDIO_PROFILES.studio, AUDIO_PROFILES.music]) {
      const next = await configureAdaptiveBitrate(factory.mintWrapper(), profile, {
        enabled: true,
        preserveCurrent: true,
        slowNetwork: true,
        stateOwner: pc
      });
      expect(next).toBe(8_000);
      expect(factory.shared.params.encodings[0].maxBitrate).toBe(8_000);
    }

    stopAdaptiveBitrate(null, pc);
  });

  test("jitter flush backoff does NOT reset when stuck Safari delay oscillates above threshold (1334ms -> 1050ms)", () => {
    let clock = 10_000;
    const ctrl = createJitterBufferController({ now: () => clock });
    let flushCount = 0;

    // Simulate 120 seconds of Safari delay oscillating between 1334ms and 1050ms (always stuck > 420ms!)
    for (let sec = 0; sec < 120; sec += 1) {
      clock += 1_000;
      const oscillatingDelay = sec % 6 < 3 ? 1334 : 1050;
      ctrl.onStatsSample({
        lossRate: 0,
        jitterMs: 22,
        packetDelta: 50,
        actualBufferDelayMs: oscillatingDelay,
        concealedRatio: 0,
        autoDelayDrain: true
      });
      if (ctrl.consumeFlushRequest()) flushCount += 1;
    }

    // Previously this fired ~18-39 times; with proper backoff (6s -> 6s -> 24s -> 48s -> 60s)
    // it must fire at most 5 times over 2 full minutes!
    expect(flushCount).toBeLessThanOrEqual(5);
    expect(flushCount).toBeGreaterThanOrEqual(2);
  });

  test("one-way audio watchdog recovers after 12s of 0 inbound packets while outbound flows, escalates to rebuild, and caps attempts", () => {
    let clock = 1_000;
    const watchdog = createOneWayAudioWatchdog({ now: () => clock });

    // Healthy bidirectional audio -> never triggers
    for (let i = 0; i < 20; i += 1) {
      clock += 1_000;
      expect(watchdog.onSample({ connected: true, recoveryPending: false, inboundPacketsDelta: 50, outboundPacketsDelta: 50 }).action).toBe("none");
    }

    // Inbound packets drop to 0 while outbound stays active -> triggers ice-restart at >= 12s
    let firstAction = "none";
    for (let i = 0; i < 15; i += 1) {
      clock += 1_000;
      const res = watchdog.onSample({ connected: true, recoveryPending: false, inboundPacketsDelta: 0, outboundPacketsDelta: 50 });
      if (res.action !== "none") {
        firstAction = res.action;
        break;
      }
    }
    expect(firstAction).toBe("ice-restart");

    // Still 0 inbound packets after cooldown -> escalates to full rebuild
    let secondAction = "none";
    for (let i = 0; i < 40; i += 1) {
      clock += 1_000;
      const res = watchdog.onSample({ connected: true, recoveryPending: false, inboundPacketsDelta: 0, outboundPacketsDelta: 50 });
      if (res.action !== "none") {
        secondAction = res.action;
        break;
      }
    }
    expect(secondAction).toBe("rebuild");

    // Further stalls are capped so we never loop forever if remote has no mic
    for (let i = 0; i < 60; i += 1) {
      clock += 1_000;
      expect(watchdog.onSample({ connected: true, recoveryPending: false, inboundPacketsDelta: 0, outboundPacketsDelta: 50 }).action).toBe("none");
    }
  });

  test("ICE candidate batcher bundles host+srflx+relay into 1 POST on slow networks while keeping instant first flush on fast networks", async () => {
    const flushedSlow = [];
    let slowMode = true;
    const timers = [];
    const batcher = createIceCandidateBatcher({
      flush: async (batch) => { flushedSlow.push(batch); },
      windowMs: () => (slowMode ? 420 : 40),
      immediateFirst: () => !slowMode,
      isUrgent: (item) => /\btyp relay\b/.test(item?.payload?.candidate ?? ""),
      setTimer: (fn) => { timers.push(fn); return timers.length; },
      clearTimer: () => {}
    });

    // On Edge: host + srflx wait in batch until relay arrives -> ONE single POST!
    batcher.push({ kind: "ice", payload: { candidate: "candidate:1 1 udp 1 10.0.0.1 1234 typ host" } });
    batcher.push({ kind: "ice", payload: { candidate: "candidate:2 1 udp 1 1.2.3.4 1234 typ srflx" } });
    expect(flushedSlow).toHaveLength(0);
    batcher.push({ kind: "ice", payload: { candidate: "candidate:3 1 udp 1 5.6.7.8 3478 typ relay" } });
    expect(flushedSlow).toHaveLength(1);
    expect(flushedSlow[0]).toHaveLength(3);

    // On fast network: first host flushes immediately for ~500ms connect!
    batcher.clear();
    slowMode = false;
    batcher.push({ kind: "ice", payload: { candidate: "candidate:1 1 udp 1 10.0.0.1 1234 typ host" } });
    expect(flushedSlow).toHaveLength(2);
    expect(flushedSlow[1]).toHaveLength(1);
  });

  test("MessagingService.listMessagesPage paginates cleanly with limit + hasMore + before cursor", async () => {
    const convId = "11111111-1111-4111-8111-111111111111";
    const allMessages = Array.from({ length: 65 }, (_, idx) => ({
      messageId: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      conversationId: convId,
      senderUserId: "u1",
      clientMessageId: `c-${idx + 1}`,
      messageType: "text",
      body: `Message #${idx + 1}`,
      createdAt: 1_700_000_000_000 + idx * 1_000,
      deliveredAt: null,
      readAt: null
    }));

    const repo = {
      findAnyConversationForUser: vi.fn(async () => ({
        conversationId: convId,
        kind: "direct",
        peer: { userId: "u2", username: "u2", displayName: "U2" }
      })),
      listMessages: vi.fn(async (_cid, limit, _viewer, before) => {
        const filtered = before
          ? allMessages.filter((m) => m.createdAt < before.createdAt || (m.createdAt === before.createdAt && m.messageId < before.messageId))
          : allMessages;
        return filtered.slice(-limit);
      }),
      listReactionsForMessages: vi.fn(async () => new Map()),
      listFavoriteIds: vi.fn(async () => new Set()),
      listMessagesByIds: vi.fn(async () => new Map())
    };
    const service = new MessagingService(repo, {}, { publishToUsers: vi.fn() });

    const page1 = await service.listMessagesPage({ userId: "u1", username: "u1", displayName: "U1" }, convId, { limit: 25 });
    expect(page1.messages).toHaveLength(25);
    expect(page1.hasMore).toBe(true);
    expect(page1.messages[0].body).toBe("Message #41");
    expect(page1.messages.at(-1).body).toBe("Message #65");

    const oldest1 = page1.messages[0];
    const page2 = await service.listMessagesPage({ userId: "u1", username: "u1", displayName: "U1" }, convId, {
      limit: 25,
      beforeCreatedAt: oldest1.createdAt,
      beforeMessageId: oldest1.messageId
    });
    expect(page2.messages).toHaveLength(25);
    expect(page2.hasMore).toBe(true);
    expect(page2.messages[0].body).toBe("Message #16");
    expect(page2.messages.at(-1).body).toBe("Message #40");

    const oldest2 = page2.messages[0];
    const page3 = await service.listMessagesPage({ userId: "u1", username: "u1", displayName: "U1" }, convId, {
      limit: 25,
      beforeCreatedAt: oldest2.createdAt,
      beforeMessageId: oldest2.messageId
    });
    expect(page3.messages).toHaveLength(15);
    expect(page3.hasMore).toBe(false);
    expect(page3.messages[0].body).toBe("Message #1");
    expect(page3.messages.at(-1).body).toBe("Message #15");
  });
});
