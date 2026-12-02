// Smart adaptive outgoing Opus bitrate controller for WebRTC voice calls.
//
// Works across ALL 4 Bulbam audio profiles (normal, clean, studio, music):
// - Drops immediately on real packet loss, Safari/WebKit inbound-loss fallback,
//   RTT queue inflation over adaptive baseline RTT, or low BWE
//   (candidate-pair.availableOutgoingBitrate).
// - Drops all the way down to 8 kbps (8_000 bps) survival floor on Edge/2G so
//   speech stays alive even on severely congested cellular links, and starts
//   conservatively (12–16 kbps) on detected slow networks to avoid uplink
//   bufferbloat at second 0.
// - Measures real outgoing & incoming kbps from WebRTC RTP byte counters and
//   emits structured change notifications for diagnostic logging.
// - Never writes non-standard/unsupported encoding fields (like priority) that
//   cause Safari/WebKit setParameters() to silently reject maxBitrate updates.

import { getCallSettings } from "./call-settings.js";

const DEFAULT_FLOOR_BITRATE = 8_000;
const ULTRA_SLOW_FLOOR_BITRATE = 6_000;
const PROFILE_FLOOR_BITRATE = Object.freeze({
  normal: 8_000,
  clean: 8_000,
  studio: 8_000,
  music: 8_000
});
const STEP_BITRATE = 2_000;
const SEVERE_LOSS = 0.08;
const EXTREME_LOSS = 0.16;
const DEGRADED_LOSS = 0.025;
const GOOD_LOSS = 0.01;
const SEVERE_RTT = 0.45;
const DEGRADED_RTT = 0.25;
const GOOD_RTT = 0.18;

// Delay-based congestion control (relative to baseline RTT, so steady TURN links
// at 200-300 ms RTT aren't misclassified as congested, while zero-loss bufferbloat
// on 66 kbps / EDGE shapers is caught early BEFORE queues explode and drop STUN).
const SEVERE_RTT_INFLATION = 0.22;
const DEGRADED_RTT_INFLATION = 0.09;
const GOOD_RTT_INFLATION = 0.06;
const BUFFERBLOAT_DRAIN_RTT = 1.0;
const BUFFERBLOAT_DRAIN_INFLATION = 0.45;
const EXTREME_ABSOLUTE_RTT = 0.72;
const CRITICAL_ABSOLUTE_RTT = 1.2;
const HIGH_ABSOLUTE_RTT = 0.62;
const HOLD_ABSOLUTE_RTT = 0.44;
const SEVERE_JITTER_SEC = 0.13;
const DEGRADED_JITTER_SEC = 0.075;
const GOOD_JITTER_SEC = 0.055;

// Reserve a small headroom margin below browser BWE for RTP/UDP/DTLS/TURN overhead.
const BWE_OVERHEAD_BPS = 6_000;
const BWE_UTILIZATION = 0.78;

const senderStates = new WeakMap();

export function bitrateBounds(profile, { ultraSlowNetwork = false, peerCount = 1, slowNetwork = false } = {}) {
  const safePeerCount = Math.max(1, Math.min(8, Math.floor(Number(peerCount) || 1)));
  const rawMax = Math.max(DEFAULT_FLOOR_BITRATE, roundBitrate(profile?.maxBitrate ?? 64_000));
  const profileFloor = profile?.id && PROFILE_FLOOR_BITRATE[profile.id];
  const baseFloor = ultraSlowNetwork && profile?.id
    ? ULTRA_SLOW_FLOOR_BITRATE
    : (profileFloor
      ? roundBitrate(profileFloor)
      : Math.max(16_000, roundBitrate(rawMax * 0.25)));
  const floorBitrate = Math.min(rawMax, baseFloor);
  let maxBitrate = rawMax;
  if (safePeerCount > 1) {
    // Group mesh calls send one Opus stream per peer; divide uplink budget cleanly
    // so 3-4 participants never saturate a narrow mobile link.
    const divisor = (slowNetwork || ultraSlowNetwork) ? safePeerCount : Math.sqrt(safePeerCount);
    maxBitrate = Math.max(floorBitrate, roundBitrate(rawMax / divisor, floorBitrate));
  }
  return { floorBitrate, maxBitrate };
}

export function initialBitrateForNetwork(profile, connection = null, {
  slowNetwork = false,
  ultraSlowNetwork = false,
  remoteSlowPeer = false,
  remoteMaxBitrate = null,
  peerCount = 1
} = {}) {
  const safePeerCount = Math.max(1, Math.min(8, Math.floor(Number(peerCount) || 1)));
  const bounds = bitrateBounds(profile, { ultraSlowNetwork, peerCount: safePeerCount, slowNetwork });
  const conn = connection ?? (typeof navigator !== "undefined" ? navigator.connection : null);
  const effectiveType = String(conn?.effectiveType || "").toLowerCase();
  const rtt = finiteNumber(conn?.rtt);
  const downlink = finiteNumber(conn?.downlink);
  const saveData = Boolean(conn?.saveData);

  const remoteHintBps = finiteNumber(remoteMaxBitrate);
  const applyRemoteLimit = (bps) => {
    if (!remoteSlowPeer) return bps;
    const remoteStart = remoteHintBps !== null && remoteHintBps >= ULTRA_SLOW_FLOOR_BITRATE
      ? Math.min(20_000, remoteHintBps)
      : 16_000;
    const scaled = safePeerCount > 1
      ? Math.max(bounds.floorBitrate, remoteStart / Math.min(2, safePeerCount))
      : remoteStart;
    return clampBitrate(Math.min(bps, roundBitrate(scaled, bounds.floorBitrate)), bounds);
  };

  if (ultraSlowNetwork) {
    const target = safePeerCount > 1
      ? Math.max(bounds.floorBitrate, roundBitrate(12_000 / Math.min(2, safePeerCount), bounds.floorBitrate))
      : (profile?.id ? 10_000 : bounds.maxBitrate * 0.3);
    return applyRemoteLimit(clampBitrate(roundBitrate(target, bounds.floorBitrate), bounds));
  }
  if (effectiveType === "slow-2g" || (downlink !== null && downlink > 0 && downlink <= 0.1)) {
    const base = profile?.id ? 12_000 : bounds.maxBitrate * 0.35;
    const scaled = safePeerCount > 1 ? Math.max(bounds.floorBitrate, base / Math.min(2, safePeerCount)) : base;
    return applyRemoteLimit(clampBitrate(roundBitrate(scaled, bounds.floorBitrate), bounds));
  }
  if (effectiveType === "2g" || (rtt !== null && rtt >= 400) || (downlink !== null && downlink > 0 && downlink <= 0.35) || saveData) {
    if (profile?.id) {
      const base = Math.min(16_000, bounds.maxBitrate * 0.5);
      const scaled = safePeerCount > 1 ? Math.max(bounds.floorBitrate, base / Math.min(2, safePeerCount)) : base;
      return applyRemoteLimit(clampBitrate(roundBitrate(scaled, bounds.floorBitrate), bounds));
    }
    return applyRemoteLimit(clampBitrate(roundBitrate(bounds.maxBitrate * 0.5, bounds.floorBitrate), bounds));
  }
  if (slowNetwork) {
    const base = Math.min(16_000, bounds.maxBitrate * 0.5);
    const scaled = safePeerCount > 1 ? Math.max(bounds.floorBitrate, base / Math.min(2, safePeerCount)) : base;
    return applyRemoteLimit(clampBitrate(roundBitrate(scaled, bounds.floorBitrate), bounds));
  }
  return applyRemoteLimit(bounds.maxBitrate);
}

