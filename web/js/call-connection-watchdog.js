// One timer per accepted call. A connection stuck in "checking"/"connecting"
// never emits a failure, so ICE failure listeners alone cannot recover it.
export function createCallConnectionWatchdog(onTimeout, timeoutMs = 12_000) {
  let timer = null;
  let generation = 0;
  return {
    arm(callId, customTimeoutMs = null) {
      if (timer !== null) return;
      const effectiveTimeout = Number.isFinite(customTimeoutMs) && customTimeoutMs > 0
        ? customTimeoutMs
        : timeoutMs;
      const token = ++generation;
      timer = setTimeout(() => {
        timer = null;
        if (generation === token) onTimeout(callId);
      }, effectiveTimeout);
    },
    disarm() {
      ++generation;
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
    get armed() { return timer !== null; }
  };
}
