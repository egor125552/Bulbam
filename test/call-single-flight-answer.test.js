import { describe, test, expect } from "vitest";
import { CallRoom } from "../worker/src/modules/calls/infrastructure/call-room.ts";
import { stripSdpCandidates } from "../web/js/call-sdp-tuning.js";

const peer = (id) => ({ userId: id, username: id, displayName: id });

function createCallRoomFixture({ wsOneWayDelayMs = 0 } = {}) {
  const data = new Map();
  const storage = {
    get: async (key) => data.get(key),
    put: async (key, value) => data.set(key, value),
    delete: async (key) => data.delete(key),
    deleteAlarm: async () => {},
    setAlarm: async () => {}
  };
  const events = [];
  const listeners = new Map();
  const env = {
    REALTIME: {
      getByName: (userId) => ({
        fetch: async (request) => {
          if (new URL(request.url).pathname === "/emit") {
            const body = await request.json();
            const deliver = () => {
              const record = { userId, body, deliveredAt: performance.now() };
              events.push(record);
              const queue = listeners.get(userId) ?? [];
              for (const fn of [...queue]) fn(record);
            };
            if (wsOneWayDelayMs > 0) {
              setTimeout(deliver, wsOneWayDelayMs);
            } else {
              deliver();
            }
          }
          return Response.json({ ok: true });
        }
      })
    }
  };
  const room = new CallRoom({ storage }, env);
  const call = {
    callId: "call-sf-1",
    conversationId: "chat-sf-1",
    callerUserId: "alice",
    calleeUserId: "bob",
    caller: peer("alice"),
    callee: peer("bob"),
    createdAt: Date.now()
  };
  const post = (url, body) =>
    room.fetch(new Request("https://room.test" + url, { method: "POST", body: JSON.stringify(body) }));
  const get = (url) => room.fetch(new Request("https://room.test" + url));
  const waitForEvent = (userId, predicate, timeoutMs = 4000) =>
    new Promise((resolve, reject) => {
      const existing = events.find((e) => e.userId === userId && predicate(e.body));
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for WS event on ${userId}`));
      }, timeoutMs);
      const handler = (record) => {
        if (predicate(record.body)) {
          cleanup();
          resolve(record);
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        const list = listeners.get(userId);
        if (list) {
          const idx = list.indexOf(handler);
          if (idx >= 0) list.splice(idx, 1);
        }
      };
      if (!listeners.has(userId)) listeners.set(userId, []);
      listeners.get(userId).push(handler);
    });
  return { room, post, get, call, data, events, waitForEvent };
}

describe("stripSdpCandidates (privacy & zero-packet ringing invariant)", () => {
  test("removes all a=candidate and a=end-of-candidates lines while preserving audio & DTLS attributes", () => {
    const sampleSdp = [
      "v=0",
      "o=- 12345 2 IN IP4 127.0.0.1",
      "s=-",
      "t=0 0",
      "m=audio 9 UDP/TLS/RTP/SAVPF 111",
      "c=IN IP4 0.0.0.0",
      "a=mid:0",
      "a=ice-ufrag:abcd",
      "a=ice-pwd:supersecretpassword123456",
      "a=fingerprint:sha-256 AA:BB:CC",
      "a=rtpmap:111 opus/48000/2",
      "a=fmtp:111 minptime=10;useinbandfec=1",
      "a=candidate:1 1 udp 2122260223 192.168.1.10 51234 typ host",
      "a=candidate:2 1 udp 1686052607 203.0.113.5 51234 typ srflx raddr 192.168.1.10 rport 51234",
      "a=candidate:3 1 udp 41885439 198.51.100.2 3478 typ relay raddr 203.0.113.5 rport 51234",
      "a=end-of-candidates",
      "a=sendrecv",
      ""
    ].join("\r\n");

    const stripped = stripSdpCandidates(sampleSdp);
    expect(stripped).not.toContain("a=candidate:");
    expect(stripped).not.toContain("a=end-of-candidates");
    expect(stripped).toContain("a=ice-ufrag:abcd");
    expect(stripped).toContain("a=fingerprint:sha-256 AA:BB:CC");
    expect(stripped).toContain("a=fmtp:111 minptime=10;useinbandfec=1");
    expect(stripped).toContain("a=sendrecv");
    expect(stripped.includes("\r\n")).toBe(true);
  });

  test("handles empty or non-string input safely", () => {
    expect(stripSdpCandidates("")).toBe("");
    expect(stripSdpCandidates(null)).toBeNull();
    expect(stripSdpCandidates(undefined)).toBeUndefined();
  });
});

describe("Single-flight pre-gathered call answer & call.preoffer", () => {
  test("pushes call.preoffer to callee during ringing and piggybacks callee answer+ICE in call.answered", async () => {
    const { post, get, call, events } = createCallRoomFixture();
    expect((await post("/start", { call })).status).toBe(200);

    // Caller uploads pre-offer + ICE batch while callee is ringing.
    const offerRes = await post("/signal", {
      callId: call.callId,
      actorUserId: "alice",
      kind: "offer",
      payload: { type: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n", negotiationId: "neg-1" }
    });
    expect(offerRes.status).toBe(201);

    const iceBatchRes = await post("/signals-batch", {
      callId: call.callId,
      actorUserId: "alice",
      signals: [
        { kind: "ice", payload: { candidate: "candidate:1 1 udp 2122260223 192.168.1.2 5000 typ host", negotiationId: "neg-1" } },
        { kind: "ice", payload: { candidate: "candidate:2 1 udp 41885439 198.51.100.10 3478 typ relay", negotiationId: "neg-1" } }
      ]
    });
    expect(iceBatchRes.status).toBe(201);

    // Callee receives call.preoffer events (never sent to caller).
    const preOfferEvents = events.filter((e) => e.body.type === "call.preoffer");
    expect(preOfferEvents.length).toBe(2);
    expect(preOfferEvents.every((e) => e.userId === "bob")).toBe(true);
    expect(preOfferEvents[0].body.signal.kind).toBe("offer");
    expect(preOfferEvents[1].body.signals.map((s) => s.kind)).toEqual(["ice", "ice"]);

    // Callee taps Answer and sends ONE POST /transition with bundled SDP answer + TURN relay ICE.
    const answerRes = await post("/transition", {
      callId: call.callId,
      actorUserId: "bob",
      action: "answer",
      signals: [
        { kind: "answer", payload: { type: "answer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n", negotiationId: "neg-1" } },
        { kind: "ice", payload: { candidate: "candidate:9 1 udp 2122260223 10.0.0.5 6000 typ host", negotiationId: "neg-1" } },
        { kind: "ice", payload: { candidate: "candidate:10 1 udp 41885439 198.51.100.20 3478 typ relay", negotiationId: "neg-1" } }
      ]
    });
    expect(answerRes.status).toBe(200);
    const answerBody = await answerRes.json();
    // Callee still receives caller's stored pre-offer/ICE signals in the HTTP response.
    expect(answerBody.signals.map((s) => s.kind)).toEqual(["offer", "ice", "ice"]);

    // Caller's call.answered WS event carries callee's SDP answer + TURN relay immediately!
    const callerAnswered = events.find((e) => e.userId === "alice" && e.body.type === "call.answered");
    expect(callerAnswered).toBeTruthy();
    expect(Array.isArray(callerAnswered.body.signals)).toBe(true);
    expect(callerAnswered.body.signals.map((s) => s.kind)).toEqual(["answer", "ice", "ice"]);
    expect(callerAnswered.body.signals[2].payload.candidate).toContain("typ relay");

    // Callee's own call.answered echo does NOT duplicate callee's own signals back.
    const calleeAnswered = events.find((e) => e.userId === "bob" && e.body.type === "call.answered");
    expect(calleeAnswered).toBeTruthy();
    expect(calleeAnswered.body.signals).toBeUndefined();

    // Stored signals are also readable via polling fallback for Alice.
    const alicePoll = await get(`/signals?callId=${call.callId}&viewerUserId=alice&after=0`);
    const alicePollBody = await alicePoll.json();
    expect(alicePollBody.signals.map((s) => s.kind)).toEqual(["answer", "ice", "ice"]);
  });

  test("rejects disallowed signal kinds and oversized batches inside POST /answer", async () => {
    const { post, call } = createCallRoomFixture();
    await post("/start", { call });

    const badKind = await post("/transition", {
      callId: call.callId,
      actorUserId: "bob",
      action: "answer",
      signals: [{ kind: "offer", payload: { type: "offer", sdp: "v=0" } }]
    });
    expect(badKind.status).toBe(400);

    const tooMany = await post("/transition", {
      callId: call.callId,
      actorUserId: "bob",
      action: "answer",
      signals: Array.from({ length: 33 }, (_, i) => ({ kind: "ice", payload: { candidate: `c:${i}` } }))
    });
    expect(tooMany.status).toBe(400);
  });

  test("privacy invariant: declining after call.preoffer leaks zero callee signals to caller", async () => {
    const { post, get, call, events } = createCallRoomFixture();
    await post("/start", { call });
    await post("/signal", {
      callId: call.callId,
      actorUserId: "alice",
      kind: "offer",
      payload: { type: "offer", sdp: "v=0\r\n" }
    });
    expect(events.some((e) => e.userId === "bob" && e.body.type === "call.preoffer")).toBe(true);

    const declined = await post("/transition", {
      callId: call.callId,
      actorUserId: "bob",
      action: "decline"
    });
    expect(declined.status).toBe(200);

    // Caller receives zero callee SDP/ICE signals either over WS or GET /signals.
    expect(events.some((e) => e.userId === "alice" && (e.body.signals?.length > 0 || e.body.signal))).toBe(false);
    const alicePoll = await get(`/signals?callId=${call.callId}&viewerUserId=alice&after=0`);
    expect((await alicePoll.json()).signals).toEqual([]);
  });

  test("artificial-latency benchmark: single-flight cuts post-answer signaling-to-TURN time by >55% under 250 ms HTTP RTT", async () => {
    // Reproduces Egor's live Call #2 conditions:
    // ~250 ms HTTP RTT (~125 ms one-way), ~100 ms WS one-way, 70 ms SDP answer, 200 ms TURN relay allocation.
    const SIM_HTTP_ONE_WAY_MS = 125;
    const SIM_WS_ONE_WAY_MS = 100;
    const SIM_SDP_ANSWER_MS = 70;
    const SIM_TURN_ALLOC_MS = 200;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    const postWithRtt = async (fixture, url, body) => {
      await sleep(SIM_HTTP_ONE_WAY_MS);
      const res = await fixture.post(url, body);
      await sleep(SIM_HTTP_ONE_WAY_MS);
      return res;
    };

    // --- LEGACY FLOW (before fix): 3 sequential network hops + post-answer TURN gather ---
    const legacy = createCallRoomFixture({ wsOneWayDelayMs: SIM_WS_ONE_WAY_MS });
    await legacy.post("/start", { call: legacy.call });
    await legacy.post("/signal", {
      callId: legacy.call.callId,
      actorUserId: "alice",
      kind: "offer",
      payload: { type: "offer", sdp: "v=0\r\n" }
    });
    await sleep(SIM_WS_ONE_WAY_MS + 10);

    const legacyT0 = performance.now();
    // 1) Callee sends empty POST /answer and waits for full HTTP RTT to receive caller offer
    const legacyAnswerRes = await postWithRtt(legacy, "/transition", {
      callId: legacy.call.callId,
      actorUserId: "bob",
      action: "answer"
    });
    expect(legacyAnswerRes.status).toBe(200);
    // 2) Callee generates SDP answer
    await sleep(SIM_SDP_ANSWER_MS);
    // 3) Callee sends POST /signal(answer)
    const legacySdpUpload = postWithRtt(legacy, "/signal", {
      callId: legacy.call.callId,
      actorUserId: "bob",
      kind: "answer",
      payload: { type: "answer", sdp: "v=0\r\n" }
    });
    // 4) Callee starts TURN relay allocation AFTER setLocalDescription(answer), then sends POST /signals-batch(relay)
    const legacyRelayUpload = (async () => {
      await sleep(SIM_TURN_ALLOC_MS);
      await postWithRtt(legacy, "/signals-batch", {
        callId: legacy.call.callId,
        actorUserId: "bob",
        signals: [{ kind: "ice", payload: { candidate: "candidate:relay typ relay" } }]
      });
    })();
    await Promise.all([
      legacySdpUpload,
      legacyRelayUpload,
      legacy.waitForEvent("alice", (b) => b.type === "call.signal" && b.signal?.kind === "answer"),
      legacy.waitForEvent("alice", (b) => b.type === "call.signals" && b.signals?.some((s) => s.kind === "ice"))
    ]);
    const legacyCallerReadyMs = Math.round(performance.now() - legacyT0);

    // --- SINGLE-FLIGHT FLOW (after fix): pre-answer + TURN gathered while ringing -> 1 POST /answer ---
    const sf = createCallRoomFixture({ wsOneWayDelayMs: SIM_WS_ONE_WAY_MS });
    await sf.post("/start", { call: sf.call });
    await sf.post("/signal", {
      callId: sf.call.callId,
      actorUserId: "alice",
      kind: "offer",
      payload: { type: "offer", sdp: "v=0\r\n" }
    });
    // While phone is ringing, callee receives call.preoffer, strips candidates, runs createAnswer & TURN alloc in RAM.
    await sf.waitForEvent("bob", (b) => b.type === "call.preoffer" && b.signal?.kind === "offer");
    await sleep(SIM_SDP_ANSWER_MS + SIM_TURN_ALLOC_MS);

    // NOW user taps "Ответить"!
    const sfT0 = performance.now();
    const sfAnswerHttp = postWithRtt(sf, "/transition", {
      callId: sf.call.callId,
      actorUserId: "bob",
      action: "answer",
      signals: [
        { kind: "answer", payload: { type: "answer", sdp: "v=0\r\n" } },
        { kind: "ice", payload: { candidate: "candidate:relay typ relay" } }
      ]
    });
    // Caller receives call.answered WITH both SDP answer AND TURN relay candidate in a single WS push!
    const sfCallerEvt = await sf.waitForEvent(
      "alice",
      (b) => b.type === "call.answered" && Array.isArray(b.signals) && b.signals.length === 2
    );
    const sfCallerReadyMs = Math.round(sfCallerEvt.deliveredAt - sfT0);
    await sfAnswerHttp;

    // Legacy: ~250 (answer RTT) + 70 (SDP) + 200 (TURN) + 125 (relay req) + 100 (WS) ≈ 745-870 ms
    // Single-flight: ~125 (answer req) + 100 (WS) ≈ 225 ms!
    expect(legacyCallerReadyMs).toBeGreaterThan(600);
    expect(sfCallerReadyMs).toBeLessThan(350);
    expect(sfCallerReadyMs).toBeLessThan(legacyCallerReadyMs * 0.45);
  });
});