function remotePeerBitrateCap(bounds, { remoteSlowPeer = false, remoteMaxBitrate = null } = {}) {
  if (!remoteSlowPeer) return bounds.maxBitrate;
  const hint = finiteNumber(remoteMaxBitrate);
  const rawCap = hint !== null && hint >= ULTRA_SLOW_FLOOR_BITRATE
    ? Math.max(12_000, Math.min(24_000, Math.round(hint * 1.25)))
    : 20_000;
  return clampBitrate(roundBitrate(rawCap, bounds.floorBitrate), bounds);
}

export function classifySenderNetwork(sample) {
  const loss = finiteNumber(sample?.fractionLost);
  const rtt = finiteNumber(sample?.roundTripTime);
  if (loss === null && rtt === null) return "unknown";
  if ((loss !== null && loss >= SEVERE_LOSS) || (rtt !== null && rtt >= SEVERE_RTT)) return "severe";
  if ((loss !== null && loss >= DEGRADED_LOSS) || (rtt !== null && rtt >= DEGRADED_RTT)) return "degraded";
  if ((loss === null || loss <= GOOD_LOSS) && (rtt === null || rtt <= GOOD_RTT)) return "good";
  return "steady";
}

export function classifySmartSenderNetwork(sample, baselineRtt = null) {
  const remoteLoss = finiteNumber(sample?.fractionLost);
  const deltaLoss = finiteNumber(sample?.deltaLossRate);
  const inboundLoss = finiteNumber(sample?.inboundLossRate);
  // Prefer direct remote receiver feedback, fall back to computed delta loss,
  // and incorporate severe local inbound loss (>= 8%) even when remote RTCP RR
  // is delayed or stuck at 0% on a saturated symmetric link (e.g. 66 kbps / EDGE).
  const outboundLoss = remoteLoss !== null
    ? Math.max(remoteLoss, deltaLoss ?? 0)
    : deltaLoss;
  const effectiveLoss = outboundLoss !== null
    ? (inboundLoss !== null && inboundLoss >= SEVERE_LOSS ? Math.max(outboundLoss, inboundLoss) : outboundLoss)
    : inboundLoss;

  const rawRtt = finiteNumber(sample?.roundTripTime);
  // Ignore stale cached STUN/RTCP RTT samples that did not receive a fresh measurement
  // since the previous 1s tick, so one 2s spike cannot slash bitrate 4x in a row.
  const rtt = sample?.rttStale ? null : rawRtt;
  const jitter = finiteNumber(sample?.jitter);
  const baseRtt = finiteNumber(baselineRtt);
  const rttInflation = (rtt !== null && baseRtt !== null) ? Math.max(0, rtt - baseRtt) : null;

  if (effectiveLoss === null && rtt === null && jitter === null && !finiteNumber(sample?.availableOutgoingBitrate)) {
    return { level: "unknown", reason: "нет метрик", effectiveLoss: null, rttInflation: null, extreme: false };
  }

  const extreme = Boolean(
    (effectiveLoss !== null && effectiveLoss >= EXTREME_LOSS) ||
    (rtt !== null && rtt >= CRITICAL_ABSOLUTE_RTT)
  );
  // Zero-loss deep-buffer shapers (e.g. symmetric 66 kbps or cellular base stations)
  // queue packets instead of dropping them: RTT shoots past 1000 ms while loss stays 0%.
  // Flagging bufferbloatDrain lets the bitrate controller drop straight to a safe drain
  // rate (<= 16-20 kbps) in 1 tick so queues empty before STUN consent fails.
  const severeBufferbloat = Boolean(rtt !== null && rtt >= 2.8);
  const bufferbloatDrain = Boolean(
    severeBufferbloat ||
    (rtt !== null && rtt >= BUFFERBLOAT_DRAIN_RTT) ||
    (rttInflation !== null && rttInflation >= BUFFERBLOAT_DRAIN_INFLATION)
  );

  if (
    (effectiveLoss !== null && effectiveLoss >= SEVERE_LOSS) ||
    (rttInflation !== null && rttInflation >= SEVERE_RTT_INFLATION) ||
    (rtt !== null && rtt >= EXTREME_ABSOLUTE_RTT) ||
    (jitter !== null && jitter >= SEVERE_JITTER_SEC)
  ) {
    const reason = effectiveLoss !== null && effectiveLoss >= SEVERE_LOSS
      ? `потери ${Math.round(effectiveLoss * 100)}%`
      : rttInflation !== null && rttInflation >= SEVERE_RTT_INFLATION
        ? `рост задержки +${Math.round(rttInflation * 1000)} мс`
        : jitter !== null && jitter >= SEVERE_JITTER_SEC
          ? `джиттер ${Math.round(jitter * 1000)} мс`
          : `высокий RTT ${Math.round(rtt * 1000)} мс`;
    return { level: "severe", reason, effectiveLoss, rttInflation, extreme, bufferbloatDrain, severeBufferbloat };
  }

  if (
    (effectiveLoss !== null && effectiveLoss >= DEGRADED_LOSS) ||
    (rttInflation !== null && rttInflation >= DEGRADED_RTT_INFLATION) ||
    (rtt !== null && rtt >= HIGH_ABSOLUTE_RTT) ||
    (jitter !== null && jitter >= DEGRADED_JITTER_SEC)
  ) {
    const reason = effectiveLoss !== null && effectiveLoss >= DEGRADED_LOSS
      ? `потери ${Math.round(effectiveLoss * 100)}%`
      : rttInflation !== null && rttInflation >= DEGRADED_RTT_INFLATION
        ? `рост задержки +${Math.round(rttInflation * 1000)} мс`
        : jitter !== null && jitter >= DEGRADED_JITTER_SEC
          ? `джиттер ${Math.round(jitter * 1000)} мс`
          : `высокий RTT ${Math.round(rtt * 1000)} мс`;
    return { level: "degraded", reason, effectiveLoss, rttInflation, extreme: false };
  }

  const lossGood = effectiveLoss === null || effectiveLoss <= GOOD_LOSS;
  // Never treat a steady high-RTT cellular/EDGE link (>= 440 ms) as "good" on stale
  // STUN ticks — otherwise fresh ticks hold/cut while stale ticks bump bitrate back up
  // in an endless 8 <-> 12 kbps sawtooth!
  const rttGood = rtt !== null
    ? (rtt < HOLD_ABSOLUTE_RTT && (rttInflation !== null ? rttInflation <= GOOD_RTT_INFLATION : rtt <= GOOD_RTT))
    : (rawRtt === null || (rawRtt < HOLD_ABSOLUTE_RTT && (baseRtt !== null ? (rawRtt - baseRtt) <= GOOD_RTT_INFLATION : rawRtt <= GOOD_RTT)));
  const jitterGood = jitter === null || jitter <= GOOD_JITTER_SEC;

  if (lossGood && rttGood && jitterGood) {
    return { level: "good", reason: "канал стабилен", effectiveLoss, rttInflation, extreme: false };
  }
  return { level: "steady", reason: "удержание", effectiveLoss, rttInflation, extreme: false };
}

