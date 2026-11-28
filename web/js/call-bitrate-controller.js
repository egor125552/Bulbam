// Smart adaptive outgoing Opus bitrate controller for WebRTC voice calls.
//
// Works across ALL 4 Bulbam audio profiles (normal, clean, studio, music):
// - Drops immediately on real packet loss, Safari/WebKit inbound-loss fallback,
//   RTT queue inflation over adaptive baseline RTT, or low BWE
//   (candidate-pair.availableOutgoingBitrate).
// - Uses profile-specific Edge/2G survival floors (10–20 kbps) so speech stays
//   intelligible even on 2G/Edge, while smoothly recovering up to profile
//   maxBitrate via AIMD when the network stabilizes.
// - Can be toggled via Call Settings (`smartAutoBitrate`).

import { getCallSettings } from "./call-settings.js";

const DEFAULT_FLOOR_BITRATE = 10_000;
const PROFILE_FLOOR_BITRATE = Object.freeze({
  normal: 10_000,
  clean: 12_000,
  studio: 16_000,
  music: 20_000
});
const STEP_BITRATE = 2_000;
const SEVERE_LOSS = 0.08;
const DEGRADED_LOSS = 0.025;
const GOOD_LOSS = 0.01;
const SEVERE_RTT = 0.45;
const DEGRADED_RTT = 0.25;
const GOOD_RTT = 0.18;

// Delay-based congestion control (relative to baseline RTT, so steady TURN links
// at 200-300 ms RTT aren't misclassified as congested, while true bufferbloat is).
const SEVERE_RTT_INFLATION = 0.26;
const DEGRADED_RTT_INFLATION = 0.12;
const GOOD_RTT_INFLATION = 0.06;
const EXTREME_ABSOLUTE_RTT = 0.72;
const HIGH_ABSOLUTE_RTT = 0.48;
const SEVERE_JITTER_SEC = 0.085;
const DEGRADED_JITTER_SEC = 0.045;

// Reserve a small headroom margin below browser BWE for RTP/UDP/DTLS/TURN overhead.
const BWE_OVERHEAD_BPS = 6_000;
const BWE_UTILIZATION = 0.78;

const senderStates = new WeakMap();

export function bitrateBounds(profile) {
  const maxBitrate = Math.max(DEFAULT_FLOOR_BITRATE, roundBitrate(profile?.maxBitrate ?? 64_000));
  const profileFloor = profile?.id && PROFILE_FLOOR_BITRATE[profile.id];
  const floorBitrate = profileFloor
    ? Math.min(maxBitrate, roundBitrate(profileFloor))
    : Math.min(maxBitrate, Math.max(16_000, roundBitrate(maxBitrate * 0.25)));
  return { floorBitrate, maxBitrate };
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
  // and finally local inbound loss (vital on Safari/WebKit where remote-inbound-rtp
  // frequently omits fractionLost!).
  const effectiveLoss = remoteLoss !== null
    ? Math.max(remoteLoss, deltaLoss ?? 0)
    : (deltaLoss !== null ? deltaLoss : inboundLoss);

  const rtt = finiteNumber(sample?.roundTripTime);
  const jitter = finiteNumber(sample?.jitter);
  const baseRtt = finiteNumber(baselineRtt);
  const rttInflation = (rtt !== null && baseRtt !== null) ? Math.max(0, rtt - baseRtt) : null;

  if (effectiveLoss === null && rtt === null && jitter === null && !finiteNumber(sample?.availableOutgoingBitrate)) {
    return { level: "unknown", reason: "нет метрик", effectiveLoss: null, rttInflation: null };
  }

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
    return { level: "severe", reason, effectiveLoss, rttInflation };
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
    return { level: "degraded", reason, effectiveLoss, rttInflation };
  }

  const lossGood = effectiveLoss === null || effectiveLoss <= GOOD_LOSS;
  const rttGood = rttInflation !== null
    ? rttInflation <= GOOD_RTT_INFLATION
    : (rtt === null || rtt <= GOOD_RTT);
  const jitterGood = jitter === null || jitter <= 0.03;

  if (lossGood && rttGood && jitterGood) {
    return { level: "good", reason: "канал стабилен", effectiveLoss, rttInflation };
  }
  return { level: "steady", reason: "удержание", effectiveLoss, rttInflation };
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

