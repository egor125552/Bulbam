// Micro-batcher for WebRTC ICE candidates so slow/lossy cellular connections
// send 1 compact HTTP request instead of 8-12 competing POST requests.

export function createIceCandidateBatcher({
  flush,
  windowMs = 90,
  maxBatch = 8,
  immediateFirst = false,
  shouldDelayFirst = null,
  isUrgent = null,
  urgentOncePerEpoch = false,
  prioritize = null,
  setTimer = setTimeout,
  clearTimer = clearTimeout
}) {
  let queue = [];
  let timer = null;
  let epoch = 0;
  let flushedInEpoch = false;
  let urgentFlushedInEpoch = false;
  let paused = false;

  function resolveWindowMs() {
    const resolved = typeof windowMs === "function" ? windowMs() : windowMs;
    return Number.isFinite(resolved) && resolved >= 0 ? resolved : 90;
  }

  function schedule() {
    if (paused || timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      void flushNow();
    }, resolveWindowMs());
  }

  function push(item) {
    queue.push(item);
    if (paused) return;
    const rawUrgent = typeof isUrgent === "function" && Boolean(isUrgent(item));
    const urgent = rawUrgent && (!urgentOncePerEpoch || !urgentFlushedInEpoch);
    const delayFirst = typeof shouldDelayFirst === "function" && Boolean(shouldDelayFirst(item));
    const leadingEdge = immediateFirst && !flushedInEpoch && !delayFirst;
    if (leadingEdge || urgent || queue.length >= maxBatch) {
      if (urgent) urgentFlushedInEpoch = true;
      void flushNow();
      return;
    }
    schedule();
  }

  async function flushNow() {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    if (!queue.length) return;
    const rawBatch = queue;
    queue = [];
    flushedInEpoch = true;
    const batch = typeof prioritize === "function" && rawBatch.length > 1
      ? [...rawBatch].sort((a, b) => Number(prioritize(b) || 0) - Number(prioritize(a) || 0))
      : rawBatch;
    const currentEpoch = epoch;
    await flush(batch, currentEpoch);
  }

  function setPaused(nextPaused) {
    paused = Boolean(nextPaused);
    if (!paused && queue.length) {
      void flushNow();
    }
  }

  function clear() {
    epoch += 1;
    flushedInEpoch = false;
    urgentFlushedInEpoch = false;
    paused = false;
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
    queue = [];
  }

  function pendingCount() {
    return queue.length;
  }

  return { push, flushNow, setPaused, clear, pendingCount };
}