export function nextAdaptiveBitrate(state, level) {
  const next = { ...state };
  if (level === "severe") {
    next.badSamples = 0;
    next.goodSamples = 0;
    next.currentBitrate = clampBitrate(roundBitrate(next.currentBitrate * 0.6), next);
    return next;
  }

  if (level === "degraded") {
    next.goodSamples = 0;
    next.badSamples += 1;
    if (next.badSamples >= 2) {
      next.badSamples = 0;
      next.currentBitrate = clampBitrate(roundBitrate(next.currentBitrate * 0.8), next);
    }
    return next;
  }

  next.badSamples = 0;
  if (level === "good") {
    next.goodSamples += 1;
    if (next.goodSamples >= 5) {
      next.goodSamples = 0;
      const step = Math.max(4_000, roundStep(next.maxBitrate * 0.06));
      next.currentBitrate = clampBitrate(next.currentBitrate + step, next);
    }
    return next;
  }

  next.goodSamples = 0;
  return next;
}

export function nextSmartAdaptiveBitrate(state, classification, availableOutgoingBitrate = null, {
  ptimeMs = 20,
  peerCount = 1,
  slowNetwork = false,
  ultraSlowNetwork = false
} = {}) {
  const next = { ...state };
  const level = classification?.level ?? "unknown";
  const safePeerCount = Math.max(1, Math.min(8, Math.floor(Number(peerCount) || 1)));
  const bweRaw = finiteNumber(availableOutgoingBitrate);
  const bwe = bweRaw !== null && bweRaw > 0 ? bweRaw / safePeerCount : null;
  const overheadBps = ptimeMs >= 60 ? 3_000 : (ptimeMs >= 40 ? 4_000 : BWE_OVERHEAD_BPS);
  const utilization = ptimeMs >= 60 ? 0.82 : (ptimeMs >= 40 ? 0.80 : BWE_UTILIZATION);
  const bweCap = bwe !== null && bwe > 0
    ? clampBitrate(roundBitrate(Math.max(next.floorBitrate, bwe * utilization - overheadBps), next.floorBitrate), next)
    : null;

  if (level === "severe") {
    next.badSamples = 0;
    next.goodSamples = 0;
    next.postRecovery = false;
    next.severeStreak = (next.severeStreak || 0) + 1;
    next.hadCongestion = true;
    if (next.lastProbeUpAt && (Date.now() - next.lastProbeUpAt) <= 12_000) {
      next.probeBackoffStreak = Math.min(4, (next.probeBackoffStreak || 0) + 1);
      next.lastProbeUpAt = 0;
    }
    // Drop fast (0.45x on extreme Edge loss/RTT, 0.55x on severe for named profiles,
    // 0.6x for generic unnamed profiles). On extreme zero-loss bufferbloat (RTT >= 2.5s
    // or sustained >= 2 severe ticks with RTT >= 1s / +450ms), immediately drain to
    // 16-20 kbps so a 192 kbps music stream never overflows a 66 kbps pipe until ICE dies,
    // while a single stray Wi-Fi RTT spike only steps down gently once!
    const factor = classification?.extreme
      ? 0.45
      : (next.hasNamedProfile ? 0.55 : 0.6);
    let reduced = clampBitrate(roundBitrate(next.currentBitrate * factor, next.floorBitrate), next);
    // When blasting a high music/studio rate (>= 96 kbps) and RTT queue inflation is severe,
    // immediately cut down into the safe speech range instead of pouring 100+ KB into a narrow pipe.
    if (
      next.hasNamedProfile &&
      next.currentBitrate >= 96_000 &&
      classification?.rttInflation !== null &&
      classification?.rttInflation >= SEVERE_RTT_INFLATION
    ) {
      reduced = clampBitrate(Math.min(reduced, 40_000), next);
    }
    const shouldEmergencyDrain = Boolean(
      next.hasNamedProfile &&
      reduced > 20_000 &&
      (
        classification?.severeBufferbloat ||
        (classification?.bufferbloatDrain && (next.severeStreak >= 2 || classification?.extreme))
      )
    );
    if (shouldEmergencyDrain) {
      const drainTarget = classification?.extreme ? 16_000 : 20_000;
      reduced = clampBitrate(Math.min(reduced, drainTarget), next);
    }
    next.currentBitrate = bweCap !== null ? Math.min(reduced, bweCap) : reduced;
    next.mode = "снижение";
    return next;
  }

  next.severeStreak = 0;

  if (level === "degraded") {
    next.goodSamples = 0;
    next.postRecovery = false;
    next.hadCongestion = true;
    if (next.lastProbeUpAt && (Date.now() - next.lastProbeUpAt) <= 12_000) {
      next.probeBackoffStreak = Math.min(4, (next.probeBackoffStreak || 0) + 1);
      next.lastProbeUpAt = 0;
    }
    next.badSamples += 1;
    // High music/studio bitrates (>= 64 kbps) must shed load rapidly when queue inflation
    // or loss starts, instead of spending 10 seconds stepping down from 192 kbps.
    const highRateFastShed = next.hasNamedProfile && next.currentBitrate >= 64_000;
    const factor = highRateFastShed ? 0.62 : (next.badSamples >= 2 ? 0.72 : 0.8);
    const reduced = clampBitrate(roundBitrate(next.currentBitrate * factor, next.floorBitrate), next);
    next.currentBitrate = bweCap !== null ? Math.min(reduced, bweCap) : reduced;
    next.mode = "снижение";
    return next;
  }

  next.badSamples = 0;

  // Even when loss looks quiet, if browser BWE reports a narrow pipe (e.g. Edge 2G),
  // cap outgoing bitrate proactively before queues explode!
  if (bweCap !== null && bweCap < next.currentBitrate) {
    next.goodSamples = 0;
    next.currentBitrate = bweCap;
    next.mode = "ограничение канала";
    return next;
  }

  if (level === "good") {
    next.goodSamples += 1;
    // Clear probe ceiling backoff quickly when returning to a genuinely fast link (Wi-Fi/4G).
    if (bwe !== null && bwe >= 140_000 && next.probeBackoffStreak) {
      next.probeBackoffStreak = 0;
    }
    const postCongestionLowHold = Boolean(next.hadCongestion && next.hasNamedProfile && next.currentBitrate <= 16_000);
    const backoffHold = (next.probeBackoffStreak || 0) > 0 && next.currentBitrate <= 24_000
      ? Math.min(30, 6 * Math.pow(2, next.probeBackoffStreak - 1))
      : 0;
    const requiredSamples = next.postRecovery
      ? 2
      : Math.max(postCongestionLowHold ? 5 : 3, backoffHold);
    if (next.goodSamples >= requiredSamples) {
      next.goodSamples = 0;
      const slowRamp = Boolean(slowNetwork || ultraSlowNetwork || state.remoteSlowPeer);
      // On music (192 kbps) / studio (128 kbps) after hitting congestion on a narrow link
      // (e.g. 66 kbps), climb in controlled +6/+8 kbps steps below 48 kbps instead of
      // slamming +20 kbps into a 66 kbps ceiling and triggering another bufferbloat spike.
      const cautiousPostCongestion = Boolean(next.hadCongestion && next.hasNamedProfile && next.currentBitrate < 48_000);
      const step = slowRamp
        ? (ultraSlowNetwork && next.currentBitrate < 16_000 ? 2_000 : 4_000)
        : (cautiousPostCongestion
          ? 6_000
          : (next.postRecovery && !next.hasNamedProfile
            ? Math.max(7_000, Math.round((next.maxBitrate * 0.11) / 1_000) * 1_000)
            : Math.max(4_000, roundStep(next.maxBitrate * 0.1))));
      const candidate = clampBitrate(next.currentBitrate + step, next);
      // Escape the audio-only GCC BWE death spiral: when throttled to 6-24 kbps, WebRTC
      // stops probing higher bandwidth so availableOutgoingBitrate stays stuck near the
      // sending rate. On a genuinely clean link (level === "good"), allow a controlled
      // upward probe step above a cramped BWE so GCC observes headroom and ramps back up.
      const probeIncrement = slowRamp ? 4_000 : 6_000;
      const probeCap = (bweCap !== null && next.currentBitrate <= 24_000 && bwe !== null && bwe <= next.currentBitrate * 3)
        ? clampBitrate(Math.max(bweCap, next.currentBitrate + probeIncrement), next)
        : bweCap;
      const beforeProbe = next.currentBitrate;
      next.currentBitrate = probeCap !== null ? Math.min(candidate, probeCap) : candidate;
      if (next.currentBitrate > beforeProbe && next.hadCongestion && beforeProbe <= 24_000) {
        next.lastProbeUpAt = Date.now();
      }
      if (next.currentBitrate >= next.maxBitrate) {
        next.postRecovery = false;
        next.probeBackoffStreak = 0;
      }
      next.mode = next.currentBitrate >= next.maxBitrate ? "максимум" : "восстановление";
    } else if (next.currentBitrate >= next.maxBitrate) {
      next.currentBitrate = clampBitrate(next.currentBitrate, next);
      next.mode = "максимум";
    }
    return next;
  }

  next.goodSamples = 0;
  next.currentBitrate = clampBitrate(next.currentBitrate, next);
  next.mode = next.currentBitrate >= next.maxBitrate ? "максимум" : "удержание";
  return next;
}