export function nextSmartAdaptiveBitrate(state, classification, availableOutgoingBitrate = null) {
  const next = { ...state };
  const level = classification?.level ?? "unknown";
  const bwe = finiteNumber(availableOutgoingBitrate);
  const bweCap = bwe !== null && bwe > 0
    ? clampBitrate(roundBitrate(Math.max(next.floorBitrate, bwe * BWE_UTILIZATION - BWE_OVERHEAD_BPS)), next)
    : null;

  if (level === "severe") {
    next.badSamples = 0;
    next.goodSamples = 0;
    // Drop fast (0.55x) so high-bitrate profiles (studio/music) shed congestion in 1–2 seconds.
    const reduced = clampBitrate(roundBitrate(next.currentBitrate * 0.55), next);
    next.currentBitrate = bweCap !== null ? Math.min(reduced, bweCap) : reduced;
    next.mode = "снижение";
    return next;
  }

  if (level === "degraded") {
    next.goodSamples = 0;
    next.badSamples += 1;
    // React on the VERY FIRST loss/inflation sample (0.78x) instead of waiting 4 seconds!
    const factor = next.badSamples >= 2 ? 0.72 : 0.8;
    const reduced = clampBitrate(roundBitrate(next.currentBitrate * factor), next);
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
    // At 1-second sampling, recover smoothly every 3 clean seconds via AIMD.
    if (next.goodSamples >= 3) {
      next.goodSamples = 0;
      const step = Math.max(4_000, roundStep(next.maxBitrate * 0.1));
      const candidate = clampBitrate(next.currentBitrate + step, next);
      next.currentBitrate = bweCap !== null ? Math.min(candidate, bweCap) : candidate;
      next.mode = next.currentBitrate >= next.maxBitrate ? "максимум" : "восстановление";
    } else if (next.currentBitrate >= next.maxBitrate) {
      next.mode = "максимум";
    }
    return next;
  }

  next.goodSamples = 0;
  next.mode = next.currentBitrate >= next.maxBitrate ? "максимум" : "удержание";
  return next;
}

export async function configureAdaptiveBitrate(sender, profile, options = {}) {
  if (!sender || typeof sender.getParameters !== "function" || typeof sender.setParameters !== "function") {
    return null;
  }
  const enabled = typeof options.enabled === "boolean"
    ? options.enabled
    : getCallSettings().smartAutoBitrate;
  const bounds = bitrateBounds(profile);
  const existing = senderStates.get(sender);
  const initialBitrate = enabled
    ? (options.preserveCurrent && existing
      ? clampBitrate(existing.currentBitrate, bounds)
      : bounds.maxBitrate)
    : bounds.maxBitrate;

  const state = {
    ...bounds,
    profileId: profile?.id ?? "normal",
    enabled,
    currentBitrate: initialBitrate,
    appliedBitrate: existing?.appliedBitrate ?? null,
    badSamples: 0,
    goodSamples: 0,
    baselineRtt: existing?.baselineRtt ?? null,
    mode: enabled ? (initialBitrate >= bounds.maxBitrate ? "максимум" : "удержание") : "фиксированный",
    lastReason: "",
    prevCounters: existing?.prevCounters ?? null,
    applying: false
  };
  senderStates.set(sender, state);
  await applyBitrate(sender, state);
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
  const enabled = typeof options.enabled === "boolean"
    ? options.enabled
    : getCallSettings().smartAutoBitrate;

  let state = senderStates.get(sender);
  const bounds = bitrateBounds(profile);
  const profileId = profile?.id ?? "normal";

  if (!state || state.maxBitrate !== bounds.maxBitrate || state.floorBitrate !== bounds.floorBitrate || state.profileId !== profileId) {
    state = {
      ...bounds,
      profileId,
      enabled,
      currentBitrate: bounds.maxBitrate,
      appliedBitrate: state?.appliedBitrate ?? null,
      badSamples: 0,
      goodSamples: 0,
      baselineRtt: state?.baselineRtt ?? null,
      mode: enabled ? "максимум" : "фиксированный",
      lastReason: "",
      prevCounters: state?.prevCounters ?? null,
      applying: false
    };
    senderStates.set(sender, state);
  }

  state.enabled = enabled;
  if (!enabled) {
    state.mode = "фиксированный";
    state.lastReason = "выключен в настройках";
    if (state.currentBitrate !== state.maxBitrate || state.appliedBitrate !== state.maxBitrate) {
      state.currentBitrate = state.maxBitrate;
      await applyBitrate(sender, state);
    }
    return state.currentBitrate;
  }

  if (state.applying) return state.currentBitrate;

  const { sample, counters } = extractSmartSenderSample(reports, state.prevCounters);
  state.prevCounters = counters;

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
  const next = nextSmartAdaptiveBitrate(state, classification, sample.availableOutgoingBitrate);
  state.badSamples = next.badSamples;
  state.goodSamples = next.goodSamples;
  state.mode = next.mode;
  state.lastReason = classification.reason;

  if (next.currentBitrate !== state.currentBitrate) {
    state.currentBitrate = next.currentBitrate;
    await applyBitrate(sender, state);
  }
  return state.currentBitrate;
}

