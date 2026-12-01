import {logDiagnostic,logTraceEvent} from "./diagnostics-log.js";
import { isSlowNetwork } from "./api.js";
import { explainVoicePlaybackError } from "./voice-playback-diagnostics.js";
import { announce, getCurrentAccount } from "./ui.js";
import { effectiveVoicePositionMs, voiceSeekTargetMs } from "./voice-position.js";

const SPEED_KEY = "bulbam.voice.playbackRate";
const SPEEDS = [1, 1.5, 2];
const CACHE_LIMIT = 30;
const HEARTBEAT_MS = 5000;
const SLOW_HEARTBEAT_MS = 15000;
const LISTEN_GAP_MS = 1200;

const controllers = new Map();
let messageSequence = [];
let playbackRate = readPlaybackRate();
let previousAccountId = null;
let cleanupGeneration = 0;

export function setupVoicePlayer() {
  window.addEventListener("bulbam:account-changed", (event) => {
    const nextAccountId = event.detail?.account?.userId ?? null;
    if (!nextAccountId && previousAccountId) void caches.delete(cacheName(previousAccountId)).catch(() => undefined);
    previousAccountId = nextAccountId;
  });
  window.addEventListener("bulbam:media-play", (event) => {
    const sourceId = event.detail?.sourceId;
    for (const [id, candidate] of controllers.entries()) {
      if (id !== sourceId && !candidate.audio.paused) {
        try { candidate.audio.pause(); } catch {}
      }
    }
  });
}

export function setVoiceMessageSequence(messages) {
  messageSequence = messages.map((message) => ({ messageId: message.messageId, kind: message.kind }));
}