export async function configureAdaptiveBitrate(sender, profile, options = {}) {
  if (!sender || typeof sender.getParameters !== "function" || typeof sender.setParameters !== "function") {
    return null;
  }
  const key = options.stateKey ?? sender;
  const enabled = typeof options.enabled === "boolean"
    ? options.enabled
    : getCallSettings().smartAutoBitrate;
  const ultraSlowNetwork = Boolean(options.ultraSlowNetwork);
  const slowNetwork = Boolean(options.slowNetwork || ultraSlowNetwork);
  const remoteSlowPeer = Boolean(options.remoteSlowPeer);
  const remoteMaxBitrate = finiteNumber(options.remoteMaxBitrate);
  const peerCount = Math.max(1, Math.min(8, Math.floor(Number(options.peerCount) || 1)));
  const baseBounds = bitrateBounds(profile, {
    ultraSlowNetwork: ultraSlowNetwork || (remoteSlowPeer && remoteMaxBitrate !== null && remoteMaxBitrate <= 12_000),
    peerCount,
    slowNetwork: slowNetwork || remoteSlowPeer
  });
  const effectiveMaxBitrate = enabled && remoteSlowPeer
    ? remotePeerBitrateCap(baseBounds, { remoteSlowPeer, remoteMaxBitrate })
    : baseBounds.maxBitrate;
  const bounds = { floorBitrate: baseBounds.floorBitrate, maxBitrate: effectiveMaxBitrate };
  const existing = senderStates.get(key) ?? (key !== sender ? senderStates.get(sender) : null);
  const initialCeiling = finiteNumber(options.initialCeilingBps);
  const networkInitial = initialBitrateForNetwork(profile, options.connection ?? null, {
    slowNetwork,
    ultraSlowNetwork,
    remoteSlowPeer,
    remoteMaxBitrate,
    peerCount
  });
  const cappedNetworkInitial = (initialCeiling !== null && initialCeiling >= bounds.floorBitrate)
    ? clampBitrate(Math.min(networkInitial, roundBitrate(initialCeiling, bounds.floorBitrate)), bounds)
    : networkInitial;
  const initialBitrate = enabled
    ? (options.preserveCurrent && existing
      ? (options.respectRemoteCap && remoteSlowPeer
        ? clampBitrate(Math.min(existing.currentBitrate, cappedNetworkInitial), bounds)
        : clampBitrate(existing.currentBitrate, bounds))
      : cappedNetworkInitial)
    : baseBounds.maxBitrate;

  const state = {
    ...bounds,
    profileId: profile?.id ?? "normal",
    hasNamedProfile: Boolean(profile?.id),
    enabled,
    remoteSlowPeer,
    remoteMaxBitrate,
    remoteFastUnlockStreak: 0,
    hadCongestion: Boolean(existing?.hadCongestion || (initialCeiling !== null && initialCeiling < baseBounds.maxBitrate)),
    currentBitrate: initialBitrate,
    appliedBitrate: existing?.appliedBitrate ?? null,
    badSamples: existing?.badSamples ?? 0,
    goodSamples: existing?.goodSamples ?? 0,
    postRecovery: existing?.postRecovery ?? false,
    baselineRtt: existing?.baselineRtt ?? null,
    mode: enabled
      ? (initialBitrate < baseBounds.maxBitrate ? "экономия" : "максимум")
      : "фиксированный",
    lastReason: enabled && initialBitrate < baseBounds.maxBitrate ? "медленная сеть" : "",
    prevCounters: existing?.prevCounters ?? null,
    actualSentKbps: existing?.actualSentKbps ?? null,
    actualRecvKbps: existing?.actualRecvKbps ?? null,
    lastSample: existing?.lastSample ?? null,
    changeCount: existing?.changeCount ?? 0,
    minBitrateSeen: Math.min(existing?.minBitrateSeen ?? initialBitrate, initialBitrate),
    maxBitrateSeen: Math.max(existing?.maxBitrateSeen ?? initialBitrate, initialBitrate),
    sumBitrateSamples: existing?.sumBitrateSamples ?? 0,
    sampleCount: existing?.sampleCount ?? 0,
    lastApplyError: null,
    onBitrateChange: typeof options.onBitrateChange === "function"
      ? options.onBitrateChange
      : (existing?.onBitrateChange ?? null),
    applying: false
  };
  senderStates.set(key, state);
  if (key !== sender) senderStates.set(sender, state);
  const applyResult = await applyBitrate(sender, state);
  if (typeof state.onBitrateChange === "function") {
    try {
      state.onBitrateChange({
        initial: true,
        previousBitrate: existing?.currentBitrate ?? null,
        nextBitrate: state.currentBitrate,
        floorBitrate: state.floorBitrate,
        maxBitrate: state.maxBitrate,
        profileId: state.profileId,
        mode: state.mode,
        reason: state.lastReason || ((options.slowNetwork || remoteSlowPeer) ? "медленная сеть" : "старт"),
        effectiveLoss: null,
        rttMs: null,
        jitterMs: null,
        bweKbps: null,
        actualSentKbps: state.actualSentKbps,
        applied: applyResult.ok,
        errorName: applyResult.errorName
      });
    } catch {}
  }
  return state.currentBitrate;
}

