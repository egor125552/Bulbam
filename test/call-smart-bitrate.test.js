import { describe, expect, test } from "vitest";
import { AUDIO_PROFILES } from "../web/js/audio-profile-core.js";
import {
  bitrateBounds,
  classifySmartSenderNetwork,
  configureAdaptiveBitrate,
  getAdaptiveBitrateSnapshot,
  stepAdaptiveBitrateWithStats
} from "../web/js/call-bitrate-controller.js";

function makeFakeSender() {
  let params = { encodings: [{}] };
  return {
    getParameters: () => structuredClone(params),
    setParameters: async (next) => {
      params = structuredClone(next);
    },
    currentApplied: () => params.encodings[0]?.maxBitrate ?? null
  };
}

describe("smart auto-bitrate across all 4 Bulbam audio profiles", () => {
  test("provides Edge/2G survival floors for normal, clean, studio, and music profiles", () => {
    expect(bitrateBounds(AUDIO_PROFILES.normal)).toEqual({ floorBitrate: 10_000, maxBitrate: 64_000 });
    expect(bitrateBounds(AUDIO_PROFILES.clean)).toEqual({ floorBitrate: 12_000, maxBitrate: 80_000 });
    expect(bitrateBounds(AUDIO_PROFILES.studio)).toEqual({ floorBitrate: 16_000, maxBitrate: 128_000 });
    expect(bitrateBounds(AUDIO_PROFILES.music)).toEqual({ floorBitrate: 20_000, maxBitrate: 192_000 });
  });

  test("reacts immediately to Safari/WebKit inbound loss fallback even when remote-inbound-rtp is missing", async () => {
    const sender = makeFakeSender();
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
    const sender = makeFakeSender();
    const profile = AUDIO_PROFILES.studio;
    await configureAdaptiveBitrate(sender, profile, { enabled: true });

    // Edge 2G BWE reports ~32 kbps available outgoing bandwidth
    const capped = await stepAdaptiveBitrateWithStats(sender, profile, new Map([
      ["pair", { type: "candidate-pair", selected: true, currentRoundTripTime: 0.25, availableOutgoingBitrate: 32_000 }],
      ["rem", { type: "remote-inbound-rtp", kind: "audio", fractionLost: 0, roundTripTime: 0.25 }]
    ]), { enabled: true });
    expect(capped).toBeLessThanOrEqual(22_000);
    expect(capped).toBeGreaterThanOrEqual(16_000);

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
    const sender = makeFakeSender();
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
});