export function renderVoiceMessage(message, mine) {
  const existing = controllers.get(message.messageId);
  if (existing) {
    refreshController(existing, message, mine);
    return existing.root;
  }

  const voice = message.voice;
  const root = document.createElement("section");
  root.className = "voice-message";
  root.setAttribute("aria-label", `Голосовое сообщение, ${formatTime(voice.durationMs)}`);

  // Keep the actual media engine outside the message subtree. Messenger rerenders can
  // rebuild message cards without destroying a playing HTMLMediaElement on Safari.
  // Never eagerly set src / preload='metadata' for chat history items: on slow Edge
  // links that fires dozens of competing audio fetches the instant a chat opens.
  const audio = document.createElement("audio");
  audio.preload = "none";
  audio.hidden = true;
  audio.setAttribute("aria-hidden", "true");
  audio.tabIndex = -1;
  audio.dataset.voiceMessageId = message.messageId;
  document.body.append(audio);

  const actions = document.createElement("div");
  actions.className = "voice-actions";
  const play = button("Воспроизвести");
  play.setAttribute("aria-label", "Воспроизвести или поставить голосовое на паузу");
  const back = button("Назад на 15 секунд");
  const forward = button("Вперёд на 15 секунд");
  const speed = button(`${formatSpeed(playbackRate)} скорость`);

  const progress = document.createElement("input");
  progress.type = "range";
  progress.className = "voice-progress";
  progress.min = "0";
  progress.max = String(Math.max(0.1, voice.durationMs / 1000));
  progress.step = "0.1";
  progress.value = String(Math.min(Number(progress.max), (voice.progress?.resumeMs ?? 0) / 1000));
  progress.setAttribute("aria-label", "Положение голосового сообщения");

  const time = document.createElement("span");
  time.className = "voice-time";
  const initialPositionMs = voice.progress?.resumeMs ?? 0;
  time.textContent = `${formatTime(initialPositionMs)} из ${formatTime(voice.durationMs)}`;

  const listenStatus = document.createElement("span");
  listenStatus.className = "voice-listen-status";
  listenStatus.dataset.messageId = message.messageId;
  updateListenStatus(listenStatus, voice.progress, false, mine);

  actions.append(play, back, forward, speed);
  root.append(actions, progress, time, listenStatus);

  const controller = {
    message,
    mine,
    root,
    audio,
    play,
    speed,
    progress,
    time,
    listenStatus,
    heardRanges: mergeRanges([...(voice.progress?.heardRanges ?? [])]),
    lastMediaTimeMs: initialPositionMs,
    lastProgressSentAt: 0,
    progressInFlight: false,
    heartbeatTimer: null,
    remoteStaleTimer: null,
    remoteActiveUntil: 0,
    buffering: false,
    objectUrl: null,
    preparedSource: false,
    sourceAttached: false,
    pendingCleanupGeneration: 0,
    disposing: false
  };
  controllers.set(message.messageId, controller);

  play.addEventListener("click", () => void togglePlayback(controller));
  back.addEventListener("click", () => seekBy(controller, -15));
  forward.addEventListener("click", () => seekBy(controller, 15));
  speed.addEventListener("click", () => {
    playbackRate = nextSpeed(playbackRate);
    localStorage.setItem(SPEED_KEY, String(playbackRate));
    for (const candidate of controllers.values()) candidate.audio.playbackRate = playbackRate;
    for (const candidate of controllers.values()) {
      candidate.speed.textContent = `${formatSpeed(playbackRate)} скорость`;
    }
    announce(`Скорость голосовых ${formatSpeed(playbackRate)}.`);
  });
  progress.addEventListener("input", () => {
    const nextMs = Math.max(0, Number(progress.value) * 1000 || 0);
    try { audio.currentTime = nextMs / 1000; } catch {}
    controller.lastMediaTimeMs = nextMs;
    updateTime(controller);
  });
  progress.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      seekBy(controller, event.key === "ArrowLeft" ? -15 : 15);
    }
  });

  audio.playbackRate = playbackRate;
  audio.addEventListener("play", () => {
    logDiagnostic('Голосовые','воспроизведение началось');
    if (controller.disposing) return;
    window.dispatchEvent(new CustomEvent("bulbam:media-play", { detail: { sourceId: controller.message.messageId } }));
    play.textContent = "Пауза";
    startHeartbeat(controller);
    void prefetchNextVoice(controller.message.messageId);
  });
  audio.addEventListener("pause", () => {
    logDiagnostic('Голосовые','воспроизведение на паузе');
    play.textContent = "Воспроизвести";
    stopHeartbeat(controller);
    if (!controller.disposing) void sendProgress(controller, false, false);
  });
  audio.addEventListener("timeupdate", () => {
    if (controller.disposing) return;
    trackHeardRange(controller);
    updateTime(controller);
  });
  audio.addEventListener("seeking", () => {
    controller.lastMediaTimeMs = audio.currentTime * 1000;
  });
  audio.addEventListener("waiting", () => {
    logDiagnostic('Голосовые','ожидание данных для воспроизведения');
    if (controller.disposing) return;
    controller.buffering = true;
    announce("Буферизация голосового сообщения.");
  });
  audio.addEventListener("playing", () => {
    logDiagnostic('Голосовые','воспроизведение продолжено');
    if (controller.disposing) return;
    if (controller.buffering) announce("Воспроизведение голосового продолжено.");
    controller.buffering = false;
  });
  audio.addEventListener("ended", () => {
    logDiagnostic('Голосовые','воспроизведение завершено');
    if (!controller.disposing) void handleEnded(controller);
  });
  audio.addEventListener("error", () => {
    if (controller.disposing || !controller.sourceAttached) return;
    logTraceEvent('Ошибки','ошибка проигрывателя','',{status:Number(audio.error?.code)||0});
    stopHeartbeat(controller);
    const reason=explainVoicePlaybackError(audio.error?.code);
    // Cached data may be damaged or truncated. The next user tap retries
    // against the authoritative server, never deleting the original message.
    if (controller.objectUrl) {
      try { URL.revokeObjectURL(controller.objectUrl); } catch {}
      controller.objectUrl=null;
      controller.audio.src=controller.message.voice.localUrl || voiceUrl(controller.message);
      controller.preparedSource=true;
      controller.sourceAttached=true;
    }
    announce(reason);
  });

  return root;
}