export async function stepAdaptiveBitrate(sender, profile, options = {}) {
  if (!sender || typeof sender.getStats !== "function") return null;
  try {
    const reports = await sender.getStats();
    return stepAdaptiveBitrateWithStats(sender, profile, reports, options);
  } catch {
    return null;
  }
}

export async function stepAdaptiveBitrateWithStats(sender, profile, reports, options = {}) {
  if (!sender || !reports || typeof reports.values !== "function") return null;
  const key = options.stateKey ?? sender;
  const enabled = typeof options.enabled === "boolean"
    ? options.enabled
    : getCallSettings().smartAutoBitrate;
  const ultraSlowNetwork = Boolean(options.ultraSlowNetwork);
  const slowNetwork = Boolean(options.slowNetwork || ultraSlowNetwork);
  const peerCount = Math.max(1, Math.min(8, Math.floor(Number(options.peerCount) || 1)));

  let state = senderStates.get(key) ?? (key !== sender ? senderStates.get(sender) : null);
  const incomingRemoteSlow = typeof options.remoteSlowPeer === "boolean"
    ? options.remoteSlowPeer
    : Boolean(state?.remoteSlowPeer);
  const incomingRemoteMax = finiteNumber(options.remoteMaxBitrate) ?? state?.remoteMaxBitrate ?? null;
  const activeRemoteSlow = Boolean(state ? (state.remoteSlowPeer && incomingRemoteSlow) : incomingRemoteSlow);
  const ptimeMs = Number.isFinite(Number(options.ptimeMs))
    ? Number(options.ptimeMs)
    : ((ultraSlowNetwork || (activeRemoteSlow && incomingRemoteMax !== null && incomingRemoteMax <= 12_000)) ? 60 : ((slowNetwork || activeRemoteSlow) ? 40 : 20));

  const baseBounds = bitrateBounds(profile, {
    ultraSlowNetwork: ultraSlowNetwork || (activeRemoteSlow && incomingRemoteMax !== null && incomingRemoteMax <= 12_000),
    peerCount,
    slowNetwork: slowNetwork || activeRemoteSlow
  });
  const remoteHintActive = Boolean(
    state &&
    Number.isFinite(state.remoteHintCap) &&
    state.remoteHintCap > 0 &&
    Date.now() < (state.remoteHintUntil || 0)
  );
  const effectiveMaxBitrate = enabled
    ? Math.min(
      activeRemoteSlow
        ? remotePeerBitrateCap(baseBounds, { remoteSlowPeer: true, remoteMaxBitrate: incomingRemoteMax })
        : baseBounds.maxBitrate,
      remoteHintActive ? Math.max(baseBounds.floorBitrate, state.remoteHintCap) : baseBounds.maxBitrate
    )
    : baseBounds.maxBitrate;
  const bounds = { floorBitrate: baseBounds.floorBitrate, maxBitrate: effectiveMaxBitrate };
  const profileId = profile?.id ?? "normal";
  const hasNamedProfile = Boolean(profile?.id);

  if (
    !state ||
    state.profileId !== profileId ||
    state.hasNamedProfile !== hasNamedProfile
  ) {
    const startBitrate = enabled
      ? initialBitrateForNetwork(profile, options.connection ?? null, {
        slowNetwork,
        ultraSlowNetwork,
        remoteSlowPeer: activeRemoteSlow,
        remoteMaxBitrate: incomingRemoteMax,
        peerCount
      })
      : baseBounds.maxBitrate;
    state = {
      ...bounds,
      profileId,
      hasNamedProfile,
      enabled,
      remoteSlowPeer: activeRemoteSlow,
      remoteMaxBitrate: incomingRemoteMax,
      remoteFastUnlockStreak: 0,
      currentBitrate: startBitrate,
      appliedBitrate: state?.appliedBitrate ?? null,
      badSamples: 0,
      goodSamples: 0,
      postRecovery: false,
      baselineRtt: state?.baselineRtt ?? null,
      mode: enabled ? (startBitrate < baseBounds.maxBitrate ? "экономия" : "максимум") : "фиксированный",
      lastReason: "",
      prevCounters: state?.prevCounters ?? null,
      actualSentKbps: state?.actualSentKbps ?? null,
      actualRecvKbps: state?.actualRecvKbps ?? null,
      lastSample: state?.lastSample ?? null,
      changeCount: state?.changeCount ?? 0,
      minBitrateSeen: Math.min(state?.minBitrateSeen ?? startBitrate, startBitrate),
      maxBitrateSeen: Math.max(state?.maxBitrateSeen ?? startBitrate, startBitrate),
      sumBitrateSamples: state?.sumBitrateSamples ?? 0,
      sampleCount: state?.sampleCount ?? 0,
      lastApplyError: null,
      onBitrateChange: typeof options.onBitrateChange === "function"
        ? options.onBitrateChange
        : (state?.onBitrateChange ?? null),
      applying: false
    };
    senderStates.set(key, state);
    if (key !== sender) senderStates.set(sender, state);
  } else {
    // Allow floorBitrate (e.g. unlocking 6 kbps on ultra-slow), remote EDGE cap,
    // and group maxBitrate to adapt seamlessly mid-call without wiping baselineRtt or counters.
    state.floorBitrate = bounds.floorBitrate;
    state.maxBitrate = bounds.maxBitrate;
    if (incomingRemoteMax !== null) state.remoteMaxBitrate = incomingRemoteMax;
    if (typeof options.onBitrateChange === "function") {
      state.onBitrateChange = options.onBitrateChange;
    }
    if (key !== sender) senderStates.set(sender, state);
  }

  state.enabled = enabled;
  if (!enabled) {
    state.mode = "фиксированный";
    state.lastReason = "выключен в настройках";
    if (state.currentBitrate !== state.maxBitrate || state.appliedBitrate !== state.maxBitrate) {
      const prev = state.currentBitrate;
      state.currentBitrate = state.maxBitrate;
      const applyResult = await applyBitrate(sender, state);
      if (prev !== state.currentBitrate && typeof state.onBitrateChange === "function") {
        try {
          state.onBitrateChange({
            initial: false,
            previousBitrate: prev,
            nextBitrate: state.currentBitrate,
            floorBitrate: state.floorBitrate,
            maxBitrate: state.maxBitrate,
            profileId: state.profileId,
            mode: state.mode,
            reason: state.lastReason,
            effectiveLoss: null,
            rttMs: null,
            jitterMs: null,
            bweKbps: null,
            actualSentKbps: state.actualSentKbps,
            applied: applyResult.ok,
            errorName: applyResult.errorName
          });
        } catch {}
      }
    }
    return state.currentBitrate;
  }

  if (state.applying) return state.currentBitrate;

  const { sample, counters } = extractSmartSenderSample(reports, state.prevCounters);
  state.prevCounters = counters;
  state.lastSample = sample;
  if (sample.actualSentKbps !== null) state.actualSentKbps = sample.actualSentKbps;
  if (sample.actualRecvKbps !== null) state.actualRecvKbps = sample.actualRecvKbps;

  // Update adaptive baseline RTT (fast down on lower RTT, very slow drift up so
  // route changes settle without hiding sudden bufferbloat spikes).
  const rtt = finiteNumber(sample.roundTripTime);
  if (rtt !== null && rtt > 0) {
    if (state.baselineRtt === null || rtt < state.baselineRtt) {
      state.baselineRtt = rtt;
    } else {
      state.baselineRtt = state.baselineRtt * 0.96 + rtt * 0.04;
    }
  }

  const classification = classifySmartSenderNetwork(sample, state.baselineRtt);
  const rttMs = rtt !== null ? Math.round(rtt * 1000) : null;
  const bweKbps = sample.availableOutgoingBitrate !== null ? Math.round(sample.availableOutgoingBitrate / 1000) : null;
  // If the remote peer initially signaled EDGE/slow SDP but the live link is actually
  // responsive (e.g. 66 kbps zero-loss with RTT 70-180 ms, or remote moved onto Wi-Fi),
  // unlock the tight 12-20 kbps SDP cap after 4 clean low-RTT samples so gentle +4/+6 kbps
  // probing can settle at the true sweet spot (20-26 kbps on 66k, or 128/192 kbps on Wi-Fi).
  if (state.remoteSlowPeer) {
    const cleanResponsiveLink = Boolean(
      !sample.rttStale &&
      classification.level !== "severe" &&
      classification.level !== "degraded" &&
      rttMs !== null && rttMs <= 240 &&
      (classification.effectiveLoss === null || classification.effectiveLoss <= GOOD_LOSS)
    );
    if (cleanResponsiveLink) {
      state.remoteFastUnlockStreak = (state.remoteFastUnlockStreak || 0) + 1;
      if (state.remoteFastUnlockStreak >= 4) {
        state.remoteSlowPeer = false;
        state.remoteFastUnlockStreak = 0;
        state.hadCongestion = true;
        state.maxBitrate = baseBounds.maxBitrate;
      }
    } else if (classification.level === "severe" || classification.level === "degraded") {
      state.remoteFastUnlockStreak = 0;
    }
  }
  if (typeof options.onNetworkHealth === "function") {
    const isUltraSlowSample = Boolean(
      !sample.rttStale && (
        classification.extreme ||
        (bweKbps !== null && bweKbps > 0 && bweKbps <= 24 && state.currentBitrate > 12_000) ||
        (rttMs !== null && rttMs >= 900)
      )
    );
    const isSlowSample = Boolean(
      isUltraSlowSample ||
      classification.level === "severe" ||
      (bweKbps !== null && bweKbps > 0 && bweKbps <= 40 && state.currentBitrate > 16_000) ||
      (!sample.rttStale && rttMs !== null && rttMs >= 450)
    );
    const isHealthySample = Boolean(
      classification.level === "good" &&
      (rttMs === null || rttMs <= 260) &&
      (classification.effectiveLoss === null || classification.effectiveLoss <= GOOD_LOSS)
    );

    if (isSlowSample) {
      state.healthyHealthStreak = 0;
      state.slowHealthStreak = (state.slowHealthStreak || 0) + 1;
      // Require 2 consecutive bad samples (or extreme loss) so one stray Wi-Fi spike
      // never latches the entire app into slow/ultra-slow mode for 2 minutes.
      if (state.slowHealthStreak >= 2 || (classification.effectiveLoss !== null && classification.effectiveLoss >= EXTREME_LOSS)) {
        try {
          options.onNetworkHealth({
            severity: isUltraSlowSample ? "ultra-slow" : "slow",
            level: classification.level,
            extreme: classification.extreme,
            effectiveLoss: classification.effectiveLoss,
            rttMs,
            bweKbps
          });
        } catch {}
      }
    } else if (isHealthySample) {
      state.slowHealthStreak = 0;
      state.healthyHealthStreak = (state.healthyHealthStreak || 0) + 1;
      if (state.healthyHealthStreak >= 4) {
        try {
          options.onNetworkHealth({
            severity: "healthy",
            level: classification.level,
            extreme: false,
            effectiveLoss: classification.effectiveLoss,
            rttMs,
            bweKbps
          });
        } catch {}
      }
    } else {
      state.slowHealthStreak = 0;
      state.healthyHealthStreak = 0;
    }
  }
  const next = nextSmartAdaptiveBitrate(state, classification, sample.availableOutgoingBitrate, {
    ptimeMs,
    peerCount,
    slowNetwork,
    ultraSlowNetwork
  });
  state.badSamples = next.badSamples;
  state.goodSamples = next.goodSamples;
  state.severeStreak = next.severeStreak || 0;
  state.postRecovery = next.postRecovery;
  state.hadCongestion = Boolean(next.hadCongestion);
  state.lastProbeUpAt = next.lastProbeUpAt || 0;
  state.probeBackoffStreak = next.probeBackoffStreak || 0;
  state.mode = next.mode;
  state.lastReason = classification.reason;

  const previousBitrate = state.currentBitrate;
  if (next.currentBitrate !== state.currentBitrate) {
    state.currentBitrate = next.currentBitrate;
    state.changeCount += 1;
    state.minBitrateSeen = Math.min(state.minBitrateSeen, state.currentBitrate);
    state.maxBitrateSeen = Math.max(state.maxBitrateSeen, state.currentBitrate);
    const applyResult = await applyBitrate(sender, state);
    if (typeof state.onBitrateChange === "function") {
      try {
        state.onBitrateChange({
          initial: false,
          previousBitrate,
          nextBitrate: state.currentBitrate,
          floorBitrate: state.floorBitrate,
          maxBitrate: state.maxBitrate,
          profileId: state.profileId,
          mode: state.mode,
          reason: state.lastReason,
          effectiveLoss: classification.effectiveLoss,
          rttMs: rtt !== null ? Math.round(rtt * 1000) : null,
          jitterMs: sample.jitter !== null ? Math.round(sample.jitter * 1000) : null,
          bweKbps: sample.availableOutgoingBitrate !== null ? Math.round(sample.availableOutgoingBitrate / 1000) : null,
          actualSentKbps: state.actualSentKbps,
          applied: applyResult.ok,
          errorName: applyResult.errorName
        });
      } catch {}
    }
  }

  state.sumBitrateSamples += state.currentBitrate;
  state.sampleCount += 1;
  return state.currentBitrate;
}

