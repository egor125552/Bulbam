// Pure SDP tuning for resilient Opus calls on poor and ultra-slow mobile networks.
// Enables in-band FEC for packet-loss resilience without ever enabling DTX
// (continuous audio comfort is preserved per user requirement).
// On slow/2G/GPRS links, raises Opus packetization (ptime=40/60 ms) to cut
// IP/UDP/SRTP/TURN header overhead by 50–67%, focuses speech on wideband 16 kHz
// SILK mode, and caps maxaveragebitrate from packet #1 (vital on Safari/WebKit).

export function tuneOpusSdp(sdp, profileId = "normal", options = {}) {
  if (typeof sdp !== "string" || !sdp.trim()) return sdp;

  const lineEnding = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);

  const opusPayloadTypes = new Set();
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/2)?$/i.exec(line.trim());
    if (match) opusPayloadTypes.add(match[1]);
  }
  if (!opusPayloadTypes.size) return sdp;

  const ultraSlow = Boolean(options?.ultraSlowNetwork);
  const slow = Boolean(options?.slowNetwork || ultraSlow);
  const explicitPtime = Number(options?.ptime);
  const explicitMaxPtime = Number(options?.maxptime);
  const explicitMaxAvgBitrate = Number(options?.maxAverageBitrate ?? options?.initialMaxBitrate);

  const ptimeMs = Number.isFinite(explicitPtime) && explicitPtime >= 10
    ? Math.max(10, Math.min(60, Math.round(explicitPtime)))
    : (ultraSlow ? 60 : (slow ? 40 : null));
  const maxPtimeMs = Number.isFinite(explicitMaxPtime) && explicitMaxPtime >= 20
    ? Math.max(20, Math.min(120, Math.round(explicitMaxPtime)))
    : (ptimeMs ? Math.max(60, ptimeMs) : null);

  const isMusic = profileId === "music";
  const isStudio = profileId === "studio";
  const desiredParams = new Map([
    ["minptime", slow ? "20" : "10"],
    ["useinbandfec", "1"],
    ["usedtx", "0"]
  ]);
  if (ultraSlow) {
    // At 6–12 kbps on GPRS / slow-2G, mono wideband SILK (16 kHz) dramatically
    // outperforms fullband/stereo and avoids robotic high-frequency starvation.
    desiredParams.set("stereo", "0");
    desiredParams.set("sprop-stereo", "0");
    desiredParams.set("maxplaybackrate", "16000");
    desiredParams.set("sprop-maxcapturerate", "16000");
  } else if (isMusic) {
    desiredParams.set("stereo", "1");
    desiredParams.set("sprop-stereo", "1");
    desiredParams.set("maxplaybackrate", "48000");
  } else if (isStudio) {
    desiredParams.set("stereo", "0");
    desiredParams.set("maxplaybackrate", "48000");
  } else {
    desiredParams.set("stereo", "0");
    desiredParams.set("sprop-stereo", "0");
    if (slow) {
      desiredParams.set("maxplaybackrate", "16000");
      desiredParams.set("sprop-maxcapturerate", "16000");
    }
  }

  const targetMaxAverageBitrate = Number.isFinite(explicitMaxAvgBitrate) && explicitMaxAvgBitrate > 0
    ? Math.max(6_000, Math.min(510_000, Math.round(explicitMaxAvgBitrate)))
    : (ultraSlow ? 12_000 : (slow ? (isMusic ? 32_000 : 20_000) : null));
  if (targetMaxAverageBitrate) {
    desiredParams.set("maxaveragebitrate", String(targetMaxAverageBitrate));
  }

  const seenFmtp = new Set();
  let updated = lines.map((line) => {
    const match = /^a=fmtp:(\d+)\s+(.*)$/i.exec(line);
    if (!match || !opusPayloadTypes.has(match[1])) return line;
    const pt = match[1];
    seenFmtp.add(pt);
    const params = parseFmtpParams(match[2]);
    for (const [key, value] of desiredParams) {
      params.set(key, value);
    }
    return `a=fmtp:${pt} ${formatFmtpParams(params)}`;
  });

  // If the browser omitted an a=fmtp line for Opus, insert one right after its rtpmap.
  if (seenFmtp.size < opusPayloadTypes.size) {
    const out = [];
    for (const line of updated) {
      out.push(line);
      const match = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/2)?$/i.exec(line.trim());
      if (match && opusPayloadTypes.has(match[1]) && !seenFmtp.has(match[1])) {
        seenFmtp.add(match[1]);
        out.push(`a=fmtp:${match[1]} ${formatFmtpParams(desiredParams)}`);
      }
    }
    updated = out;
  }

  if (ptimeMs) {
    updated = applyAudioPacketizationLines(updated, ptimeMs, maxPtimeMs);
  }

  return updated.join(lineEnding);
}

