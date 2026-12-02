import { describe, expect, test } from "vitest";
import { AUDIO_PROFILES } from "../web/js/audio-profile-core.js";
import {
  applyRemoteBitrateHint,
  bitrateBounds,
  classifySmartSenderNetwork,
  configureAdaptiveBitrate,
  extractSmartSenderSample,
  getAdaptiveBitrateSnapshot,
  initialBitrateForNetwork,
  stepAdaptiveBitrateWithStats
} from "../web/js/call-bitrate-controller.js";

function makeFakeSender({ rejectUnsupportedEncodingFields = false } = {}) {
  let params = { encodings: [{}] };
  let lastSetParams = null;
  return {
    getParameters: () => structuredClone(params),
    setParameters: async (next) => {
      if (rejectUnsupportedEncodingFields && next?.encodings?.some((enc) => "priority" in enc || "networkPriority" in enc)) {
        throw new TypeError("WebKit unsupported encoding parameter: priority");
      }
      lastSetParams = structuredClone(next);
      params = structuredClone(next);
    },
    currentApplied: () => params.encodings[0]?.maxBitrate ?? null,
    lastSetParams: () => lastSetParams
  };
}

describe("smart auto-bitrate across all 4 Bulbam audio profiles", () => {
  test("provides 8 kbps Edge/2G survival floors for normal, clean, studio, and music profiles", () => {
    expect(bitrateBounds(AUDIO_PROFILES.normal)).toEqual({ floorBitrate: 8_000, maxBitrate: 64_000 });
    expect(bitrateBounds(AUDIO_PROFILES.clean)).toEqual({ floorBitrate: 8_000, maxBitrate: 80_000 });
    expect(bitrateBounds(AUDIO_PROFILES.studio)).toEqual({ floorBitrate: 8_000, maxBitrate: 128_000 });
    expect(bitrateBounds(AUDIO_PROFILES.music)).toEqual({ floorBitrate: 8_000, maxBitrate: 192_000 });
  });

  test("drops all the way down to 8 kbps under severe Edge packet loss and emits telemetry changes", async () => {
    const sender = makeFakeSender({ rejectUnsupportedEncodingFields: true });
    const profile = AUDIO_PROFILES.normal;
    const events = [];
    await configureAdaptiveBitrate(sender, profile, {
      enabled: true,
      onBitrateChange: (event) => events.push(event)
    });
    expect(sender.currentApplied()).toBe(64_000);
    // Safari WebKit compatibility: never write unsupported encoding fields like priority!
    expect(sender.lastSetParams().encodings[0]).toEqual({ maxBitrate: 64_000 });

    // Severe Edge loss (22% loss + 1.3s RTT) over consecutive steps drops cleanly to 8 kbps floor
    let current = 64_000;
    for (let i = 0; i < 4; i += 1) {
      current = await stepAdaptiveBitrateWithStats(sender, profile, new Map([
        ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0.22, roundTripTime: 1.35, jitter: 0.09 }],
        ["out", { type: "outbound-rtp", kind: "audio", bytesSent: 4_000 * (i + 1), timestamp: 1_000 * (i + 1) }],
        ["in", { type: "inbound-rtp", kind: "audio", packetsReceived: 50 * (i + 1), packetsLost: 10 * (i + 1), bytesReceived: 3_500 * (i + 1), timestamp: 1_000 * (i + 1) }]
      ]), { enabled: true });
    }

    expect(current).toBe(8_000);
    expect(sender.currentApplied()).toBe(8_000);
    expect(events.length).toBeGreaterThanOrEqual(2);
    expect(events.at(-1).nextBitrate).toBe(8_000);
    const snap = getAdaptiveBitrateSnapshot(sender);
    expect(snap.currentBitrate).toBe(8_000);
    expect(snap.actualSentKbps).toBeGreaterThan(0);
    expect(snap.actualRecvKbps).toBeGreaterThan(0);
  });

  test("starts conservatively at 12-16 kbps on detected slow networks (Edge/Safari)", () => {
    expect(initialBitrateForNetwork(AUDIO_PROFILES.normal, { effectiveType: "slow-2g" })).toBe(12_000);
    expect(initialBitrateForNetwork(AUDIO_PROFILES.normal, null, { slowNetwork: true })).toBe(16_000);
    expect(initialBitrateForNetwork(AUDIO_PROFILES.studio, null, { slowNetwork: true })).toBe(16_000);
    expect(initialBitrateForNetwork(AUDIO_PROFILES.music, { effectiveType: "2g", rtt: 900 })).toBe(16_000);
  });

  test("reacts immediately to Safari/WebKit inbound loss fallback even when remote-inbound-rtp is missing", async () => {
    const sender = makeFakeSender({ rejectUnsupportedEncodingFields: true });
    const profile = AUDIO_PROFILES.music;
    await configureAdaptiveBitrate(sender, profile, { enabled: true });
    expect(sender.currentApplied()).toBe(192_000);

    // Baseline counters (sample 1)
    await stepAdaptiveBitrateWithStats(sender, profile, new Map([
      ["in", { type: "inbound-rtp", kind: "audio", packetsReceived: 100, packetsLost: 0, jitter: 0.015 }],
      ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.14 }]
    ]), { enabled: true });

    // Sample 2: 12% packet loss (Safari has no remote-inbound-rtp!) -> drops sharply right away!
    const afterLoss = await stepAdaptiveBitrateWithStats(sender, profile, new Map([
      ["in", { type: "inbound-rtp", kind: "audio", packetsReceived: 144, packetsLost: 6, jitter: 0.03 }],
      ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.16 }]
    ]), { enabled: true });

    expect(afterLoss).toBeLessThan(120_000);
    expect(sender.currentApplied()).toBe(afterLoss);
    expect(getAdaptiveBitrateSnapshot(sender)?.mode).toBe("снижение");
  });

  test("does not false-trigger on steady 230ms TURN RTT, but drops immediately on RTT bufferbloat inflation", () => {
    // Steady TURN link at 230ms (baseline 220ms) -> inflation is only +10ms -> GOOD!
    const steadyTurn = classifySmartSenderNetwork(
      { fractionLost: 0, roundTripTime: 0.23, jitter: 0.012 },
      0.22
    );
    expect(steadyTurn.level).toBe("good");

    // Same TURN link suddenly inflates to 520ms (+300ms queue buildup) -> SEVERE!
    const bloatedTurn = classifySmartSenderNetwork(
      { fractionLost: 0, roundTripTime: 0.52, jitter: 0.015 },
      0.22
    );
    expect(bloatedTurn.level).toBe("severe");
  });

  test("caps outgoing bitrate cleanly under low browser BWE (Edge 2G) and recovers smoothly when clear", async () => {
    const sender = makeFakeSender({ rejectUnsupportedEncodingFields: true });
    const profile = AUDIO_PROFILES.studio;
    await configureAdaptiveBitrate(sender, profile, { enabled: true });

    // Edge 2G BWE reports ~32 kbps available outgoing bandwidth
    const capped = await stepAdaptiveBitrateWithStats(sender, profile, new Map([
      ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.25, availableOutgoingBitrate: 32_000 }],
      ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0, roundTripTime: 0.25 }]
    ]), { enabled: true });
    expect(capped).toBeLessThanOrEqual(22_000);
    expect(capped).toBeGreaterThanOrEqual(8_000);

    // Network clears (high BWE, 0% loss) -> after 3 clean samples bitrate climbs back up!
    let current = capped;
    for (let i = 0; i < 3; i += 1) {
      current = await stepAdaptiveBitrateWithStats(sender, profile, new Map([
        ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.08, availableOutgoingBitrate: 500_000 }],
        ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0, roundTripTime: 0.08 }]
      ]), { enabled: true });
    }
    expect(current).toBeGreaterThan(capped);
  });

  test("respects disabled toggle and locks back to profile maximum immediately", async () => {
    const sender = makeFakeSender({ rejectUnsupportedEncodingFields: true });
    const profile = AUDIO_PROFILES.clean;
    await configureAdaptiveBitrate(sender, profile, { enabled: true });

    await stepAdaptiveBitrateWithStats(sender, profile, new Map([
      ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0.15, roundTripTime: 0.4 }]
    ]), { enabled: true });
    expect(sender.currentApplied()).toBeLessThan(80_000);

    // User turns off smart auto-bitrate in Call Settings -> immediately restores 80 kbps fixed!
    const locked = await stepAdaptiveBitrateWithStats(sender, profile, new Map([
      ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0.15, roundTripTime: 0.4 }]
    ]), { enabled: false });
    expect(locked).toBe(80_000);
    expect(sender.currentApplied()).toBe(80_000);
    expect(getAdaptiveBitrateSnapshot(sender)?.enabled).toBe(false);
  });

  test("does not oscillate 8 <-> 12 kbps on steady 500ms EDGE link across fresh and stale STUN ticks", () => {
    // Fresh tick at 510 ms over 500 ms baseline (+10 ms inflation, 0% loss) -> steady, NOT degraded!
    const fresh = classifySmartSenderNetwork(
      { fractionLost: 0, roundTripTime: 0.51, rttStale: false, jitter: 0.012 },
      0.50
    );
    expect(fresh.level).toBe("steady");

    // Stale tick between STUN intervals at 510 ms -> ALSO steady, NOT good (kills 8<->12 sawtooth)!
    const stale = classifySmartSenderNetwork(
      { fractionLost: 0, roundTripTime: 0.51, rttStale: true, jitter: 0.012 },
      0.50
    );
    expect(stale.level).toBe("steady");
  });

  test("never snaps back to stale 145ms pairRtt between 5265ms RTCP congestion reports", () => {
    const first = extractSmartSenderSample(new Map([
      ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0, roundTripTime: 5.265, roundTripTimeMeasurements: 12 }],
      ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.145, responsesReceived: 7 }]
    ]), null);
    expect(first.sample.roundTripTime).toBeCloseTo(5.265, 3);

    // Next 1s poll: neither RTCP nor STUN counter incremented -> must preserve 5.265s stale, NOT 0.145s!
    const second = extractSmartSenderSample(new Map([
      ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0, roundTripTime: 5.265, roundTripTimeMeasurements: 12 }],
      ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.145, responsesReceived: 7 }]
    ]), first.counters);
    expect(second.sample.roundTripTime).toBeCloseTo(5.265, 3);
    expect(second.sample.rttStale).toBe(true);
  });

  test("applyRemoteBitrateHint immediately clamps a 192 kbps music sender to protect a narrow peer downlink", async () => {
    const sender = makeFakeSender({ rejectUnsupportedEncodingFields: true });
    await configureAdaptiveBitrate(sender, AUDIO_PROFILES.music, { enabled: true });
    expect(sender.currentApplied()).toBe(192_000);

    const capped = await applyRemoteBitrateHint(sender, { maxBitrate: 16_000, ttlMs: 20_000 });
    expect(capped).toBe(16_000);
    expect(sender.currentApplied()).toBe(16_000);

    // Subsequent clean Wi-Fi ticks on the sender side must stay capped while hint TTL is active
    for (let i = 0; i < 4; i += 1) {
      const rate = await stepAdaptiveBitrateWithStats(sender, AUDIO_PROFILES.music, new Map([
        ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0, roundTripTime: 0.08, roundTripTimeMeasurements: i + 1 }],
        ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.08, responsesReceived: i + 1 }]
      ]), { enabled: true });
      expect(rate).toBeLessThanOrEqual(16_000);
    }
  });
});
