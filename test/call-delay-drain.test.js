import { describe, expect, test } from "vitest";
import {
  JITTER_BUFFER_DRAIN_MS,
  applyJitterBufferTarget,
  createJitterBufferController,
  formatJitterBufferLabel
} from "../web/js/call-jitter-controller.js";

describe("telemetry-driven call delay drain & stuck-buffer flush", () => {
  test("actively drains accumulated playout delay with target=0 once losses subside, then returns to auto", () => {
    let clock = 10_000;
    const ctrl = createJitterBufferController({ now: () => clock });

    // 1. Active packet loss burst: protect speech with bounded buffer, do NOT drain mid-burst.
    const burst = ctrl.onStatsSample({
      packetDelta: 50,
      lossRate: 0.14,
      jitterMs: 65,
      actualBufferDelayMs: 320,
      concealedRatio: 0.12,
      autoDelayDrain: true
    });
    expect(burst.targetMs).toBeGreaterThanOrEqual(120);
    expect(burst.targetMs).toBeLessThanOrEqual(180);
    expect(ctrl.mode).toBe("protect");

    // 2. Losses stop, but NetEQ left playout buffer bloated at 380 ms -> active drain (0 ms)!
    clock += 1_000;
    const drain = ctrl.onStatsSample({
      packetDelta: 50,
      lossRate: 0,
      jitterMs: 18,
      actualBufferDelayMs: 380,
      concealedRatio: 0,
      autoDelayDrain: true
    });
    expect(drain).toEqual({ targetMs: JITTER_BUFFER_DRAIN_MS, changed: true });
    expect(ctrl.mode).toBe("drain");
    expect(formatJitterBufferLabel(drain.targetMs)).toBe("сброс задержки (0 мс)");
    expect(ctrl.consumeFlushRequest()).toBe(false);

    // 3. Buffer drains down to 85 ms -> release cleanly back to auto (null).
    clock += 1_000;
    const cleared = ctrl.onStatsSample({
      packetDelta: 50,
      lossRate: 0,
      jitterMs: 18,
      actualBufferDelayMs: 85,
      concealedRatio: 0,
      autoDelayDrain: true
    });
    expect(cleared).toEqual({ targetMs: null, changed: true });
    expect(ctrl.mode).toBe("auto");
  });

  test("requests a soft audio element flush with cooldown if buffer stays stuck >= 420ms despite drain", () => {
    let clock = 50_000;
    const ctrl = createJitterBufferController({ now: () => clock });

    // Sample 1: losses quiet, delay stuck at 620 ms -> enters drain (streak=1).
    ctrl.onStatsSample({
      packetDelta: 50,
      lossRate: 0,
      jitterMs: 15,
      actualBufferDelayMs: 620,
      concealedRatio: 0,
      autoDelayDrain: true
    });
    expect(ctrl.targetMs).toBe(0);
    expect(ctrl.mode).toBe("drain");
    expect(ctrl.consumeFlushRequest()).toBe(false);

    // Sample 2: still stuck at 600 ms while already draining -> streak=2 -> triggers flush!
    clock += 1_000;
    ctrl.onStatsSample({
      packetDelta: 50,
      lossRate: 0,
      jitterMs: 15,
      actualBufferDelayMs: 600,
      concealedRatio: 0,
      autoDelayDrain: true
    });
    expect(ctrl.mode).toBe("flush");
    expect(ctrl.consumeFlushRequest()).toBe(true);
    // Consuming clears the one-shot flag.
    expect(ctrl.consumeFlushRequest()).toBe(false);

    // Within 6s cooldown, must NOT spam flushes even if delay stays high.
    clock += 2_000;
    ctrl.onStatsSample({
      packetDelta: 50,
      lossRate: 0,
      jitterMs: 15,
      actualBufferDelayMs: 580,
      concealedRatio: 0,
      autoDelayDrain: true
    });
    ctrl.onStatsSample({
      packetDelta: 50,
      lossRate: 0,
      jitterMs: 15,
      actualBufferDelayMs: 560,
      concealedRatio: 0,
      autoDelayDrain: true
    });
    expect(ctrl.consumeFlushRequest()).toBe(false);

    // After cooldown expires (>= 6s) and still stuck -> allows another flush.
    clock += 6_500;
    ctrl.onStatsSample({
      packetDelta: 50,
      lossRate: 0,
      jitterMs: 15,
      actualBufferDelayMs: 540,
      concealedRatio: 0,
      autoDelayDrain: true
    });
    expect(ctrl.consumeFlushRequest()).toBe(true);
  });

  test("respects autoDelayDrain=false and sets playoutDelayHint=0 when draining", () => {
    const ctrl = createJitterBufferController();
    ctrl.onStatsSample({
      packetDelta: 50,
      lossRate: 0,
      jitterMs: 15,
      actualBufferDelayMs: 650,
      concealedRatio: 0,
      autoDelayDrain: false
    });
    expect(ctrl.targetMs).toBeNull();
    expect(ctrl.consumeFlushRequest()).toBe(false);

    const dualReceiver = { jitterBufferTarget: 120, playoutDelayHint: 0.2 };
    expect(applyJitterBufferTarget(dualReceiver, 0)).toBe(true);
    expect(dualReceiver.jitterBufferTarget).toBe(0);
    expect(dualReceiver.playoutDelayHint).toBe(0);
  });
});
