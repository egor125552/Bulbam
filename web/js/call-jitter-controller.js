// Adaptive jitter-buffer & playout-delay drain controller for WebRTC audio receivers.
//
// Core problem on mobile / Edge / TURN networks:
// When a burst of packet loss happens, WebRTC's NetEQ (and Safari/CoreAudio)
// inflates the playout buffer to 400–2000 ms to conceal glitches, and often
// refuses to shrink it back down after the network clears — leaving permanent
// conversational lag.
//
// This controller solves that using real inbound-rtp telemetry (actual NetEQ
// buffer delay = delta jitterBufferDelay / delta jitterBufferEmittedCount,
// concealedSamples ratio, packet loss, and jitter), NOT a blind timer:
// 1. During active loss bursts, protects speech with a bounded buffer target.
// 2. As soon as losses stop while actual playout delay remains elevated,
//    commands target = 0 ms ("drain" mode) so NetEQ accelerates playout and
//    burns off accumulated lag immediately.
// 3. If actual delay stays stuck >= 420 ms across 2 consecutive drain samples
//    (typical Safari/WebKit CoreAudio stall), requests a safe soft audio
//    element buffer flush (with cooldown) without dropping the call.

export const JITTER_BUFFER_DRAIN_MS = 0;
export const JITTER_BUFFER_ELEVATED_MS = 120;
export const JITTER_BUFFER_HIGH_MS = 240;

const SEVERE_LOSS_RATE = 0.08;
const ELEVATED_LOSS_RATE = 0.025;
const SEVERE_JITTER_MS = 85;
const ELEVATED_JITTER_MS = 45;
const HEALTHY_LOSS_RATE = 0.015;
const HEALTHY_JITTER_MS = 60;
const SEVERE_CONCEALMENT_RATIO = 0.08;
const ELEVATED_CONCEALMENT_RATIO = 0.035;
const HEALTHY_CONCEALMENT_RATIO = 0.025;

// Telemetry thresholds for active delay draining & stuck-buffer flush.
// Normal TURN / mobile NetEQ playout delay sits around 150-240 ms; triggering
// drain below 260 ms causes a 180 ms <-> 0 ms oscillation loop that chops speech.
const DRAIN_TRIGGER_DELAY_MS = 260;
const DRAIN_EXCESS_OVER_TARGET_MS = 140;
const DRAIN_CLEAR_DELAY_MS = 120;
const POST_DRAIN_COOLDOWN_MS = 4_000;
const STUCK_FLUSH_DELAY_MS = 420;
const STUCK_FLUSH_SAMPLES = 2;
const STUCK_FLUSH_COOLDOWN_MS = 6_000;