function refreshController(controller, message, mine) {
  controller.pendingCleanupGeneration = 0;
  controller.message = message;
  controller.mine = mine;
  controller.root.setAttribute("aria-label", `Голосовое сообщение, ${formatTime(message.voice.durationMs)}`);
  controller.progress.max = String(Math.max(0.1, message.voice.durationMs / 1000));
  controller.speed.textContent = `${formatSpeed(playbackRate)} скорость`;
  controller.play.textContent = controller.audio.paused ? "Воспроизвести" : "Пауза";
  controller.heardRanges = mergeRanges([
    ...controller.heardRanges,
    ...(message.voice.progress?.heardRanges ?? [])
  ]);
  if (
    controller.audio.paused &&
    controller.audio.currentTime === 0 &&
    controller.lastMediaTimeMs === 0 &&
    message.voice.progress?.resumeMs > 0
  ) {
    controller.lastMediaTimeMs = message.voice.progress.resumeMs;
  }
  const active = controller.remoteActiveUntil > Date.now();
  updateListenStatus(controller.listenStatus, message.voice.progress, active, mine);
  updateTime(controller);
}

export function applyRemoteVoiceProgress(messageId, progress, active, staleAt) {
  const controller = controllers.get(messageId);
  if (!controller) return;
  controller.message.voice.progress = progress;
  controller.remoteActiveUntil = active && staleAt ? Number(staleAt) : 0;
  updateListenStatus(controller.listenStatus, progress, active, controller.mine);
  clearTimeout(controller.remoteStaleTimer);
  controller.remoteStaleTimer = null;
  if (active && staleAt) {
    controller.remoteStaleTimer = setTimeout(() => {
      controller.remoteActiveUntil = 0;
      updateListenStatus(controller.listenStatus, progress, false, controller.mine);
    }, Math.max(0, staleAt - Date.now()));
  }
}

export function captureVoicePlaybackState() {
  const states = [];
  for (const [messageId, controller] of controllers) {
    if (controller.audio.paused && controller.audio.currentTime === 0) continue;
    states.push({
      messageId,
      currentTime: controller.audio.currentTime,
      playing: !controller.audio.paused,
      playbackRate: controller.audio.playbackRate
    });
  }
  return states;
}

export async function restoreVoicePlaybackState(states) {
  for (const state of states) {
    const controller = controllers.get(state.messageId);
    if (!controller) continue;
    ensureAudioSource(controller);
    if (Math.abs(controller.audio.currentTime - state.currentTime) > 0.25) {
      try { controller.audio.currentTime = state.currentTime; } catch {}
    }
    controller.audio.playbackRate = state.playbackRate;
    if (state.playing && controller.audio.paused) {
      await controller.audio.play().catch(() => undefined);
    }
  }
}

export function resetVoicePlayers() {
  const generation = ++cleanupGeneration;
  for (const controller of controllers.values()) {
    controller.pendingCleanupGeneration = generation;
  }

  queueMicrotask(() => {
    for (const [messageId, controller] of controllers) {
      if (controller.pendingCleanupGeneration !== generation) continue;
      disposeController(controller);
      controllers.delete(messageId);
    }
  });
}

function disposeController(controller) {
  controller.disposing = true;
  stopHeartbeat(controller);
  clearTimeout(controller.remoteStaleTimer);
  controller.remoteStaleTimer = null;
  try { controller.audio.pause(); } catch {}
  controller.audio.remove();
  if (controller.objectUrl) URL.revokeObjectURL(controller.objectUrl);
}

function ensureAudioSource(controller) {
  if (controller.sourceAttached) return;
  controller.sourceAttached = true;
  controller.audio.preload = "auto";
  controller.audio.src = controller.objectUrl || controller.message.voice.localUrl || voiceUrl(controller.message);
}

async function togglePlayback(controller) {
  if (controller.audio.paused) {
    await prepareCachedSource(controller);
    ensureAudioSource(controller);
    await pauseOtherPlayers(controller.message.messageId);
    const startMs = effectiveVoicePositionMs(
      controller.audio.currentTime,
      controller.lastMediaTimeMs || controller.message.voice.progress?.resumeMs || 0
    );
    if (controller.audio.currentTime === 0 && startMs > 0) {
      try { controller.audio.currentTime = startMs / 1000; } catch {}
      controller.lastMediaTimeMs = startMs;
    }
    await controller.audio.play().catch((error) => announce(`Не удалось начать воспроизведение: ${error.message}`));
  } else {
    controller.audio.pause();
  }
}