export async function applyRemoteBitrateHint(sender, {
  maxBitrate = 16_000,
  ttlMs = 20_000,
  reason = "ограничение от собеседника"
} = {}, stateKey = null) {
  const key = stateKey ?? sender;
  const state = key ? (senderStates.get(key) ?? (key !== sender && sender ? senderStates.get(sender) : null)) : null;
  if (!state || !state.enabled || !sender) return null;
  const capped = clampBitrate(roundBitrate(maxBitrate, state.floorBitrate), {
    floorBitrate: state.floorBitrate,
    maxBitrate: Math.max(state.floorBitrate, state.maxBitrate)
  });
  state.remoteHintCap = capped;
  state.remoteHintUntil = Date.now() + Math.max(5_000, Math.min(60_000, Number(ttlMs) || 20_000));
  state.hadCongestion = true;
  state.goodSamples = 0;
  state.badSamples = 0;
  if (capped < state.currentBitrate) {
    const previousBitrate = state.currentBitrate;
    state.currentBitrate = capped;
    state.mode = "ограничение канала";
    state.lastReason = reason;
    state.changeCount += 1;
    state.minBitrateSeen = Math.min(state.minBitrateSeen, state.currentBitrate);
    const applyResult = await applyBitrate(sender, state);
    if (typeof state.onBitrateChange === "function") {
      try {
        state.onBitrateChange({
          initial: false,
          previousBitrate,
          nextBitrate: state.currentBitrate,
          floorBitrate: state.floorBitrate,
          maxBitrate: state.maxBitrate,
          profileId: state.profileId,
          mode: state.mode,
          reason,
          effectiveLoss: null,
          rttMs: null,
          jitterMs: null,
          bweKbps: null,
          actualSentKbps: state.actualSentKbps,
          applied: applyResult.ok,
          errorName: applyResult.errorName
        });
      } catch {}
    }
  }
  return state.currentBitrate;
}