export function markBitrateNetworkRecovered(sender) {
  const state = senderStates.get(sender);
  if (!state) return;
  // After an ICE restart / network switch, start conservatively if currently
  // near maximum and reset baselineRtt for the new route.
  state.badSamples = 0;
  state.goodSamples = 0;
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

export function getAdaptiveBitrateSnapshot(sender) {
  const state = sender ? senderStates.get(sender) : null;
  if (!state) return null;
  return {
    enabled: state.enabled,
    currentBitrate: state.currentBitrate,
    floorBitrate: state.floorBitrate,
    maxBitrate: state.maxBitrate,
    mode: state.mode,
    reason: state.lastReason
  };
}

export function stopAdaptiveBitrate(sender) {
  if (sender) senderStates.delete(sender);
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
  let pairRtt = null;
  let availableOutgoingBitrate = null;
  let remoteJitter = null;
  let inboundJitter = null;
  let remotePacketsLost = null;
  let outboundPacketsSent = null;
  let inboundPacketsReceived = null;
  let inboundPacketsLost = null;

  for (const report of reports.values()) {
    const kind = report.kind ?? report.mediaType;
    if (report.type === "remote-inbound-rtp" && (!kind || kind === "audio")) {
      const loss = finiteNumber(report.fractionLost);
      if (loss !== null) fractionLost = Math.max(0, Math.min(1, loss));
      const rtt = finiteNumber(report.roundTripTime);
      if (rtt !== null && rtt >= 0) roundTripTime = rtt;
      const j = finiteNumber(report.jitter);
      if (j !== null && j >= 0) remoteJitter = j;
      const lost = finiteNumber(report.packetsLost);
      if (lost !== null && lost >= 0) remotePacketsLost = lost;
    } else if (report.type === "outbound-rtp" && kind === "audio" && !report.isRemote) {
      const sent = finiteNumber(report.packetsSent);
      if (sent !== null && sent >= 0) outboundPacketsSent = sent;
    } else if (report.type === "inbound-rtp" && kind === "audio" && !report.isRemote) {
      const rx = finiteNumber(report.packetsReceived);
      if (rx !== null && rx >= 0) inboundPacketsReceived = rx;
      const lost = finiteNumber(report.packetsLost);
      if (lost !== null && lost >= 0) inboundPacketsLost = lost;
      const j = finiteNumber(report.jitter);
      if (j !== null && j >= 0) inboundJitter = j;
    } else if (report.type === "candidate-pair" && (report.selected || (report.nominated && report.state === "succeeded"))) {
      const rtt = finiteNumber(report.currentRoundTripTime);
      if (rtt !== null && rtt >= 0) pairRtt = rtt;
      const bwe = finiteNumber(report.availableOutgoingBitrate);
      if (bwe !== null && bwe > 0) availableOutgoingBitrate = bwe;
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

  const counters = {
    remotePacketsLost,
    outboundPacketsSent,
    inboundPacketsReceived,
    inboundPacketsLost
  };

  return {
    sample: {
      fractionLost,
      deltaLossRate,
      inboundLossRate,
      roundTripTime: roundTripTime ?? pairRtt,
      jitter: remoteJitter ?? inboundJitter,
      availableOutgoingBitrate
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
    encodings[0].maxBitrate = state.currentBitrate;
    // Enable DTX/priority hints when supported to save bandwidth during silence on Edge/2G.
    if ("priority" in encodings[0] || encodings[0].priority === undefined) {
      encodings[0].priority = "high";
    }
    await sender.setParameters({ ...parameters, encodings });
    state.appliedBitrate = state.currentBitrate;
  } catch {
    // Some WebKit versions restrict live setParameters; never interrupt a call.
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

function roundBitrate(value) {
  return Math.max(DEFAULT_FLOOR_BITRATE, Math.round(Number(value) / STEP_BITRATE) * STEP_BITRATE);
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