async function prepareCachedSource(controller) {
  if (controller.preparedSource || controller.message.voice.localUrl || !window.caches) return;
  controller.preparedSource = true;
  const account = getCurrentAccount();
  if (!account) return;
  try {
    const cache = await caches.open(cacheName(account.userId));
    const cached = await cache.match(voiceUrl(controller.message));
    if (!cached) return;
    const blob = await cached.blob();
    controller.objectUrl = URL.createObjectURL(blob);
    const position = controller.audio.currentTime;
    controller.audio.preload = "auto";
    controller.audio.src = controller.objectUrl;
    controller.sourceAttached = true;
    controller.audio.currentTime = position;
  } catch {
    // Streaming remains available when Cache Storage is unavailable.
  }
}

async function pauseOtherPlayers(exceptMessageId) {
  for (const [messageId, controller] of controllers) {
    if (messageId !== exceptMessageId && !controller.audio.paused) controller.audio.pause();
  }
}

function seekBy(controller, seconds) {
  const nextMs = voiceSeekTargetMs(
    controller.audio.currentTime,
    controller.lastMediaTimeMs,
    seconds,
    controller.message.voice.durationMs
  );
  try { controller.audio.currentTime = nextMs / 1000; } catch {}
  controller.lastMediaTimeMs = nextMs;
  updateTime(controller);
  announce(`${seconds < 0 ? "Назад" : "Вперёд"} на 15 секунд. ${formatTime(nextMs)}.`);
}

function trackHeardRange(controller) {
  if (controller.audio.paused || controller.audio.seeking) {
    controller.lastMediaTimeMs = controller.audio.currentTime * 1000;
    return;
  }
  const currentMs = controller.audio.currentTime * 1000;
  const previousMs = controller.lastMediaTimeMs;
  const delta = currentMs - previousMs;
  if (delta > 0 && delta <= LISTEN_GAP_MS * controller.audio.playbackRate) {
    controller.heardRanges = mergeRanges([...controller.heardRanges, [previousMs, currentMs]]);
  }
  controller.lastMediaTimeMs = currentMs;
}

function updateTime(controller) {
  const positionMs = effectiveVoicePositionMs(controller.audio.currentTime, controller.lastMediaTimeMs);
  controller.progress.value = String(positionMs / 1000);
  controller.time.textContent = `${formatTime(positionMs)} из ${formatTime(controller.message.voice.durationMs)}`;
  controller.progress.setAttribute(
    "aria-valuetext",
    `${formatTime(positionMs)} из ${formatTime(controller.message.voice.durationMs)}`
  );
}

function startHeartbeat(controller) {
  stopHeartbeat(controller);
  void sendProgress(controller, true, false);
  const intervalMs = isSlowNetwork() ? SLOW_HEARTBEAT_MS : HEARTBEAT_MS;
  controller.heartbeatTimer = setInterval(() => void sendProgress(controller, true, false), intervalMs);
}

function stopHeartbeat(controller) {
  if (controller.heartbeatTimer) clearInterval(controller.heartbeatTimer);
  controller.heartbeatTimer = null;
}

async function sendProgress(controller, active, completed) {
  if (controller.mine || controller.message.localState) return;
  const now = Date.now();
  const minInterval = isSlowNetwork() ? SLOW_HEARTBEAT_MS : HEARTBEAT_MS;
  if (active && (controller.progressInFlight || now - controller.lastProgressSentAt < minInterval - 500)) return;
  controller.lastProgressSentAt = now;
  controller.progressInFlight = true;
  try {
    const response = await fetch(
      `/api/v1/chats/${controller.message.conversationId}/messages/${controller.message.messageId}/voice/progress`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { accept: "application/json", "content-type": "application/json" },
        body: JSON.stringify({
          heardRanges: controller.heardRanges.map(([start, end]) => [Math.round(start), Math.round(end)]),
          resumeMs: Math.round(controller.audio.currentTime * 1000),
          completed,
          active
        })
      }
    );
    if (!response.ok) return;
    const payload = await response.json();
    if (payload?.progress) {
      controller.message.voice.progress = payload.progress;
      controller.heardRanges = mergeRanges(payload.progress.heardRanges ?? controller.heardRanges);
    }
  } catch {
    // Playback remains usable offline; the next heartbeat carries the merged progress.
  } finally {
    controller.progressInFlight = false;
  }
}