// Inspects an incoming remote SDP offer/answer to detect when the remote peer is
// on a slow/EDGE/2G link (high ptime >= 40ms or low Opus maxaveragebitrate <= 24 kbps).
// Lets a fast Wi-Fi/4G peer avoid flooding the remote peer's narrow EDGE downlink
// with 64-192 kbps from packet #1, while leaving normal Wi-Fi/4G calls 100% untouched.
export function parseRemoteOpusHints(sdp) {
  const empty = { slowPeer: false, ultraSlowPeer: false, ptimeMs: null, maxAverageBitrate: null };
  if (typeof sdp !== "string" || !sdp.trim()) return empty;

  const lines = sdp.split(/\r?\n/);
  const audioStart = lines.findIndex((line) => /^m=audio\b/i.test(line.trim()));
  if (audioStart === -1) return empty;
  let audioEnd = lines.length;
  for (let i = audioStart + 1; i < lines.length; i += 1) {
    if (/^m=/i.test(lines[i].trim())) {
      audioEnd = i;
      break;
    }
  }

  const opusPayloadTypes = new Set();
  let ptimeMs = null;
  for (let i = audioStart + 1; i < audioEnd; i += 1) {
    const trimmed = lines[i].trim();
    const rtpmap = /^a=rtpmap:(\d+)\s+opus\/48000(?:\/2)?$/i.exec(trimmed);
    if (rtpmap) opusPayloadTypes.add(rtpmap[1]);
    const ptimeMatch = /^a=ptime:(\d+)$/i.exec(trimmed);
    if (ptimeMatch) {
      const parsed = Number(ptimeMatch[1]);
      if (Number.isFinite(parsed) && parsed >= 10 && parsed <= 120) ptimeMs = parsed;
    }
  }

  let maxAverageBitrate = null;
  if (opusPayloadTypes.size) {
    for (let i = audioStart + 1; i < audioEnd; i += 1) {
      const trimmed = lines[i].trim();
      const fmtp = /^a=fmtp:(\d+)\s+(.*)$/i.exec(trimmed);
      if (!fmtp || !opusPayloadTypes.has(fmtp[1])) continue;
      const params = parseFmtpParams(fmtp[2]);
      const rawMaxAvg = Number(params.get("maxaveragebitrate"));
      if (Number.isFinite(rawMaxAvg) && rawMaxAvg >= 6_000 && rawMaxAvg <= 510_000) {
        maxAverageBitrate = maxAverageBitrate === null
          ? Math.round(rawMaxAvg)
          : Math.min(maxAverageBitrate, Math.round(rawMaxAvg));
      }
    }
  }

  const ultraSlowPeer = Boolean(
    (ptimeMs !== null && ptimeMs >= 60) ||
    (maxAverageBitrate !== null && maxAverageBitrate <= 12_000)
  );
  const slowPeer = Boolean(
    ultraSlowPeer ||
    (ptimeMs !== null && ptimeMs >= 40) ||
    (maxAverageBitrate !== null && maxAverageBitrate <= 24_000)
  );

  return { slowPeer, ultraSlowPeer, ptimeMs, maxAverageBitrate };
}