export function markBitrateNetworkRecovered(sender, stateKey = null) {
  const key = stateKey ?? sender;
  const state = senderStates.get(key) ?? (key !== sender ? senderStates.get(sender) : null);
  if (!state) return;
  // After an ICE restart / network switch, start conservatively if currently
  // near maximum and reset baselineRtt for the new route.
  state.badSamples = 0;
  state.goodSamples = 0;
  state.postRecovery = true;
  state.baselineRtt = null;
  state.prevCounters = null;
  if (!state.enabled) return;
  const cautious = clampBitrate(roundBitrate(Math.min(state.currentBitrate, state.maxBitrate * 0.75)), state);
  if (cautious !== state.currentBitrate) {
    state.currentBitrate = cautious;
    state.mode = "восстановление";
    void applyBitrate(sender, state);
  }
}

export function getAdaptiveBitrateSnapshot(sender, stateKey = null) {
  const key = stateKey ?? sender;
  const state = key ? (senderStates.get(key) ?? (key !== sender && sender ? senderStates.get(sender) : null)) : null;
  if (!state) return null;
  return {
    enabled: state.enabled,
    currentBitrate: state.currentBitrate,
    appliedBitrate: state.appliedBitrate,
    floorBitrate: state.floorBitrate,
    maxBitrate: state.maxBitrate,
    profileId: state.profileId,
    mode: state.mode,
    reason: state.lastReason,
    actualSentKbps: state.actualSentKbps,
    actualRecvKbps: state.actualRecvKbps,
    bweKbps: state.lastSample?.availableOutgoingBitrate != null
      ? Math.round(state.lastSample.availableOutgoingBitrate / 1000)
      : null,
    changeCount: state.changeCount,
    minBitrateSeen: state.minBitrateSeen,
    maxBitrateSeen: state.maxBitrateSeen,
    avgBitrate: state.sampleCount > 0 ? Math.round(state.sumBitrateSamples / state.sampleCount) : state.currentBitrate,
    lastApplyError: state.lastApplyError
  };
}

export function stopAdaptiveBitrate(sender, stateKey = null) {
  if (sender) senderStates.delete(sender);
  if (stateKey) senderStates.delete(stateKey);
}

// Preserved pure helper for backward-compatible unit tests.
export function extractSenderNetworkSample(reports) {
  let fractionLost = null;
  let roundTripTime = null;
  let pairRtt = null;

  for (const report of reports.values()) {
    const kind = report.kind ?? report.mediaType;
    if (report.type === "remote-inbound-rtp" && (!kind || kind === "audio")) {
      const loss = finiteNumber(report.fractionLost);
      if (loss !== null) fractionLost = Math.max(0, Math.min(1, loss));
      const rtt = finiteNumber(report.roundTripTime);
      if (rtt !== null && rtt >= 0) roundTripTime = rtt;
    } else if (report.type === "candidate-pair" && (report.selected || (report.nominated && report.state === "succeeded"))) {
      const rtt = finiteNumber(report.currentRoundTripTime);
      if (rtt !== null && rtt >= 0) pairRtt = rtt;
    }
  }

  return {
    fractionLost,
    roundTripTime: roundTripTime ?? pairRtt
  };
}

