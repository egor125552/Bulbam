// Pure adaptive call polling cadence:
// fast during dialing, negotiation, or WebSocket outage;
// ultra-light safety fallback once audio is connected over a live WebSocket.

export const FAST_SIGNAL_POLL_MS = 1_500;
export const FAST_STATE_POLL_MS = 2_500;
export const RINGING_REALTIME_STATE_POLL_MS = 4_000;
export const STEADY_SAFETY_POLL_MS = 15_000;
export const SLOW_STEADY_SAFETY_POLL_MS = 30_000;
export const SLOW_NEGOTIATION_REALTIME_SIGNAL_MS = 5_000;
export const SLOW_NEGOTIATION_REALTIME_STATE_MS = 8_000;
export const SLOW_OFFLINE_SIGNAL_MS = 3_500;
export const SLOW_OFFLINE_STATE_MS = 5_000;
export const SLOW_RINGING_REALTIME_STATE_MS = 8_000;

export function computeCallPollingIntervals({
  status = "idle",
  peerConnected = false,
  realtimeOpen = false,
  recoveryPending = false,
  slowNetwork = false
} = {}) {
  if (status === "accepted") {
    if (peerConnected && realtimeOpen && !recoveryPending) {
      const steady = slowNetwork ? SLOW_STEADY_SAFETY_POLL_MS : STEADY_SAFETY_POLL_MS;
      return {
        signalMs: steady,
        stateMs: steady
      };
    }
    if (slowNetwork) {
      if (realtimeOpen) {
        return {
          signalMs: SLOW_NEGOTIATION_REALTIME_SIGNAL_MS,
          stateMs: SLOW_NEGOTIATION_REALTIME_STATE_MS
        };
      }
      return {
        signalMs: SLOW_OFFLINE_SIGNAL_MS,
        stateMs: SLOW_OFFLINE_STATE_MS
      };
    }
    return {
      signalMs: FAST_SIGNAL_POLL_MS,
      stateMs: FAST_STATE_POLL_MS
    };
  }

  if (status === "ringing") {
    return {
      signalMs: null,
      stateMs: slowNetwork
        ? (realtimeOpen ? SLOW_RINGING_REALTIME_STATE_MS : SLOW_OFFLINE_STATE_MS)
        : (realtimeOpen ? RINGING_REALTIME_STATE_POLL_MS : FAST_STATE_POLL_MS)
    };
  }

  return { signalMs: null, stateMs: null };
}