export function createJitterBufferController({ now = () => Date.now() } = {}) {
  let targetMs = null;
  let mode = "auto"; // "auto" | "protect" | "drain" | "flush"
  let badStreak = 0;
  let healthyStreak = 0;
  let drainStuckStreak = 0;
  let lastFlushAt = -Infinity;
  let lastFlushDelayMs = null;
  let ineffectiveFlushes = 0;
  let pendingAudioFlush = false;
  let lastActualBufferDelayMs = null;
  let lastDrainExitedAt = 0;

  function transitionTo(nextTargetMs, nextMode = null) {
    const normalized = nextTargetMs === null ? null : Math.max(0, Math.round(nextTargetMs));
    const changed = normalized !== targetMs;
    targetMs = normalized;
    if (nextMode) {
      mode = nextMode;
    } else if (normalized === 0) {
      mode = "drain";
    } else if (normalized === null) {
      mode = "auto";
    } else {
      mode = "protect";
    }
    return { targetMs, changed };
  }

  function desiredSafeDelayMs(jitterMs) {
    const j = Math.max(0, Number(jitterMs) || 0);
    return Math.min(180, Math.max(55, Math.round(j * 2.2 + 30)));
  }

  function effectiveFlushThresholdMs(jitterMs, { slowNetwork = false, ptimeMs = 20 } = {}) {
    const j = Math.max(0, Number(jitterMs) || 0);
    // Larger Opus frames (40-60 ms) and mobile Edge/TURN links naturally carry a higher
    // NetEQ + OS hardware baseline buffer; raising the flush threshold prevents futile audio chops.
    const floorMs = ptimeMs >= 60 ? 720 : (slowNetwork || ptimeMs >= 40 ? 640 : STUCK_FLUSH_DELAY_MS);
    return Math.max(floorMs, Math.round(j * 4.5 + 280));
  }

  function effectiveFlushCooldownMs({ slowNetwork = false } = {}) {
    const baseCooldown = slowNetwork ? 15_000 : STUCK_FLUSH_COOLDOWN_MS;
    // Allow honest flush attempts with exponential backoff if NetEQ/Edge keeps delay stuck:
    // normal: 6s -> 6s -> 12s -> 24s -> 60s -> 90s; EDGE/slow: 15s -> 30s -> 60s -> 90s.
    if (slowNetwork) {
      if (ineffectiveFlushes === 0) return baseCooldown;
      if (ineffectiveFlushes >= 3) return 90_000;
      return Math.min(60_000, baseCooldown * Math.pow(2, ineffectiveFlushes));
    }
    if (ineffectiveFlushes <= 1) return baseCooldown;
    if (ineffectiveFlushes >= 4) return 90_000;
    return Math.min(60_000, baseCooldown * Math.pow(2, ineffectiveFlushes - 1));
  }

  function onStatsSample({
    lossRate = 0,
    jitterMs = 0,
    packetDelta = 0,
    actualBufferDelayMs = null,
    concealedRatio = null,
    autoDelayDrain = true,
    slowNetwork = false,
    ptimeMs = 20
  } = {}) {
    if (!Number.isFinite(packetDelta) || packetDelta <= 0) {
      return { targetMs, changed: false };
    }

    const loss = Math.max(0, Number(lossRate) || 0);
    const jitter = Math.max(0, Number(jitterMs) || 0);
    const hasDelayTelemetry = Number.isFinite(actualBufferDelayMs) && actualBufferDelayMs >= 0;
    const actualDelay = hasDelayTelemetry ? Math.round(actualBufferDelayMs) : null;
    const concealed = Number.isFinite(concealedRatio) && concealedRatio >= 0 ? concealedRatio : 0;
    if (hasDelayTelemetry) lastActualBufferDelayMs = actualDelay;

    const severe = loss >= SEVERE_LOSS_RATE ||
      jitter >= SEVERE_JITTER_MS ||
      concealed >= SEVERE_CONCEALMENT_RATIO;
    const degraded = severe ||
      loss >= ELEVATED_LOSS_RATE ||
      jitter >= ELEVATED_JITTER_MS ||
      concealed >= ELEVATED_CONCEALMENT_RATIO;
    const healthy = loss <= HEALTHY_LOSS_RATE &&
      jitter <= HEALTHY_JITTER_MS &&
      concealed <= HEALTHY_CONCEALMENT_RATIO;

    // 1. Telemetry-driven active playout delay drain (when actual NetEQ buffer delay is known).
    if (hasDelayTelemetry && autoDelayDrain) {
      const safeDelay = desiredSafeDelayMs(jitter);
      const excessOverSafe = actualDelay - safeDelay;
      const lossQuiet = loss <= HEALTHY_LOSS_RATE && concealed <= HEALTHY_CONCEALMENT_RATIO;
      const flushThreshold = effectiveFlushThresholdMs(jitter, { slowNetwork, ptimeMs });

      // Only clear backoff once delay genuinely recovers below the flush threshold.
      if (lastFlushDelayMs !== null && actualDelay < flushThreshold * 0.7) {
        ineffectiveFlushes = 0;
        lastFlushDelayMs = null;
      }

      const drainTriggerMs = Math.max(
        DRAIN_TRIGGER_DELAY_MS,
        ptimeMs >= 60 ? 360 : (slowNetwork || ptimeMs >= 40 ? 300 : DRAIN_TRIGGER_DELAY_MS)
      );
      if (lossQuiet && (actualDelay >= drainTriggerMs || excessOverSafe >= DRAIN_EXCESS_OVER_TARGET_MS)) {
        badStreak = 0;
        healthyStreak = 0;
        // Check if Safari/WebKit audio buffer stayed stuck despite active drain.
        if (actualDelay >= flushThreshold && (mode === "drain" || mode === "flush" || targetMs === JITTER_BUFFER_DRAIN_MS)) {
          drainStuckStreak += 1;
          const currentTime = now();
          const cooldown = effectiveFlushCooldownMs({ slowNetwork });
          if (drainStuckStreak >= STUCK_FLUSH_SAMPLES && (currentTime - lastFlushAt) >= cooldown) {
            // If we are still stuck above flushThreshold after a prior flush, always
            // escalate backoff instead of resetting on partial 1892 -> 1467 ms drifts.
            if (lastFlushDelayMs !== null) {
              ineffectiveFlushes += 1;
            }
            lastFlushDelayMs = actualDelay;
            lastFlushAt = currentTime;
            drainStuckStreak = 0;
            pendingAudioFlush = true;
            return transitionTo(JITTER_BUFFER_DRAIN_MS, "flush");
          }
        } else if (actualDelay >= flushThreshold) {
          // First sample seeing severe accumulated delay: enter drain immediately and count sample 1.
          drainStuckStreak = 1;
        } else {
          drainStuckStreak = 0;
        }
        return transitionTo(JITTER_BUFFER_DRAIN_MS, "drain");
      }

      // If we were actively draining and the actual playout buffer has cleared down to normal,
      // release back to NetEQ auto (null) so it stays responsive without starving jitter.
      if (mode === "drain" || mode === "flush" || targetMs === JITTER_BUFFER_DRAIN_MS) {
        drainStuckStreak = 0;
        if (actualDelay <= Math.max(DRAIN_CLEAR_DELAY_MS, safeDelay + 15) && !severe) {
          ineffectiveFlushes = 0;
          lastFlushDelayMs = null;
          lastDrainExitedAt = now();
          return transitionTo(null, "auto");
        }
      }

      // Even during moderate jitter/loss, never push target higher than needed — keep lag bounded!
      if (severe) {
        badStreak = 0;
        healthyStreak = 0;
        drainStuckStreak = 0;
        const boundedSevere = Math.min(180, Math.max(JITTER_BUFFER_ELEVATED_MS, safeDelay));
        return transitionTo(boundedSevere, "protect");
      }
      if (degraded) {
        // Right after exiting drain, ignore transient mild jitter/concealment ripples
        // so NetEQ doesn't bounce straight back into 120-180 ms -> 0 ms oscillation.
        if (lastDrainExitedAt > 0 && (now() - lastDrainExitedAt) < POST_DRAIN_COOLDOWN_MS && loss < ELEVATED_LOSS_RATE) {
          return { targetMs, changed: false };
        }
        healthyStreak = 0;
        drainStuckStreak = 0;
        badStreak += 1;
        if (badStreak >= 2) {
          badStreak = 0;
          const boundedDegraded = Math.min(JITTER_BUFFER_ELEVATED_MS, Math.max(80, safeDelay));
          return transitionTo(boundedDegraded, "protect");
        }
        return { targetMs, changed: false };
      }
      if (healthy) {
        badStreak = 0;
        drainStuckStreak = 0;
        if (targetMs !== null) {
          return transitionTo(null, "auto");
        }
      }
      return { targetMs, changed: false };
    }

    // 2. Classic loss/jitter hysteresis path (preserved for environments without jitterBufferDelay).
    if (severe) {
      badStreak = 0;
      healthyStreak = 0;
      drainStuckStreak = 0;
      return transitionTo(JITTER_BUFFER_HIGH_MS, "protect");
    }

    if (healthy && targetMs !== null) {
      badStreak = 0;
      drainStuckStreak = 0;
      healthyStreak += 1;
      if (healthyStreak >= 2) {
        healthyStreak = 0;
        if (targetMs > JITTER_BUFFER_ELEVATED_MS) return transitionTo(JITTER_BUFFER_ELEVATED_MS, "protect");
        return transitionTo(null, "auto");
      }
      return { targetMs, changed: false };
    }

    if (degraded) {
      healthyStreak = 0;
      drainStuckStreak = 0;
      badStreak += 1;
      if (badStreak >= 2) {
        badStreak = 0;
        if (targetMs === null || targetMs === JITTER_BUFFER_DRAIN_MS) {
          return transitionTo(JITTER_BUFFER_ELEVATED_MS, "protect");
        }
      }
      return { targetMs, changed: false };
    }

    badStreak = 0;
    healthyStreak = 0;
    return { targetMs, changed: false };
  }

  function onNetworkStress(severity = "degraded") {
    badStreak = 0;
    healthyStreak = 0;
    drainStuckStreak = 0;
    const desired = severity === "severe" ? JITTER_BUFFER_HIGH_MS : JITTER_BUFFER_ELEVATED_MS;
    if (targetMs !== null && targetMs >= desired) return { targetMs, changed: false };
    return transitionTo(desired, "protect");
  }

  function onConnected({ recovered = false } = {}) {
    badStreak = 0;
    healthyStreak = 0;
    drainStuckStreak = 0;
    if (recovered) {
      if (targetMs !== null && targetMs > JITTER_BUFFER_ELEVATED_MS) {
        return transitionTo(JITTER_BUFFER_ELEVATED_MS, "protect");
      }
      return { targetMs, changed: false };
    }
    return transitionTo(null, "auto");
  }

  function consumeFlushRequest() {
    if (!pendingAudioFlush) return false;
    pendingAudioFlush = false;
    return true;
  }

  function reset() {
    badStreak = 0;
    healthyStreak = 0;
    drainStuckStreak = 0;
    lastFlushAt = -Infinity;
    lastFlushDelayMs = null;
    ineffectiveFlushes = 0;
    pendingAudioFlush = false;
    lastActualBufferDelayMs = null;
    lastDrainExitedAt = 0;
    return transitionTo(null, "auto");
  }

  return {
    get targetMs() {
      return targetMs;
    },
    get mode() {
      return mode;
    },
    get lastActualBufferDelayMs() {
      return lastActualBufferDelayMs;
    },
    consumeFlushRequest,
    onStatsSample,
    onNetworkStress,
    onConnected,
    reset
  };
}

export function applyJitterBufferTarget(receiver, targetMs) {
  if (!receiver || typeof receiver !== "object") return false;

  if ("jitterBufferTarget" in receiver) {
    try {
      receiver.jitterBufferTarget = targetMs === null ? null : Math.max(0, Math.round(targetMs));
      // Also hint playoutDelayHint when draining to 0 so WebKit/Chromium NetEQ
      // immediately accelerates playout instead of lingering.
      if (targetMs === 0 && "playoutDelayHint" in receiver) {
        try { receiver.playoutDelayHint = 0; } catch {}
      }
      return true;
    } catch {
      if (targetMs === null) {
        try {
          receiver.jitterBufferTarget = 0;
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  if ("playoutDelayHint" in receiver) {
    try {
      receiver.playoutDelayHint = targetMs === null ? 0 : Math.max(0, targetMs / 1000);
      return true;
    } catch {
      return false;
    }
  }

  return false;
}

export function formatJitterBufferLabel(targetMs) {
  if (targetMs === 0) return "сброс задержки (0 мс)";
  return targetMs === null ? "авто" : `${Math.round(targetMs)} мс`;
}
