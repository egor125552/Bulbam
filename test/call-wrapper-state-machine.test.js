import { afterEach, describe, expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { AUDIO_PROFILES } from "../web/js/audio-profile-core.js";
import {
  clearObservedSlowNetwork,
  clearObservedWebRtcSlowNetwork,
  getNetworkTier,
  isSlowNetwork,
  reportSlowNetworkSignal
} from "../web/js/api.js";
import {
  configureAdaptiveBitrate,
  stepAdaptiveBitrateWithStats
} from "../web/js/call-bitrate-controller.js";
import { createJitterBufferController } from "../web/js/call-jitter-controller.js";

const callsSource = readFileSync(new URL("../web/js/calls.js", import.meta.url), "utf8");
const presenceSource = readFileSync(new URL("../web/js/presence.js", import.meta.url), "utf8");

afterEach(() => {
  clearObservedSlowNetwork();
});

describe("call wrapper state machine & controller stability", () => {
  test("cached STUN candidate-pair RTT does not slash bitrate 4x in a row, and 6 kbps recovers cleanly on 70 ms TURN", async () => {
    const profile = AUDIO_PROFILES.studio;
    let applied = 128_000;
    const sender = {
      getParameters: () => ({ encodings: [{ maxBitrate: applied }] }),
      setParameters: async (params) => { applied = params.encodings[0].maxBitrate; }
    };
    const slashes = [];
    await configureAdaptiveBitrate(sender, profile, {
      enabled: true,
      onBitrateChange: (evt) => {
        if (!evt.initial && evt.nextBitrate < evt.previousBitrate) slashes.push(evt);
      }
    });

    let ts = 1_000_000;
    let bytes = 10_000;
    let pkts = 50;
    let pairResponses = 10;
    let rttMeas = 5;

    const makeStats = ({ pairRtt, remoteRtt, bwe, jitterSec = 0.02, loss = 0, freshStun = false, freshRtcp = false }) => {
      ts += 1000;
      bytes += Math.round((applied / 8) * 0.9);
      pkts += 50;
      if (freshStun) pairResponses += 1;
      if (freshRtcp) rttMeas += 1;
      const map = new Map([
        ["out", { type: "outbound-rtp", kind: "audio", bytesSent: bytes, packetsSent: pkts, timestamp: ts }],
        ["in", { type: "inbound-rtp", kind: "audio", isRemote: false, bytesReceived: bytes, packetsReceived: pkts, packetsLost: 0, jitter: jitterSec, timestamp: ts }],
        ["pair", { type: "candidate-pair", selected: true, nominated: true, state: "succeeded", currentRoundTripTime: pairRtt, responsesReceived: pairResponses, availableOutgoingBitrate: bwe }]
      ]);
      if (remoteRtt !== null) {
        map.set("rem", { type: "remote-inbound-rtp", kind: "audio", roundTripTime: remoteRtt, roundTripTimeMeasurements: rttMeas, fractionLost: loss, packetsLost: 0, jitter: jitterSec });
      }
      return map;
    };

    const onHealth = (h) => {
      if (h?.severity === "healthy") clearObservedWebRtcSlowNetwork();
      else if (h?.severity) reportSlowNetworkSignal(h);
    };

    // Baseline 70 ms
    for (let i = 0; i < 3; i += 1) {
      await stepAdaptiveBitrateWithStats(sender, profile, makeStats({ pairRtt: 0.07, remoteRtt: 0.07, bwe: 300_000, freshStun: true, freshRtcp: true }), { enabled: true, onNetworkHealth: onHealth });
    }
    expect(applied).toBe(128_000);

    // One 2124 ms STUN RTT spike cached for 4 ticks (Safari: bwe=null, pairResponses unchanged on ticks 1..3)
    for (let i = 0; i < 4; i += 1) {
      await stepAdaptiveBitrateWithStats(sender, profile, makeStats({ pairRtt: 2.124, remoteRtt: null, bwe: null, jitterSec: 0.04, freshStun: i === 0 }), { enabled: true, onNetworkHealth: onHealth });
    }
    expect(slashes.length).toBe(1);
    expect(applied).toBeGreaterThanOrEqual(56_000);

    // Real 2G degradation to 6 kbps floor
    for (let i = 0; i < 5; i += 1) {
      await stepAdaptiveBitrateWithStats(sender, profile, makeStats({ pairRtt: 1.5, remoteRtt: 1.5, bwe: 15_000, jitterSec: 0.09, loss: 0.2, freshStun: true, freshRtcp: true }), { enabled: true, slowNetwork: true, ultraSlowNetwork: true, onNetworkHealth: onHealth });
    }
    expect(applied).toBeLessThanOrEqual(8_000);
    expect(getNetworkTier()).toBe("ultra-slow");

    // Link returns to 70 ms TURN (realistic 22-52 ms jitter, 0% loss, GCC BWE initially stuck at 15k until bitrate > 10k)
    for (let i = 0; i < 30; i += 1) {
      const simBwe = applied <= 10_000 ? 15_000 : Math.max(200_000, applied * 4);
      await stepAdaptiveBitrateWithStats(sender, profile, makeStats({ pairRtt: 0.072, remoteRtt: 0.072, bwe: simBwe, jitterSec: i % 4 === 0 ? 0.052 : 0.022, freshStun: i % 2 === 0, freshRtcp: i % 3 === 0 }), {
        enabled: true,
        slowNetwork: isSlowNetwork(),
        ultraSlowNetwork: getNetworkTier() === "ultra-slow",
        onNetworkHealth: onHealth
      });
    }
    expect(applied).toBeGreaterThanOrEqual(64_000);
    expect(getNetworkTier()).toBe("normal");
  });

  test("jitter buffer does not ping-pong 0 ms <-> 180 ms on steady 195 ms TURN playout delay", () => {
    let now = 10_000;
    const ctrl = createJitterBufferController({ now: () => now });
    let transitions = 0;
    let drainHits = 0;
    let prevTarget = null;

    for (let i = 0; i < 30; i += 1) {
      now += 1000;
      const glitch = prevTarget === 0;
      const res = ctrl.onStatsSample({
        lossRate: 0,
        jitterMs: glitch ? 52 : (i % 5 === 0 ? 46 : 22),
        packetDelta: 50,
        actualBufferDelayMs: glitch ? 165 : 195,
        concealedRatio: glitch ? 0.045 : 0,
        autoDelayDrain: true,
        slowNetwork: false,
        ptimeMs: 20
      });
      if (res.changed) transitions += 1;
      if (res.targetMs === 0) drainHits += 1;
      expect(ctrl.consumeFlushRequest()).toBe(false);
      prevTarget = res.targetMs;
    }

    expect(transitions).toBe(0);
    expect(drainHits).toBe(0);
  });

  test("calls.js escalates recoveryAttempt to rebuild, guards addIceCandidate OperationError, honors media-stall resume, and skips flush mid-recovery", () => {
    // Attempt 1 -> Attempt 2 rebuild escalation
    expect(callsSource).toContain("const nextAttempt = recoveryAttempt + 1;");
    expect(callsSource).toContain("const effectiveHard = Boolean(hard) || nextAttempt >= 2;");

    // Callee rebuilds failed PeerConnection on recovery offer
    expect(callsSource).toContain('const peerTransportFailed = pc.iceConnectionState === "failed" || pc.connectionState === "failed";');
    expect(callsSource).toContain('if (recoveryMode === "rebuild" || peerTransportFailed)');

    // Direct addIceCandidate catches OperationError without freezing signaling cursor
    expect(callsSource).toMatch(/try\s*\{\s*await pc\.addIceCandidate\(signal\.payload\);\s*\}\s*catch/);

    // Offerer honors callee media-stall resume even when offerer hears callee
    expect(callsSource).toContain('const isPeerMediaStall = reason === "media-stall" || reason === "inbound-audio-stall";');
    expect(callsSource).toContain("force: isManualClientReconnect || isPeerMediaStall");

    // Post-reconnect zero-inbound guard catches dead one-way audio even when STUN keepalives pass
    expect(callsSource).toContain("const postReconnectSilent = Boolean(");

    // flushRemoteAudioElementBuffer never detaches srcObject during active recovery
    expect(callsSource).toContain('if (networkRecoveryActive || restartInFlight || pc.connectionState !== "connected"');

    // Presence never sends heartbeat on visibilitychange during an active call
    expect(presenceSource).toContain("if (!accountId || isCallActive())return;");
  });
});