export function extractSmartSenderSample(reports, prevCounters = null) {
  let fractionLost = null;
  let roundTripTime = null;
  let remoteRttMeasurements = null;
  let pairRtt = null;
  let pairResponsesReceived = null;
  let availableOutgoingBitrate = null;
  let remoteJitter = null;
  let inboundJitter = null;
  let remotePacketsLost = null;
  let outboundPacketsSent = null;
  let outboundBytesSent = null;
  let outboundTimestamp = null;
  let inboundPacketsReceived = null;
  let inboundPacketsLost = null;
  let inboundBytesReceived = null;
  let inboundTimestamp = null;

  for (const report of reports.values()) {
    const kind = report.kind ?? report.mediaType;
    if (report.type === "remote-inbound-rtp" && (!kind || kind === "audio")) {
      const loss = finiteNumber(report.fractionLost);
      if (loss !== null) fractionLost = Math.max(0, Math.min(1, loss));
      const rtt = finiteNumber(report.roundTripTime);
      if (rtt !== null && rtt >= 0) roundTripTime = rtt;
      const measurements = finiteNumber(report.roundTripTimeMeasurements);
      if (measurements !== null && measurements >= 0) remoteRttMeasurements = measurements;
      const j = finiteNumber(report.jitter);
      if (j !== null && j >= 0) remoteJitter = j;
      const lost = finiteNumber(report.packetsLost);
      if (lost !== null && lost >= 0) remotePacketsLost = lost;
    } else if (report.type === "outbound-rtp" && kind === "audio" && !report.isRemote) {
      const sent = finiteNumber(report.packetsSent);
      if (sent !== null && sent >= 0) outboundPacketsSent = sent;
      const bytes = finiteNumber(report.bytesSent);
      if (bytes !== null && bytes >= 0) outboundBytesSent = bytes;
      const ts = finiteNumber(report.timestamp);
      if (ts !== null && ts > 0) outboundTimestamp = ts;
    } else if (report.type === "inbound-rtp" && kind === "audio" && !report.isRemote) {
      const rx = finiteNumber(report.packetsReceived);
      if (rx !== null && rx >= 0) inboundPacketsReceived = rx;
      const lost = finiteNumber(report.packetsLost);
      if (lost !== null && lost >= 0) inboundPacketsLost = lost;
      const j = finiteNumber(report.jitter);
      if (j !== null && j >= 0) inboundJitter = j;
      const bytes = finiteNumber(report.bytesReceived);
      if (bytes !== null && bytes >= 0) inboundBytesReceived = bytes;
      const ts = finiteNumber(report.timestamp);
      if (ts !== null && ts > 0) inboundTimestamp = ts;
    } else if (report.type === "candidate-pair" && (report.selected || (report.nominated && report.state === "succeeded"))) {
      const rtt = finiteNumber(report.currentRoundTripTime);
      if (rtt !== null && rtt >= 0) pairRtt = rtt;
      const bwe = finiteNumber(report.availableOutgoingBitrate);
      if (bwe !== null && bwe > 0) availableOutgoingBitrate = bwe;
      const resp = finiteNumber(report.responsesReceived);
      if (resp !== null && resp >= 0) pairResponsesReceived = resp;
    }
  }

  let deltaLossRate = null;
  if (
    prevCounters &&
    remotePacketsLost !== null &&
    outboundPacketsSent !== null &&
    prevCounters.remotePacketsLost !== null &&
    prevCounters.outboundPacketsSent !== null
  ) {
    const dLost = Math.max(0, remotePacketsLost - prevCounters.remotePacketsLost);
    const dSent = Math.max(0, outboundPacketsSent - prevCounters.outboundPacketsSent);
    if (dSent >= 5) deltaLossRate = Math.min(1, dLost / dSent);
  }

  let inboundLossRate = null;
  if (
    prevCounters &&
    inboundPacketsReceived !== null &&
    inboundPacketsLost !== null &&
    prevCounters.inboundPacketsReceived !== null &&
    prevCounters.inboundPacketsLost !== null
  ) {
    const dRx = Math.max(0, inboundPacketsReceived - prevCounters.inboundPacketsReceived);
    const dLost = Math.max(0, inboundPacketsLost - prevCounters.inboundPacketsLost);
    const total = dRx + dLost;
    if (total >= 5) inboundLossRate = Math.min(1, dLost / total);
  }

  let actualSentKbps = null;
  if (
    prevCounters &&
    outboundBytesSent !== null &&
    prevCounters.outboundBytesSent !== null &&
    outboundTimestamp !== null &&
    prevCounters.outboundTimestamp !== null
  ) {
    const dtSec = (outboundTimestamp - prevCounters.outboundTimestamp) / 1000;
    const dBytes = Math.max(0, outboundBytesSent - prevCounters.outboundBytesSent);
    if (dtSec >= 0.25) {
      actualSentKbps = Math.round((dBytes * 8) / (dtSec * 1000));
    }
  }

  let actualRecvKbps = null;
  if (
    prevCounters &&
    inboundBytesReceived !== null &&
    prevCounters.inboundBytesReceived !== null &&
    inboundTimestamp !== null &&
    prevCounters.inboundTimestamp !== null
  ) {
    const dtSec = (inboundTimestamp - prevCounters.inboundTimestamp) / 1000;
    const dBytes = Math.max(0, inboundBytesReceived - prevCounters.inboundBytesReceived);
    if (dtSec >= 0.25) {
      actualRecvKbps = Math.round((dBytes * 8) / (dtSec * 1000));
    }
  }

  // RTCP remote-inbound-rtp.roundTripTime and STUN candidate-pair.currentRoundTripTime
  // both refresh only every 3-5 seconds; between refreshes browsers keep returning the
  // old peak value on every 1s poll. Track freshness of BOTH so one spike never slashes
  // bitrate 4x in a row!
  const remoteRttStale = Boolean(
    prevCounters &&
    roundTripTime !== null &&
    (
      (remoteRttMeasurements !== null && prevCounters.remoteRttMeasurements !== null && remoteRttMeasurements === prevCounters.remoteRttMeasurements) ||
      (remoteRttMeasurements === null && prevCounters.remoteRtt === roundTripTime && roundTripTime >= 0.45)
    )
  );
  const pairRttStale = Boolean(
    prevCounters &&
    pairRtt !== null &&
    (
      (pairResponsesReceived !== null && prevCounters.pairResponsesReceived !== null && pairResponsesReceived === prevCounters.pairResponsesReceived) ||
      (pairResponsesReceived === null && prevCounters.pairRtt === pairRtt && pairRtt >= 0.45)
    )
  );
  let effectiveRtt = null;
  let rttStale = false;
  if (roundTripTime !== null && !remoteRttStale) {
    effectiveRtt = (pairRtt !== null && !pairRttStale)
      ? Math.max(roundTripTime, pairRtt)
      : roundTripTime;
  } else if (pairRtt !== null && !pairRttStale) {
    // Never let a low local-hop STUN RTT erase a fresh high RTCP congestion spike
    // while remote-inbound-rtp is still waiting for its next 3-5s RR interval.
    if (roundTripTime !== null && roundTripTime >= 0.45 && pairRtt < roundTripTime * 0.5) {
      effectiveRtt = roundTripTime;
      rttStale = true;
    } else {
      effectiveRtt = pairRtt;
    }
  } else if (roundTripTime !== null && pairRtt !== null) {
    // Both sources are stale: preserve the higher RTT (e.g. 5265 ms RTCP spike)
    // instead of snapping back to a frozen pre-congestion 145 ms STUN RTT!
    effectiveRtt = Math.max(roundTripTime, pairRtt);
    rttStale = true;
  } else if (pairRtt !== null) {
    effectiveRtt = pairRtt;
    rttStale = pairRttStale;
  } else if (roundTripTime !== null) {
    effectiveRtt = roundTripTime;
    rttStale = remoteRttStale;
  }

  const counters = {
    remotePacketsLost,
    remoteRtt: roundTripTime,
    remoteRttMeasurements,
    pairRtt,
    pairResponsesReceived,
    outboundPacketsSent,
    outboundBytesSent,
    outboundTimestamp,
    inboundPacketsReceived,
    inboundPacketsLost,
    inboundBytesReceived,
    inboundTimestamp
  };

  return {
    sample: {
      fractionLost,
      deltaLossRate,
      inboundLossRate,
      roundTripTime: effectiveRtt,
      rttStale,
      jitter: remoteJitter ?? inboundJitter,
      availableOutgoingBitrate,
      actualSentKbps,
      actualRecvKbps
    },
    counters
  };
}

async function applyBitrate(sender, state) {
  state.applying = true;
  try {
    const parameters = sender.getParameters();
    const encodings = Array.isArray(parameters.encodings) && parameters.encodings.length
      ? parameters.encodings.map((encoding) => ({ ...encoding }))
      : [{}];
    // Never add non-standard or WebKit-restricted keys (such as priority):
    // Safari rejects the entire setParameters() call if an unsupported field is present.
    encodings[0].maxBitrate = state.currentBitrate;
    await sender.setParameters({ ...parameters, encodings });
    state.appliedBitrate = state.currentBitrate;
    state.lastApplyError = null;
    return { ok: true, errorName: null };
  } catch (error) {
    const errorName = typeof error?.name === "string" ? error.name : "Error";
    state.lastApplyError = errorName;
    return { ok: false, errorName };
  } finally {
    state.applying = false;
  }
}

function clampBitrate(value, bounds) {
  return Math.max(bounds.floorBitrate, Math.min(bounds.maxBitrate, value));
}

function roundStep(value) {
  return Math.max(STEP_BITRATE, Math.round(Number(value) / STEP_BITRATE) * STEP_BITRATE);
}

function roundBitrate(value, floor = DEFAULT_FLOOR_BITRATE) {
  return Math.max(floor, Math.round(Number(value) / STEP_BITRATE) * STEP_BITRATE);
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
