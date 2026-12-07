// Pure watchdog for one-way silent WebRTC calls:
// Detects when WebRTC reports "connected" and our outgoing audio is flowing,
// yet incoming audio packets stay completely frozen at 0 for >= 12 seconds
// (common after a soft ICE restart on Edge/mobile NAT handovers).
//
// Safety guards:
// - Never fires while WebRTC is not connected or recovery is already pending.
// - Never fires if outgoing audio is also stalled (that's a general network outage).
// - Caps automatic stall recoveries to maxRecoveries per call with cooldown so
//   a peer whose device genuinely has no microphone never triggers endless loops.

const DEFAULT_STALL_THRESHOLD_MS = 12_000;
const DEFAULT_COOLDOWN_MS = 25_000;
const DEFAULT_MAX_RECOVERIES = 2;

export function createOneWayAudioWatchdog({
  stallThresholdMs = DEFAULT_STALL_THRESHOLD_MS,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  maxRecoveries = DEFAULT_MAX_RECOVERIES,
  now = () => Date.now()
} = {}) {
  let silentSinceMs = null;
  let lastRecoveryAt = 0;
  let recoveryCount = 0;

  function reset() {
    silentSinceMs = null;
    lastRecoveryAt = 0;
    recoveryCount = 0;
  }

  function onRecoveryTriggered() {
    silentSinceMs = null;
    lastRecoveryAt = now();
  }

  function onSample({
    connected = false,
    recoveryPending = false,
    inboundPacketsDelta = 0,
    outboundPacketsDelta = 0
  } = {}) {
    if (!connected || recoveryPending) {
      silentSinceMs = null;
      return { action: "none", silentMs: 0, recoveryCount };
    }

    const currentTime = now();

    if (inboundPacketsDelta > 0) {
      silentSinceMs = null;
      return { action: "none", silentMs: 0, recoveryCount };
    }

    // Only treat silence as one-way media path breakage if our own outgoing
    // packets are actively flowing (proves our PeerConnection/media loop is alive).
    if (outboundPacketsDelta <= 0) {
      return { action: "none", silentMs: 0, recoveryCount };
    }

    if (silentSinceMs === null) {
      silentSinceMs = currentTime;
      return { action: "none", silentMs: 0, recoveryCount };
    }

    const silentMs = Math.max(0, currentTime - silentSinceMs);
    if (silentMs < stallThresholdMs) {
      return { action: "none", silentMs, recoveryCount };
    }

    if (recoveryCount >= maxRecoveries) {
      return { action: "none", silentMs, recoveryCount };
    }

    if (lastRecoveryAt > 0 && (currentTime - lastRecoveryAt) < cooldownMs) {
      return { action: "none", silentMs, recoveryCount };
    }

    recoveryCount += 1;
    lastRecoveryAt = currentTime;
    silentSinceMs = null;
    const action = recoveryCount === 1 ? "ice-restart" : "rebuild";
    return { action, silentMs, recoveryCount };
  }

  return {
    onSample,
    onRecoveryTriggered,
    reset,
    get recoveryCount() {
      return recoveryCount;
    }
  };
}