// Estimates real on-the-wire audio bitrate (Opus payload + IP/UDP/SRTP/TURN headers)
// to verify packetization gains on 2G/GPRS/EDGE networks.
export function estimateAudioWireBitrateBps({
  opusBitrateBps = 12_000,
  ptimeMs = 20,
  turnRelay = true,
  ipv6 = false
} = {}) {
  const safeOpus = Math.max(0, Number(opusBitrateBps) || 0);
  const safePtime = Math.max(10, Number(ptimeMs) || 20);
  const packetsPerSec = 1000 / safePtime;
  // IPv4 (20B) or IPv6 (40B) + UDP (8B) + RTP (12B) + SRTP HMAC tag (10B) + TURN ChannelData (4B)
  const headerBytes = (ipv6 ? 40 : 20) + 8 + 12 + 10 + (turnRelay ? 4 : 0);
  const headerBps = Math.round(packetsPerSec * headerBytes * 8);
  return {
    opusBitrateBps: Math.round(safeOpus),
    headerBps,
    totalWireBps: Math.round(safeOpus + headerBps),
    packetsPerSec: Number(packetsPerSec.toFixed(2))
  };
}

function applyAudioPacketizationLines(lines, ptimeMs, maxPtimeMs) {
  const audioStart = lines.findIndex((line) => /^m=audio\b/i.test(line));
  if (audioStart === -1) return lines;
  let audioEnd = lines.length;
  for (let i = audioStart + 1; i < lines.length; i += 1) {
    if (/^m=/i.test(lines[i])) {
      audioEnd = i;
      break;
    }
  }

  let hasPtime = false;
  let hasMaxPtime = false;
  let lastAudioFmtpIndex = audioStart;
  const out = [...lines];
  for (let i = audioStart + 1; i < audioEnd; i += 1) {
    const trimmed = out[i].trim();
    if (/^a=fmtp:/i.test(trimmed) || /^a=rtpmap:/i.test(trimmed)) {
      lastAudioFmtpIndex = i;
    } else if (/^a=ptime:/i.test(trimmed)) {
      out[i] = `a=ptime:${ptimeMs}`;
      hasPtime = true;
    } else if (/^a=maxptime:/i.test(trimmed) && maxPtimeMs) {
      out[i] = `a=maxptime:${maxPtimeMs}`;
      hasMaxPtime = true;
    }
  }

  const toInsert = [];
  if (!hasPtime) toInsert.push(`a=ptime:${ptimeMs}`);
  if (maxPtimeMs && !hasMaxPtime) toInsert.push(`a=maxptime:${maxPtimeMs}`);
  if (toInsert.length) {
    out.splice(lastAudioFmtpIndex + 1, 0, ...toInsert);
  }
  return out;
}

// Strips embedded ICE candidate lines from a caller pre-offer before the callee
// presses Answer so the callee's browser can prepare SDP answer and gather its
// own local STUN/TURN candidates without ever sending packets to the caller early.
export function stripSdpCandidates(sdp) {
  if (typeof sdp !== "string" || !sdp) return sdp;
  const lineEnding = sdp.includes("\r\n") ? "\r\n" : "\n";
  return sdp
    .split(/\r?\n/)
    .filter((line) => !/^a=(?:candidate:|end-of-candidates\b)/i.test(line))
    .join(lineEnding);
}

function parseFmtpParams(raw) {
  const map = new Map();
  for (const part of String(raw || "").split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) {
      map.set(trimmed.toLowerCase(), "");
    } else {
      const key = trimmed.slice(0, eq).trim().toLowerCase();
      const value = trimmed.slice(eq + 1).trim();
      if (key) map.set(key, value);
    }
  }
  return map;
}

function formatFmtpParams(map) {
  const parts = [];
  for (const [key, value] of map.entries()) {
    parts.push(value === "" ? key : `${key}=${value}`);
  }
  return parts.join(";");
}