async function handleEnded(controller) {
  stopHeartbeat(controller);
  trackHeardRange(controller);
  const listenedMs = totalRangeDuration(controller.heardRanges);
  const complete = listenedMs >= Math.max(0, controller.message.voice.durationMs - 1500);
  await sendProgress(controller, false, complete);
  void cacheVoice(controller.message);

  const index = messageSequence.findIndex((entry) => entry.messageId === controller.message.messageId);
  const next = messageSequence[index + 1];
  if (next?.kind !== "voice") return;
  const nextController = controllers.get(next.messageId);
  if (!nextController) return;
  await togglePlayback(nextController);
}

async function prefetchNextVoice(messageId) {
  if (isSlowNetwork()) return;
  const index = messageSequence.findIndex((entry) => entry.messageId === messageId);
  const next = messageSequence[index + 1];
  if (next?.kind !== "voice") return;
  const controller = controllers.get(next.messageId);
  if (!controller || controller.message.voice.localUrl) return;
  try {
    const response = await fetch(voiceUrl(controller.message), {
      credentials: "same-origin",
      headers: { range: "bytes=0-65535" }
    });
    if (response.ok || response.status === 206) await response.arrayBuffer();
  } catch {
    // Prefetch is optional and must never block current playback.
  }
}

async function cacheVoice(message) {
  // Never re-download the entire voice file a second time on 2G/EDGE right after playback.
  if (isSlowNetwork() || !window.caches || message.voice.localUrl) return;
  const account = getCurrentAccount();
  if (!account) return;
  try {
    const cache = await caches.open(cacheName(account.userId));
    const url = voiceUrl(message);
    if (!(await cache.match(url))) {
      const response = await fetch(url, { credentials: "same-origin" });
      if (response.ok) await cache.put(url, response.clone());
    }
    const keys = await cache.keys();
    while (keys.length > CACHE_LIMIT) {
      const oldest = keys.shift();
      if (oldest) await cache.delete(oldest);
    }
  } catch {
    // Device cache is an optimization; server-side voice media remains the source of truth.
  }
}

function updateListenStatus(element, progress, active, mine) {
  if (!mine) {
    element.textContent = "";
    element.hidden = true;
    return;
  }
  element.hidden = false;
  if (active) {
    element.textContent = "Сейчас слушает ваше голосовое";
    return;
  }
  if (progress?.completedAt) {
    element.textContent = "Прослушано полностью";
    return;
  }
  if (progress?.listenedMs > 0) {
    element.textContent = `Прослушано ${formatTime(progress.listenedMs)}`;
    return;
  }
  element.textContent = "Не прослушано";
}

function mergeRanges(ranges) {
  const normalized = ranges
    .map(([start, end]) => [Math.max(0, Number(start)), Math.max(0, Number(end))])
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);
  const merged = [];
  for (const range of normalized) {
    const last = merged[merged.length - 1];
    if (!last || range[0] > last[1] + 250) merged.push([...range]);
    else last[1] = Math.max(last[1], range[1]);
  }
  return merged.slice(0, 256);
}

function totalRangeDuration(ranges) {
  return mergeRanges(ranges).reduce((sum, [start, end]) => sum + Math.max(0, end - start), 0);
}

function voiceUrl(message) {
  return `/api/v1/chats/${message.conversationId}/messages/${message.messageId}/voice/audio`;
}

function cacheName(accountId) {
  return `bulbam-voice-cache-v1-${accountId}`;
}

function button(text) {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = text;
  return element;
}

function nextSpeed(current) {
  const index = SPEEDS.indexOf(current);
  return SPEEDS[(index + 1) % SPEEDS.length];
}

function readPlaybackRate() {
  const value = Number(localStorage.getItem(SPEED_KEY));
  return SPEEDS.includes(value) ? value : 1;
}

function formatSpeed(value) {
  return `${String(value).replace(".", ",")}×`;
}

function formatTime(ms) {
  const totalSeconds = Math.max(0, Math.floor(Number(ms) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours) return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}