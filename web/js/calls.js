import { censorEnabled, makeCensoredStream, censorSession, rawCensorTrack } from "./profanity-censor.js";
import { prepareRingback, startRingback, stopRingback, resetRingbackAudio } from "./call-ringback.js";
import { prepareCallCues, playCallCue, stopCallCues, resetCallCueAudio } from "./call-cues.js";
import { startCallTrace, logCallEvent } from "./call-event-log.js";
import { callProfiler, formatCallProfileCompact } from "./call-profiler.js";
import { createCallConnectionWatchdog } from "./call-connection-watchdog.js";
import { createRecoveryGate } from "./call-recovery-gate.js";
import { createCallHeadsetControls } from "./call-headset-controls.js";
import { switchCallAudioProfile, mediaErrorCategory } from "./call-audio-switch.js";
import { logDiagnostic, diagnosticErrorName, logTraceEvent } from "./diagnostics-log.js";
import { createCallNetworkRestoration } from "./call-network-restoration.js";
import { matchesCallResponse, createRequestEpoch } from "./call-request-guards.js";
import { explainMicrophoneError } from "./microphone-permissions.js";
import { classifyIceCandidate } from "./call-recovery-utils.js";
import { describeCallDiagnostics, selectedCallRoute, formatCallDuration, turnAvailable, isTemporaryTurnOnly, setTemporaryTurnOnly, callIcePolicy } from "./call-monitor.js";
import { api, isSlowNetwork, isUltraSlowNetwork, reportSlowNetworkSignal, clearObservedWebRtcSlowNetwork } from "./api.js";
import { getCallSettings } from "./call-settings.js";
import {
  applySelectedAudioProfileToTrack,
  getSelectedAudioProfile,
  requestCallMicrophone,
  tuneAudioSender,
  updateAudioProfileStatus
} from "./audio-profiles.js";
import { subscribeRealtime, reconnectRealtime, realtimeConnected } from "./shared-realtime.js";
import { tuneOpusSdp, stripSdpCandidates, parseRemoteOpusHints } from "./call-sdp-tuning.js";
import { createIceCandidateBatcher } from "./call-signal-batcher.js";
import { computeCallPollingIntervals } from "./call-polling-policy.js";
import {
  initialBitrateForNetwork,
  stepAdaptiveBitrateWithStats,
  applyRemoteBitrateHint,
  markBitrateNetworkRecovered,
  stopAdaptiveBitrate,
  getAdaptiveBitrateSnapshot
} from "./call-bitrate-controller.js";
import {
  createJitterBufferController,
  applyJitterBufferTarget,
  formatJitterBufferLabel
} from "./call-jitter-controller.js";
import {
  shouldInitiateOffer,
  reconcileMeshPeers,
  formatParticipantCount,
  buildGroupCallBannerText,
  formatParticipantStatus
} from "./group-call-mesh.js";
import {
  createGroupCallPickerState,
  formatCallPickerCount,
  formatCallPickerSubmitLabel
} from "./group-call-picker.js";
import { translateText } from "./i18n.js";
import { announce, elements, getCurrentSession } from "./ui.js";

let account = null;
let groupCallPickerChat = null;
let groupCallPickerState = null;
let groupCallPickerRequestId = 0;
let currentCall = null;
let localStream = null;
let peerConnection = null;
let peerConnectionPromise = null;
let peerCreationEpoch = 0;
let remoteCandidates = [];
let processedSignalSequences = new Set();
let signalPollCursor = 0;
let signalPollTimer = null;
let statePollTimer = null;
let activeSignalPollMs = null;
let activeStatePollMs = null;
let ringTimeout = null;
let unsubscribeCallRealtime = null;
let answeredLocally = false;
let offerStarted = false;
let restartInFlight = false;
let recoveryPending = false;
let muted = false;
let iceServersPromise = null;
let lastIceServers = null;
let iceServersFetchedAt = 0;
let icePrefetchTimer = null;
let disconnectRecoveryTimer = null;
let recoveryWatchdogTimer = null;
let stableRecoveryResetTimer = null;
let lastBitrateHintSentAt = 0;
let recoveryAttempt = 0;
let qualityMonitorTimer = null;
let callTimerInterval = null;
let lastInboundAudioStats = null;
let lastSelectedCallRoute = null;
const jitterController = createJitterBufferController();
let audioConnectedOnce = false;
let networkRecoveryActive = false;
let lastConnectedAt = 0;
let watchdogExtended = false;
let callAbortController = null;
let callActivityActive = false;
let signalProcessingQueue = Promise.resolve();
let signalPollInFlight = false;
let signalPollRequestId = 0;
let statePollInFlight = false;
let statePollRequestId = 0;
const iceRequestEpoch = createRequestEpoch();
let localNegotiationId = null;
let remoteNegotiationId = null;
let remotePlaybackBlocked = false;
let relayCandidateSeen = false;
let headsetControls = null;
let pendingFastRecovery = null;
let profileSwitchEpoch = 0;
let profileSwitchQueue = Promise.resolve();
const groupPeers = new Map();
const activeGroupCallsByChat = new Map();
let selectedGroupChatId = null;
let localTrackRecovering = false;
let remoteAudioStopping = false;
let activeProfileSessionId = null;
let firstAudioProbeTimer = null;
let firstAudioProbeAttempts = 0;
let profileLoggedForSessionId = null;
let prewarmedIncoming = null;
let outgoingMicPending = false;
let missingRelayRecoveryTimer = null;
let callSessionGeneration = 0;
let lastInboundPacketAt = 0;
let lastTelemetryLoggedAt = 0;
let callTelemetrySummary = null;
let silentMediaStallTicks = 0;
let lastMediaStallRecoveryAt = 0;
let lastTransportActivitySnapshot = null;
let groupQualityMonitorTimer = null;
let remotePeerOpusHints = null;
let lastRelayActivityAt = 0;
let recoveryWatchdogExtendedForRelay = false;
let negotiationAbortController = null;
let callLastCongestedBitrateBps = null;
let lastStatePollAt = 0;
let lastOfferSentAt = 0;

function createFreshCallTelemetry() {
  return {
    startedAt: Date.now(),
    connectedAt: 0,
    minBitrate: Infinity,
    maxBitrate: 0,
    sumBitrate: 0,
    bitrateSamples: 0,
    bitrateChanges: 0,
    peakLossPct: 0,
    sumRttMs: 0,
    rttSamples: 0,
    peakBufferMs: 0,
    recoveries: 0,
    flushes: 0,
    route: ""
  };
}

function isAudioFlowingRecently() {
  return isPeerConnected() && lastInboundPacketAt > 0 && (Date.now() - lastInboundPacketAt) < 5_000;
}

function handleBitrateChangeEvent(evt) {
  if (!evt || !currentCall) return;
  const nextKbps = Math.round(Number(evt.nextBitrate || 0) / 1000);
  const minKbps = Math.round(Number(evt.floorBitrate || 0) / 1000);
  const maxKbps = Math.round(Number(evt.maxBitrate || 0) / 1000);
  if (callTelemetrySummary && nextKbps > 0) {
    callTelemetrySummary.minBitrate = Math.min(callTelemetrySummary.minBitrate, evt.nextBitrate);
    callTelemetrySummary.maxBitrate = Math.max(callTelemetrySummary.maxBitrate, evt.nextBitrate);
    if (!evt.initial) callTelemetrySummary.bitrateChanges += 1;
  }
  if (!evt.initial && Number.isFinite(evt.nextBitrate) && Number.isFinite(evt.previousBitrate) && evt.nextBitrate < evt.previousBitrate) {
    // Remember congested rate across mid-call PeerConnection rebuilds so a fast peer
    // never blasts 192 kbps back into a 66 kbps link right after experiencing bufferbloat.
    callLastCongestedBitrateBps = Math.max(16_000, Math.round(evt.nextBitrate));
  }
  if (!evt.applied && evt.errorName) {
    logCallEvent("автобитрейт ошибка", `${nextKbps} кбит/с, ${evt.errorName}`);
    return;
  }
  if (evt.initial) {
    const netLabel = isSlowNetwork() ? "медленная сеть" : "обычная сеть";
    logCallEvent(
      "автобитрейт",
      `старт ${nextKbps} кбит/с (мин ${minKbps}, макс ${maxKbps}, ${evt.profileId}, ${netLabel})`
    );
    return;
  }
  const prevKbps = Math.round(Number(evt.previousBitrate || 0) / 1000);
  const parts = [];
  if (evt.effectiveLoss !== null && Number.isFinite(evt.effectiveLoss)) {
    parts.push(`потери ${Math.round(evt.effectiveLoss * 100)}%`);
  }
  if (evt.rttMs !== null && Number.isFinite(evt.rttMs)) {
    parts.push(`RTT ${evt.rttMs} мс`);
  }
  if (evt.bweKbps !== null && Number.isFinite(evt.bweKbps)) {
    parts.push(`BWE ${evt.bweKbps}`);
  }
  if (evt.actualSentKbps !== null && Number.isFinite(evt.actualSentKbps)) {
    parts.push(`факт ${evt.actualSentKbps}`);
  }
  if (!parts.length && evt.reason) parts.push(evt.reason);
  parts.push(evt.profileId || "normal");
  logCallEvent("автобитрейт", `${prevKbps} -> ${nextKbps} кбит/с (${parts.join(", ")})`);
}

function logCallTelemetrySummary() {
  const s = callTelemetrySummary;
  if (!s) return;
  callTelemetrySummary = null;
  if (!s.connectedAt && s.bitrateSamples === 0 && s.recoveries === 0) return;
  const durationSec = s.connectedAt > 0
    ? Math.max(0, Math.round((Date.now() - s.connectedAt) / 1000))
    : 0;
  const parts = [`длит ${durationSec} с`];
  if (s.bitrateSamples > 0 && Number.isFinite(s.minBitrate) && s.maxBitrate > 0) {
    const minK = Math.round(s.minBitrate / 1000);
    const avgK = Math.round((s.sumBitrate / s.bitrateSamples) / 1000);
    const maxK = Math.round(s.maxBitrate / 1000);
    parts.push(`битрейт ${minK}/${avgK}/${maxK} кбит/с`);
    parts.push(`смен ${s.bitrateChanges}`);
  }
  if (s.peakLossPct > 0) parts.push(`макс потери ${Math.round(s.peakLossPct)}%`);
  if (s.rttSamples > 0) parts.push(`ср RTT ${Math.round(s.sumRttMs / s.rttSamples)} мс`);
  if (s.peakBufferMs > 0) parts.push(`буфер пик ${Math.round(s.peakBufferMs)} мс`);
  if (s.flushes > 0) parts.push(`сбросов ${s.flushes}`);
  parts.push(`восст ${s.recoveries}`);
  if (s.route) parts.push(s.route);
  logCallEvent("итог звонка", parts.join(", "));
}

function setCallActivityFlag(active) {
  const next = Boolean(active);
  if (callActivityActive === next) return;
  callActivityActive = next;
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.dataset.bulbamCallActive = next ? "true" : "false";
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("bulbam:call-activity-changed", { detail: { active: next } }));
  }
}

function ensureCallAbortSignal() {
  if (typeof AbortController === "undefined") return undefined;
  if (!callAbortController || callAbortController.signal.aborted) {
    callAbortController = new AbortController();
  }
  return callAbortController.signal;
}

function ensureNegotiationAbortSignal() {
  if (typeof AbortController === "undefined") return ensureCallAbortSignal();
  if (!negotiationAbortController || negotiationAbortController.signal.aborted) {
    negotiationAbortController = new AbortController();
  }
  return negotiationAbortController.signal;
}

function abortNegotiationRequests() {
  if (negotiationAbortController) {
    try { negotiationAbortController.abort(); } catch {}
    negotiationAbortController = null;
  }
}

function abortCallRequests() {
  abortNegotiationRequests();
  if (callAbortController) {
    try { callAbortController.abort(); } catch {}
    callAbortController = null;
  }
}

function isRelayCandidateSignal(item) {
  const text = item?.payload?.candidate;
  return typeof text === "string" && /\btyp relay\b/.test(text);
}

function shouldDelaySlowLocalCandidate(item) {
  if (!isEitherPeerSlow()) return false;
  // When either peer is on a slow/EDGE/66k link, coalesce host & srflx into one
  // compact HTTP POST until TURN relay arrives or the batcher window closes.
  return !isRelayCandidateSignal(item);
}

function iceCandidatePriority(item) {
  const text = item?.payload?.candidate;
  if (typeof text !== "string") return 0;
  if (/\btyp relay\b/.test(text)) return 3;
  if (/\btyp srflx\b/.test(text)) return 2;
  if (/\btyp prflx\b/.test(text)) return 1;
  return 0;
}

function handleWebRtcNetworkHealth(health) {
  if (!health?.severity) return;
  const wasSlow = isSlowNetwork();
  if (health.severity === "healthy") {
    clearObservedWebRtcSlowNetwork();
    callLastCongestedBitrateBps = null;
  } else {
    reportSlowNetworkSignal({ severity: health.severity });
  }
  if (wasSlow !== isSlowNetwork()) {
    syncCallPollingCadence();
  }
}

function hasFreshTurnCache(maxAgeMs = 480_000) {
  return Boolean(
    lastIceServers &&
    (Date.now() - iceServersFetchedAt) < maxAgeMs &&
    turnAvailable(lastIceServers)
  );
}

function isGroupCall(call = currentCall) {
  return call?.kind === "group";
}

function isAnyRemoteAudioBlocked() {
  if (remotePlaybackBlocked) return true;
  for (const entry of groupPeers.values()) {
    if (entry.remotePlaybackBlocked) return true;
  }
  return false;
}

function ensureRemoteAudioPlaying() {
  if (!currentCall || remoteAudioStopping) return;
  const players = [];
  if (elements.callRemoteAudio?.srcObject) players.push(elements.callRemoteAudio);
  for (const entry of groupPeers.values()) {
    if (entry.audioEl?.srcObject) players.push(entry.audioEl);
  }
  for (const player of players) {
    if (player.paused && typeof player.play === "function") {
      void Promise.resolve().then(() => player.play()).catch(() => {});
    }
  }
}

const networkRestoration = createCallNetworkRestoration(({ reason, freshNetwork }) => {
  if (freshNetwork) recoveryGate.reset();
  if (!currentCall || currentCall.status !== "accepted" || recoveryPending) return;
  if (!getCallSettings().autoRecovery) {
    elements.callResumeButton.hidden = false;
    elements.callResumeButton.textContent = "Восстановить звук";
    setCallStatus("Сеть изменилась. Автовосстановление выключено — нажмите «Восстановить звук».");
    return;
  }
  networkRecoveryActive = true;
  logCallEvent("восстановление", freshNetwork ? "сеть вернулась" : "маршрут изменился");
  if (isGroupCall(currentCall)) {
    void recoverAllGroupPeers(reason, freshNetwork);
    return;
  }
  initialConnectionWatchdog.disarm();
  clearTimeout(recoveryWatchdogTimer);
  recoveryWatchdogTimer = null;
  const desired = { hard: freshNetwork || recoveryAttempt > 0, reason, force: Boolean(freshNetwork) };
  if (restartInFlight) {
    pendingFastRecovery = { ...desired, callId: currentCall.callId };
    return;
  }
  void recoverCallConnection(desired);
});

function onNetworkAvailable(reason) {
  if (navigator.onLine === false) return;
  networkRestoration.available(reason, {
    active: currentCall?.status === "accepted" && !recoveryPending,
    connected: isPeerConnected() && !networkRecoveryActive
  });
}

const DISCONNECT_RECOVERY_GRACE_MS = 2_500;
const SLOW_DISCONNECT_RECOVERY_GRACE_MS = 3_000;
// Mobile ICE/TURN negotiation may take longer after a radio handover,
// while still recovering quickly without dead 24s stalls.
const RECOVERY_WATCHDOG_MS = 12_000;
const SLOW_RECOVERY_WATCHDOG_MS = 18_000;
const RELAY_IN_PROGRESS_WATCHDOG_GRACE_MS = 5_000;
const QUALITY_SAMPLE_MS = 1_000;
const FALLBACK_ICE_SERVERS = [{ urls: ["stun:stun.cloudflare.com:3478"] }];
const ICE_CANDIDATE_POOL_SIZE = 4;
const ICE_CACHE_TTL_MS = 600_000;
const iceBatcher = createIceCandidateBatcher({
  flush: flushIceCandidateBatch,
  windowMs: () => (isEitherPeerSlow() ? 240 : 120),
  maxBatch: 16,
  immediateFirst: true,
  shouldDelayFirst: shouldDelaySlowLocalCandidate,
  isUrgent: isRelayCandidateSignal,
  urgentOncePerEpoch: true,
  prioritize: iceCandidatePriority
});
const recoveryGate = createRecoveryGate();
const INITIAL_CONNECTION_WATCHDOG_MS = 5_500;
const SLOW_INITIAL_CONNECTION_WATCHDOG_MS = 16_000;
const INITIAL_CONNECTION_GRACE_MS = 4_000;
const SLOW_INITIAL_CONNECTION_GRACE_MS = 10_000;
const MISSING_RELAY_RECOVERY_MS = 2_500;
const SLOW_MISSING_RELAY_RECOVERY_MS = 8_000;

function isEitherPeerSlow() {
  return isSlowNetwork() || Boolean(remotePeerOpusHints?.slowPeer) || callLastCongestedBitrateBps !== null;
}

function effectiveInitialWatchdogMs() {
  return isEitherPeerSlow() ? SLOW_INITIAL_CONNECTION_WATCHDOG_MS : INITIAL_CONNECTION_WATCHDOG_MS;
}

function effectiveInitialGraceMs() {
  return isEitherPeerSlow() ? SLOW_INITIAL_CONNECTION_GRACE_MS : INITIAL_CONNECTION_GRACE_MS;
}

function effectiveRecoveryWatchdogMs() {
  // Give progressive breathing room across retries so a congested 66 kbps peer
  // has time to deliver its SDP answer + TURN relay instead of getting torn down
  // in an endless 10-second rebuild storm.
  if (recoveryAttempt >= 3) return 24_000;
  if (recoveryAttempt >= 2) return SLOW_RECOVERY_WATCHDOG_MS;
  return isEitherPeerSlow() ? 16_000 : RECOVERY_WATCHDOG_MS;
}

function effectiveDisconnectGraceMs() {
  return isSlowNetwork() ? SLOW_DISCONNECT_RECOVERY_GRACE_MS : DISCONNECT_RECOVERY_GRACE_MS;
}

function effectiveMissingRelayMs() {
  return isSlowNetwork() ? SLOW_MISSING_RELAY_RECOVERY_MS : MISSING_RELAY_RECOVERY_MS;
}

function effectiveRecoveryCooldownMs({ terminalFailure = false } = {}) {
  if (terminalFailure) return isSlowNetwork() ? 4_500 : 3_500;
  return isSlowNetwork() ? 14_000 : 9_000;
}

const initialConnectionWatchdog = createCallConnectionWatchdog((callId) => {
  if (currentCall?.callId !== callId || currentCall.status !== "accepted" || isPeerConnected()) return;
  if (!getCallSettings().autoRecovery) {
    elements.callResumeButton.hidden = false;
    elements.callResumeButton.textContent = "Восстановить звук";
    setCallStatus("Соединение не установилось. Автовосстановление выключено — нажмите «Восстановить звук».");
    return;
  }
  const slow = isSlowNetwork();
  const baseSec = slow ? "16 s" : "5.5 s";
  const graceMs = effectiveInitialGraceMs();
  const totalSec = slow ? "26 s" : "9.5 s";
  // On slow mobile links, TURN relay gathering or an in-flight offer may still be
  // progressing. Give a grace extension before restarting ICE.
  if (!watchdogExtended && (peerConnection?.iceGatheringState === "gathering" || restartInFlight || slow)) {
    watchdogExtended = true;
    logCallEvent("ожидание подключения", slow ? "медленная сеть, жду ICE" : "сбор ICE ещё идёт");
    const sessionGen = callSessionGeneration;
    setTimeout(() => {
      if (sessionGen !== callSessionGeneration) return;
      if (currentCall?.callId !== callId || currentCall.status !== "accepted" || isPeerConnected()) return;
      if (!getCallSettings().autoRecovery) return;
      logCallEvent("таймер подключения истёк", totalSec);
      setCallStatus("Соединение зависло. Автоматически восстанавливаю аудио…");
      void recoverCallConnection({ hard: false, reason: "initial-connection-timeout" });
    }, graceMs);
    return;
  }
  logCallEvent("таймер подключения истёк", baseSec);
  if (isTemporaryTurnOnly() && !relayCandidateSeen) {
    logCallEvent("TURN не дал relay", `нет кандидата за ${baseSec}`);
    setCallStatus("TURN не отвечает в этой сети. Переподключаюсь через запасной TLS-маршрут…");
  } else {
    setCallStatus("Соединение зависло. Автоматически восстанавливаю аудио…");
  }
  void recoverCallConnection({ hard: false, reason: "initial-connection-timeout" });
}, INITIAL_CONNECTION_WATCHDOG_MS);

let callAudioNeedsRefresh = false;
function markCallAudioInterrupted() { callAudioNeedsRefresh = true; }
function restoreCallAudioOnReturn() {
  if (!callAudioNeedsRefresh || document.visibilityState !== "visible") return;
  callAudioNeedsRefresh = false;
  // Safari may claim an AudioContext is still running after iOS interrupted output.
  // Recreate local feedback only, never disturb live WebRTC media.
  resetCallCueAudio();
  const wasRinging = currentCall?.status === "ringing" && currentCall.direction === "outgoing";
  resetRingbackAudio();
  if (wasRinging) startRingback();
}

export function setupCalls() {
  window.addEventListener("pagehide", markCallAudioInterrupted);
  window.addEventListener("pageshow", restoreCallAudioOnReturn);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") markCallAudioInterrupted();
    else restoreCallAudioOnReturn();
  });
  headsetControls = createCallHeadsetControls(navigator, {
    onMute: (next) => setMuted(next),
    onHangup: () => { if (currentCall) void endCall(); },
    onMediaKey: () => ensureRemoteAudioPlaying()
  });
  // Pressing headset Play/Pause on iOS/Safari can pause the active <audio> tag.
  // Keep remote voice playing whenever the call is still active.
  elements.callRemoteAudio?.addEventListener?.("pause", () => {
    if (!currentCall || remoteAudioStopping || !elements.callRemoteAudio?.srcObject) return;
    void Promise.resolve().then(() => elements.callRemoteAudio.play()).catch(() => {});
  });
  window.addEventListener("bulbam:call-settings-changed", (event) => {
    const settings = event.detail?.settings ?? getCallSettings();
    const profileId = getSelectedAudioProfile().id;
    const senderEntries = [];
    const primarySender = peerConnection?.getSenders?.().find((candidate) => candidate.track?.kind === "audio");
    if (primarySender) senderEntries.push({ sender: primarySender, stateKey: peerConnection, remote: remotePeerOpusHints });
    for (const entry of groupPeers.values()) {
      const s = entry.pc?.getSenders?.().find((candidate) => candidate.track?.kind === "audio");
      if (s) senderEntries.push({ sender: s, stateKey: entry.pc, remote: null });
    }
    for (const { sender, stateKey, remote } of senderEntries) {
      void tuneAudioSender(sender, profileId, {
        stateKey,
        preserveCurrent: true,
        remoteSlowPeer: Boolean(remote?.slowPeer),
        remoteMaxBitrate: remote?.maxAverageBitrate ?? null,
        enabled: settings.smartAutoBitrate
      });
    }
    if (!settings.autoDelayDrain && peerConnection && jitterController.mode === "drain") {
      applyJitterBufferToPeer(peerConnection, jitterController.reset());
    }
  });
  elements.callStartButton.addEventListener("click", () => {
    prepareRingback();
    prepareCallCues();
    void startCall();
  });
  elements.groupCallJoinButton?.addEventListener("click", () => {
    prepareCallCues();
    void joinActiveGroupCallFromBanner();
  });
  elements.callAnswerButton.addEventListener("click", () => { prepareCallCues(); void answerCall(); });
  elements.callDeclineButton.addEventListener("click", () => { prepareCallCues(); void declineCall(); });
  elements.callResumeButton.addEventListener("click", () => void resumeRecoveredCall());
  elements.callHandoffButton.addEventListener("click", () => void handoffCall());
  document.querySelector("#call-discover")?.addEventListener("click",()=>void discoverActiveCall());
  elements.callEndButton.addEventListener("click", () => { prepareCallCues(); void endCall(); });
  elements.callEndAllButton?.addEventListener("click", () => { prepareCallCues(); void endCall({ endForAll: true }); });
  const routeChoice=document.querySelector("#turn-route-preference");
  if(routeChoice){
    routeChoice.value=isTemporaryTurnOnly()?"relay":"auto";
    routeChoice.addEventListener("change",async()=>{
      const turnOnly=routeChoice.value==="relay";
      if(turnOnly){
        routeChoice.disabled=true;
        try{
          const servers=await getIceServers({refresh:true});
          if(!turnAvailable(servers)){
            routeChoice.value="auto";
            setTemporaryTurnOnly(false);
            const status=document.querySelector("#turn-route-availability");
            if(status)status.textContent="TURN не выдан сервером. Оставлен автоматический режим.";
            announce("TURN не выдан сервером. Оставлен автоматический режим.");
            return;
          }
        }finally{routeChoice.disabled=false;}
      }
      if(!setTemporaryTurnOnly(turnOnly)){
        routeChoice.value=isTemporaryTurnOnly()?"relay":"auto";
        announce("Не удалось сохранить временный режим TURN.");
        return;
      }
      const status=document.querySelector("#turn-route-availability");
      if(status)status.textContent=turnOnly
        ?"TURN включён для следующих звонков.":"Автоматический выбор STUN/TURN включён.";
      announce(turnOnly
        ?"TURN включён для следующих звонков.":"Автоматический выбор STUN/TURN включён.");
    });
  }
  elements.callMuteButton.addEventListener("click", toggleMute);
  elements.callMinimizeButton.addEventListener("click", minimizeCall);
  elements.callExpandButton.addEventListener("click", expandCall);
  elements.callDismissButton.addEventListener("click", dismissFinishedCall);
  elements.groupCallPickerSelectAllButton?.addEventListener("click", () => {
    if (!groupCallPickerState) return;
    groupCallPickerState.toggleAll();
    renderGroupCallPicker();
  });
  elements.groupCallPickerCancelButton?.addEventListener("click", () => {
    closeGroupCallPicker({ restoreFocus: true });
  });
  elements.groupCallPickerDialog?.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeGroupCallPicker({ restoreFocus: true });
  });
  elements.groupCallPickerSubmitButton?.addEventListener("click", () => {
    if (!groupCallPickerChat || !groupCallPickerState) return;
    const snap = groupCallPickerState.snapshot();
    if (!snap.canCall) return;
    const targetChat = groupCallPickerChat;
    const invitedUserIds = [...snap.selectedIds];
    closeGroupCallPicker({ restoreFocus: false });
    prepareRingback();
    prepareCallCues();
    void executeStartCall(targetChat, { invitedUserIds });
  });

  const observer = new MutationObserver(syncCallButton);
  observer.observe(elements.conversationPeer, { childList: true, characterData: true, subtree: true });
  observer.observe(elements.messageForm, { attributes: true, attributeFilter: ["hidden"] });

  window.addEventListener("bulbam:account-changed", (event) => {
    void switchAccount(event.detail?.account ?? null);
  });
  window.addEventListener("bulbam:chat-changed", (event) => {
    const chat = event.detail?.chat ?? null;
    selectedGroupChatId = chat?.kind === "group" ? chat.conversationId : null;
    renderGroupCallBanner();
    syncCallButton();
    if (selectedGroupChatId && account) {
      void refreshActiveGroupCallForChat(selectedGroupChatId);
    }
  });
  window.addEventListener("bulbam:audio-profile-changed", () => {
    void applyAudioProfileDuringCall();
  });
  window.addEventListener("offline", () => {
    if (!currentCall || currentCall.status !== "accepted" || recoveryPending) return;
    networkRestoration.offline();
    networkRecoveryActive = true;
    if (isGroupCall(currentCall)) {
      for (const entry of groupPeers.values()) raiseJitterBufferForNetworkStress(entry.pc, "severe");
    } else {
      raiseJitterBufferForNetworkStress(peerConnection, "severe");
    }
    setCallStatus("Сеть недоступна. Сохраняю звонок и жду восстановления подключения…");
  });
  window.addEventListener("online", () => onNetworkAvailable("online"));
  window.addEventListener("pageshow", () => onNetworkAvailable("page-returned"));
  window.addEventListener("focus", () => {
    // Plain desktop Alt+Tab or window focus while WebRTC is actively checking/connecting
    // must not tear down an in-progress ICE handshake into a hard PeerConnection rebuild.
    const activelyNegotiating = peerConnection &&
      (peerConnection.connectionState === "connecting" || peerConnection.iceConnectionState === "checking");
    if (document.visibilityState === "visible" && activelyNegotiating) return;
    onNetworkAvailable("page-returned");
  });
  // NetworkInformation is optional in Safari; the ICE watchdog covers devices
  // where the browser never emits a network-change notification.
  try {
    navigator.connection?.addEventListener?.("change", () => onNetworkAvailable("connection-change"));
  } catch {}

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    clearCallNotifications(currentCall?.callId || "");
    if (account && !realtimeConnected()) reconnectRealtime({ resetBackoff: true });
    // A backgrounded iPhone may miss the remote hang-up WebSocket event.
    // Reconcile server state when returning, but avoid burning 66 kbps uplink on
    // desktop Alt+Tab when WebSocket + media are already live and recently polled.
    const skipRedundantPoll = isPeerConnected() && realtimeConnected() && (Date.now() - lastStatePollAt) < 10_000;
    if (currentCall && !skipRedundantPoll) void pollCallState();
    onNetworkAvailable("page-returned");
  });

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => {
      if (event.data?.type === "bulbam.call-push") {
        void handleVisibleCallPush(event.data.data ?? {});
      }
    });
  }
}

async function switchAccount(nextAccount) {
  if (currentCall) { logCallEvent("смена аккаунта"); cleanupMedia(); }
  account = nextAccount;
  currentCall = null;
  activeGroupCallsByChat.clear();
  selectedGroupChatId = null;
  resetCallRuntime();
  closeCallRealtime();
  renderIdle();
  renderGroupCallBanner();
  syncCallButton();
  if (!account) return;
  connectCallRealtime();
  scheduleBackgroundIcePrefetch();
  await restoreCallFromUrl();
}

function scheduleBackgroundIcePrefetch() {
  clearTimeout(icePrefetchTimer);
  icePrefetchTimer = null;
  if (!account || lastIceServers) return;
  icePrefetchTimer = setTimeout(() => {
    icePrefetchTimer = null;
    if (!account || currentCall || lastIceServers) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    void prefetchIceServers();
  }, isSlowNetwork() ? 4_500 : 1_500);
}

async function handleVisibleCallPush(data) {
  if (!account || currentCall) return;
  const callId = typeof data?.callId === "string" ? data.callId : "";
  const conversationId = typeof data?.conversationId === "string" ? data.conversationId : "";
  if (!callId || !conversationId) return;

  try {
    const result = await api(
      `/api/v1/chats/${encodeURIComponent(conversationId)}/calls/${encodeURIComponent(callId)}`
    );
    if (!result.call || currentCall) return;
    currentCall = result.call;
    answeredLocally = false;
    offerStarted = false;

    if (currentCall.direction === "incoming" && currentCall.status === "ringing") {
      recoveryPending = false;
      showIncoming(currentCall);
      void prefetchIceServers();
      startStatePolling();
      announce(`Входящий звонок от ${currentCall.peer.displayName}.`);
      return;
    }

    if (currentCall.status === "ringing" || currentCall.status === "accepted") {
      recoveryPending = true;
      showRecoveredCall("Активный звонок найден. Нажмите «Восстановить звук».");
      startStatePolling();
    } else {
      currentCall = null;
    }
  } catch {
    // Realtime may already have delivered the event or the short-lived call may have ended.
  }
}

function closeGroupCallPicker({ restoreFocus = false } = {}) {
  groupCallPickerRequestId += 1;
  groupCallPickerChat = null;
  groupCallPickerState = null;
  if (elements.groupCallPickerDialog?.open) {
    elements.groupCallPickerDialog.close();
  }
  if (restoreFocus && !elements.callStartButton.hidden && !elements.callStartButton.disabled) {
    elements.callStartButton.focus();
  }
}

function renderGroupCallPicker() {
  if (!groupCallPickerState) return;
  const snap = groupCallPickerState.snapshot();
  if (elements.groupCallPickerCount) {
    elements.groupCallPickerCount.textContent = translateText(formatCallPickerCount(snap.selectedCount));
  }
  if (elements.groupCallPickerSelectAllButton) {
    elements.groupCallPickerSelectAllButton.hidden = snap.candidates.length < 2;
    elements.groupCallPickerSelectAllButton.textContent = translateText(
      snap.allSelected ? "Снять выбор" : "Выбрать всех"
    );
  }
  if (elements.groupCallPickerSubmitButton) {
    elements.groupCallPickerSubmitButton.hidden = !snap.canCall;
    elements.groupCallPickerSubmitButton.textContent = translateText(
      formatCallPickerSubmitLabel(snap.selectedCount)
    );
  }
  if (!elements.groupCallPickerList) return;
  elements.groupCallPickerList.replaceChildren();
  if (snap.candidates.length === 0) {
    if (elements.groupCallPickerStatus) {
      elements.groupCallPickerStatus.textContent = translateText("В группе пока нет других участников для звонка.");
    }
    return;
  }
  if (elements.groupCallPickerStatus) {
    elements.groupCallPickerStatus.textContent = "";
  }
  for (const member of snap.candidates) {
    const selected = groupCallPickerState.isSelected(member.userId);
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "group-user-choice";
    button.setAttribute("aria-pressed", selected ? "true" : "false");

    const nameSpan = document.createElement("span");
    nameSpan.dataset.userContent = "true";
    nameSpan.textContent = member.username
      ? `${member.displayName} (@${member.username})`
      : member.displayName;

    const badge = document.createElement("span");
    badge.className = "group-call-picker-badge";
    badge.textContent = translateText(selected ? "Выбран" : "Не выбран");

    button.append(nameSpan, badge);
    button.addEventListener("click", () => {
      if (!groupCallPickerState) return;
      groupCallPickerState.toggle(member.userId);
      renderGroupCallPicker();
    });
    li.append(button);
    elements.groupCallPickerList.append(li);
  }
}

async function openGroupCallPicker(chat) {
  if (!elements.groupCallPickerDialog) {
    await executeStartCall(chat);
    return;
  }
  const requestId = ++groupCallPickerRequestId;
  groupCallPickerChat = chat;
  groupCallPickerState = createGroupCallPickerState([], account?.userId ?? null);

  if (elements.groupCallPickerTitle) {
    elements.groupCallPickerTitle.textContent = translateText("Кому позвонить?");
  }
  if (elements.groupCallPickerCount) {
    elements.groupCallPickerCount.textContent = translateText(formatCallPickerCount(0));
  }
  if (elements.groupCallPickerSelectAllButton) {
    elements.groupCallPickerSelectAllButton.hidden = true;
  }
  if (elements.groupCallPickerSubmitButton) {
    elements.groupCallPickerSubmitButton.hidden = true;
    elements.groupCallPickerSubmitButton.textContent = translateText("Позвонить");
  }
  if (elements.groupCallPickerList) {
    elements.groupCallPickerList.replaceChildren();
  }
  if (elements.groupCallPickerStatus) {
    elements.groupCallPickerStatus.textContent = translateText("Загружаем участников группы…");
  }

  if (!elements.groupCallPickerDialog.open) {
    elements.groupCallPickerDialog.showModal();
  }
  elements.groupCallPickerTitle?.focus();

  try {
    const result = await api(`/api/v1/chats/${encodeURIComponent(chat.conversationId)}/members`);
    if (requestId !== groupCallPickerRequestId || !groupCallPickerState) return;
    groupCallPickerState.setMembers(result.members ?? []);
    renderGroupCallPicker();
    if (groupCallPickerState.snapshot().candidates.length === 0) {
      announce("В группе пока нет других участников для звонка.");
    }
  } catch (error) {
    if (requestId !== groupCallPickerRequestId) return;
    if (elements.groupCallPickerStatus) {
      elements.groupCallPickerStatus.textContent = translateText("Не удалось загрузить список участников.");
    }
    announce(`Не удалось загрузить список участников: ${error.message}`);
  }
}

async function startCall() {
  if (!account || currentCall) return;
  const chat = await selectedChatFromUi();
  if (!chat) {
    announce("Сначала откройте чат.");
    return;
  }
  if (chat.kind === "group") {
    const existingGroupCall = activeGroupCallsByChat.get(chat.conversationId);
    if (existingGroupCall?.callId) {
      selectedGroupChatId = chat.conversationId;
      await joinActiveGroupCallFromBanner();
      return;
    }
    await openGroupCallPicker(chat);
    return;
  }
  await executeStartCall(chat);
}

async function executeStartCall(chat, { invitedUserIds = null } = {}) {
  if (!account || currentCall || !chat) return;
  elements.callStartButton.disabled = true;
  activeProfileSessionId = callProfiler.start("outgoing", { kind: chat.kind === "group" ? "group" : "direct" });
  const profileSessionId = activeProfileSessionId;
  const isDirectCall = chat.kind !== "group";
  let acquiredMic = null;
  let createdCall = null;
  try {
    // Fetch short-lived TURN credentials while the user grants microphone
    // access and (for direct calls) while POST /calls creates the room in parallel.
    // On iOS/Safari CoreAudio takes ~1000 ms; overlapping it with POST /calls cuts
    // a full second off time-to-ring.
    void prefetchIceServers();
    logCallEvent("запрос микрофона");
    callProfiler.mark("mic_start", profileSessionId);
    const micPromise = requestMicrophone().then((stream) => {
      acquiredMic = stream;
      callProfiler.mark("mic_ready", profileSessionId);
      logCallEvent("микрофон доступен");
      return stream;
    });
    const init = Array.isArray(invitedUserIds) && invitedUserIds.length > 0
      ? { method: "POST", body: JSON.stringify({ invitedUserIds }) }
      : { method: "POST" };

    if (isDirectCall) {
      outgoingMicPending = true;
      callProfiler.mark("call_create_start", profileSessionId);
      let createRes;
      try {
        createRes = await api(`/api/v1/chats/${encodeURIComponent(chat.conversationId)}/calls`, init);
      } catch (createError) {
        outgoingMicPending = false;
        void micPromise.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
        throw createError;
      }
      callProfiler.mark("call_create_done", profileSessionId);
      createdCall = createRes.call;
      const startingCallId = createdCall.callId;
      const endEndpoint = `/api/v1/chats/${encodeURIComponent(createdCall.conversationId)}/calls/${encodeURIComponent(startingCallId)}/end`;

      if (acquiredMic) {
        outgoingMicPending = false;
        localStream = acquiredMic;
      }
      currentCall = createdCall;
      offerStarted = false;
      recoveryPending = false;
      answeredLocally = false;
      startCallTrace("outgoing");
      showOutgoing(currentCall);
      startRingback();
      // Do NOT stall SDP pre-offer and TURN gathering behind slow iOS CoreAudio
      // microphone startup (~1000-1600 ms): start WebRTC pre-offer immediately and
      // attach the microphone track via replaceTrack as soon as getUserMedia resolves.
      void prewarmOutgoingPeerConnection({ allowDeferredMic: !localStream });
      startCallPolling();
      ringTimeout = setTimeout(() => void timeoutRinging(), 60_000);
      announce(`Звоним ${currentCall.peer.displayName}. Режим звука: ${getSelectedAudioProfile().label}.`);

      void micPromise.then((stream) => {
        outgoingMicPending = false;
        if (currentCall?.callId !== startingCallId) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        if (localStream !== stream) localStream = stream;
        const attachJob = signalProcessingQueue.then(async () => {
          if (currentCall?.callId !== startingCallId || !peerConnection) return;
          await attachLocalStreamToPeerConnection(peerConnection, stream, profileSessionId);
        });
        signalProcessingQueue = attachJob.then(() => {}, () => {});
      }).catch((micError) => {
        outgoingMicPending = false;
        if (currentCall?.callId !== startingCallId) return;
        callProfiler.setMeta({ status: "failed" }, profileSessionId);
        void deliverCallTermination(endEndpoint);
        finishCall(`Не удалось начать звонок: ${friendlyMediaError(micError)}`);
        announce(`Не удалось начать звонок: ${friendlyMediaError(micError)}`);
      });
      return;
    } else {
      localStream = await micPromise;
      callProfiler.mark("call_create_start", profileSessionId);
      const result = await api(`/api/v1/chats/${encodeURIComponent(chat.conversationId)}/calls`, init);
      callProfiler.mark("call_create_done", profileSessionId);
      currentCall = result.call;
    }

    offerStarted = false;
    recoveryPending = false;
    if (isGroupCall(currentCall)) {
      answeredLocally = true;
      startCallTrace("outgoing");
      playCallCue("connected");
      rememberActiveGroupCall(currentCall);
      showConnectedControls(groupCallStatusText());
      renderCallParticipants();
      await syncGroupPeers();
      startCallPolling();
      renderGroupCallBanner();
      const groupName = currentCall.groupTitle || currentCall.peer?.displayName || "Группа";
      const total = currentCall.participants?.length ?? 1;
      announce(total > 1
        ? `Вы присоединились к групповому звонку «${groupName}». Участников: ${total}.`
        : `Групповой звонок «${groupName}» запущен. Режим звука: ${getSelectedAudioProfile().label}.`);
      return;
    }
    answeredLocally = false;
    startCallTrace("outgoing");
    showOutgoing(currentCall);
    startRingback();
    void prewarmOutgoingPeerConnection();
    startCallPolling();
    ringTimeout = setTimeout(() => void timeoutRinging(), 60_000);
    announce(`Звоним ${currentCall.peer.displayName}. Режим звука: ${getSelectedAudioProfile().label}.`);
  } catch (error) {
    callProfiler.setMeta({ status: "failed" }, profileSessionId);
    stopLocalStream();
    announce(`Не удалось начать звонок: ${friendlyMediaError(error)}`);
  } finally {
    elements.callStartButton.disabled = false;
    syncCallButton();
  }
}

async function joinActiveGroupCallFromBanner() {
  if (!account || currentCall || !selectedGroupChatId) return;
  const active = activeGroupCallsByChat.get(selectedGroupChatId);
  if (!active?.callId) return;
  const joinButton = elements.groupCallJoinButton;
  if (joinButton) joinButton.disabled = true;
  try {
    void prefetchIceServers();
    logCallEvent("запрос микрофона");
    localStream = await requestMicrophone();
    logCallEvent("микрофон доступен");
    const result = await api(
      `/api/v1/chats/${encodeURIComponent(selectedGroupChatId)}/calls/${encodeURIComponent(active.callId)}/join`,
      { method: "POST" }
    );
    currentCall = result.call;
    answeredLocally = true;
    offerStarted = false;
    recoveryPending = false;
    startCallTrace("incoming");
    playCallCue("answered");
    rememberActiveGroupCall(currentCall);
    showConnectedControls(groupCallStatusText());
    renderCallParticipants();
    await syncGroupPeers();
    startCallPolling();
    renderGroupCallBanner();
    const groupName = currentCall.groupTitle || currentCall.peer?.displayName || "Группа";
    announce(`Вы присоединились к групповому звонку «${groupName}». Режим звука: ${getSelectedAudioProfile().label}.`);
  } catch (error) {
    stopLocalStream();
    announce(`Не удалось присоединиться к групповому звонку: ${friendlyMediaError(error)}`);
  } finally {
    if (joinButton) joinButton.disabled = false;
    syncCallButton();
  }
}

async function answerCall() {
  if (!account || !currentCall) return;
  if (isGroupCall(currentCall)) {
    if (currentCall.joined) return;
    const answeringCallId = currentCall.callId;
    elements.callAnswerButton.disabled = true;
    answeredLocally = true;
    try {
      void prefetchIceServers();
      logCallEvent("запрос микрофона");
      const microphone = await requestMicrophone();
      if (currentCall?.callId !== answeringCallId) {
        microphone.getTracks().forEach((track) => track.stop());
        return;
      }
      localStream = microphone;
      logCallEvent("микрофон доступен");
      const joined = await api(callPath("/join"), { method: "POST" });
      if (currentCall?.callId !== answeringCallId) return;
      logCallEvent("звонок принят");
      clearCallNotifications(answeringCallId);
      playCallCue("answered");
      currentCall = joined.call;
      recoveryPending = false;
      rememberActiveGroupCall(currentCall);
      showConnectedControls(groupCallStatusText());
      renderCallParticipants();
      await syncGroupPeers();
      startCallPolling();
      renderGroupCallBanner();
      const groupName = currentCall.groupTitle || currentCall.peer?.displayName || "Группа";
      announce(`Вы присоединились к групповому звонку «${groupName}». Режим звука: ${getSelectedAudioProfile().label}.`);
    } catch (error) {
      if (currentCall?.callId !== answeringCallId) return;
      answeredLocally = false;
      cleanupGroupPeers();
      stopLocalStream();
      elements.callAnswerButton.hidden = false;
      elements.callDeclineButton.hidden = false;
      setCallStatus(`Не удалось присоединиться: ${friendlyMediaError(error)}`);
      announce(`Не удалось присоединиться: ${friendlyMediaError(error)}`);
    } finally {
      elements.callAnswerButton.disabled = false;
    }
    return;
  }
  if (currentCall.status !== "ringing" || currentCall.direction !== "incoming") return;
  const answeringCallId = currentCall.callId;
  const answerEndpoint = callPath("/answer");
  const endEndpoint = callPath("/end");
  elements.callAnswerButton.disabled = true;
  answeredLocally = true;
  setCallActivityFlag(true);
  activeProfileSessionId = callProfiler.start("incoming", { kind: "direct" });
  const profileSessionId = activeProfileSessionId;
  let acquiredMic = null;
  let serverAccepted = false;
  let answerFlowFailed = false;
  try {
    // Launch microphone capture immediately at +0 ms; WebRTC NEVER waits for it.
    logCallEvent("запрос микрофона");
    callProfiler.mark("mic_start", profileSessionId);
    const micPromise = requestMicrophone().then((stream) => {
      acquiredMic = stream;
      callProfiler.mark("mic_ready", profileSessionId);
      logCallEvent("микрофон доступен");
      return stream;
    });

    // If a pre-answer is mid-flight during ringing, give it a brief cap (250 ms)
    // so we can send SDP answer + pre-gathered TURN candidates inside ONE POST /answer.
    if (prewarmedIncoming?.callId === answeringCallId && prewarmedIncoming.preparePromise) {
      await Promise.race([
        prewarmedIncoming.preparePromise.catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 250))
      ]);
      if (currentCall?.callId !== answeringCallId) {
        answerFlowFailed = true;
        void micPromise.then((stream) => stream.getTracks().forEach((t) => t.stop())).catch(() => {});
        return;
      }
    }

    // Guard against stale/broken TURN prewarm: if ICE already finished gathering
    // without a single TURN relay candidate while TURN servers were configured,
    // discard the prewarmed peer and refresh TURN credentials cleanly.
    const prewarmMissingRelay = Boolean(
      prewarmedIncoming &&
      prewarmedIncoming.pc?.iceGatheringState === "complete" &&
      turnAvailable(prewarmedIncoming.iceServers) &&
      !prewarmedIncoming.relayCandidateSeen
    );
    if (prewarmMissingRelay) {
      logCallEvent("TURN не дал relay", "сброс предпрогрева");
      disposePrewarmedIncoming();
    }

    const readyPrewarm = prewarmedIncoming?.callId === answeringCallId &&
      prewarmedIncoming.pc &&
      prewarmedIncoming.localAnswerPayload &&
      prewarmedIncoming.pc.signalingState === "stable"
      ? prewarmedIncoming
      : null;

    if (readyPrewarm) {
      // SINGLE-FLIGHT FAST PATH:
      // 1. Promote pre-warmed PeerConnection immediately at +0 ms.
      // 2. Inject Caller's buffered ICE/TURN candidates immediately (ICE starts at +1 ms!).
      // 3. Send SDP answer + pre-gathered local host/srflx/TURN candidates inside ONE POST /answer.
      prewarmedIncoming = null;
      readyPrewarm.promoted = true;
      const pc = readyPrewarm.pc;
      peerConnection = pc;
      remoteNegotiationId = readyPrewarm.negotiationId;
      relayCandidateSeen = readyPrewarm.relayCandidateSeen;
      setCallRouteAvailability(readyPrewarm.iceServers);
      callProfiler.mark("pc_create_start", profileSessionId);
      callProfiler.mark("pc_created", profileSessionId);
      if (readyPrewarm.firstLocalIceType) {
        callProfiler.mark("first_local_ice", profileSessionId, { meta: readyPrewarm.firstLocalIceType });
        callProfiler.setMeta({ firstLocalIceType: readyPrewarm.firstLocalIceType }, profileSessionId);
      }
      if (readyPrewarm.relayCandidateSeen) {
        callProfiler.mark("first_local_relay", profileSessionId);
      }
      bindPeerConnectionListeners(pc, readyPrewarm.discoveredCandidateTypes, profileSessionId);

      // Attach held remote stream inside the Answer click gesture so Safari never blocks playback.
      if (readyPrewarm.remoteStream) {
        callProfiler.mark("remote_track", profileSessionId);
        elements.callRemoteAudio.srcObject = readyPrewarm.remoteStream;
        applyJitterBufferTarget(readyPrewarm.remoteReceiver, jitterController.targetMs);
        void Promise.resolve().then(() => elements.callRemoteAudio.play()).then(() => {
          if (peerConnection !== pc) return;
          remotePlaybackBlocked = false;
          if (!recoveryPending) elements.callResumeButton.hidden = true;
        }).catch(() => {
          if (peerConnection !== pc) return;
          remotePlaybackBlocked = true;
          logCallEvent("воспроизведение заблокировано", "нужно нажать включить звук");
          elements.callResumeButton.hidden = false;
          elements.callResumeButton.textContent = "Включить звук";
          setCallStatus("Соединение есть, но Safari заблокировал воспроизведение. Нажмите «Включить звук».");
        });
      }

      if (readyPrewarm.remoteOfferSignal?.sequence) {
        processedSignalSequences.add(readyPrewarm.remoteOfferSignal.sequence);
        signalPollCursor = Math.max(signalPollCursor, Number(readyPrewarm.remoteOfferSignal.sequence) || 0);
      }
      for (const iceSig of readyPrewarm.remoteIceSignals) {
        if (iceSig?.sequence) {
          processedSignalSequences.add(iceSig.sequence);
          signalPollCursor = Math.max(signalPollCursor, Number(iceSig.sequence) || 0);
        }
        if (iceSig?.payload) {
          callProfiler.mark("first_remote_ice", profileSessionId);
          if (/\btyp relay\b/.test(iceSig.payload.candidate ?? "")) {
            callProfiler.mark("first_remote_relay", profileSessionId);
          }
          remoteCandidates.push(iceSig.payload);
        }
      }
      callProfiler.mark("offer_received", profileSessionId);
      callProfiler.mark("offer_remote_set", profileSessionId);
      callProfiler.mark("answer_create_start", profileSessionId);
      callProfiler.mark("answer_local_set", profileSessionId);

      // Kick off remote ICE injection immediately so connectivity checks overlap POST /answer!
      void flushRemoteCandidates();

      const bundledSignals = [
        { kind: "answer", payload: readyPrewarm.localAnswerPayload },
        ...readyPrewarm.localIcePayloads.slice(0, 30).map((payload) => ({ kind: "ice", payload }))
      ];
      readyPrewarm.localIcePayloads = [];

      // Wire deferred mic attachment in parallel.
      if (acquiredMic) {
        localStream = acquiredMic;
        void attachLocalStreamToPeerConnection(pc, acquiredMic, profileSessionId);
      }
      void micPromise.then((stream) => {
        if (answerFlowFailed || currentCall?.callId !== answeringCallId) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        if (localStream !== stream) localStream = stream;
        const attachJob = signalProcessingQueue.then(async () => {
          if (answerFlowFailed || currentCall?.callId !== answeringCallId || !peerConnection) return;
          await attachLocalStreamToPeerConnection(peerConnection, stream, profileSessionId);
        });
        signalProcessingQueue = attachJob.then(() => {}, () => {});
      }).catch((micError) => {
        if (answerFlowFailed || currentCall?.callId !== answeringCallId) return;
        answerFlowFailed = true;
        callProfiler.setMeta({ status: "failed" }, profileSessionId);
        if (serverAccepted) void deliverCallTermination(endEndpoint);
        answeredLocally = false;
        cleanupPeerConnection();
        stopLocalStream();
        elements.callAnswerButton.hidden = false;
        elements.callDeclineButton.hidden = false;
        setCallStatus(`Не удалось ответить: ${friendlyMediaError(micError)}`);
        announce(`Не удалось ответить: ${friendlyMediaError(micError)}`);
      });

      callProfiler.mark("answer_http_start", profileSessionId);
      callProfiler.mark("answer_send_start", profileSessionId);
      const serverResponse = await api(answerEndpoint, {
        method: "POST",
        body: JSON.stringify({ signals: bundledSignals }),
        signal: ensureCallAbortSignal()
      });
      serverAccepted = true;
      callProfiler.mark("answer_http_done", profileSessionId);
      callProfiler.mark("answer_sent", profileSessionId);

      if (currentCall?.callId !== answeringCallId || answerFlowFailed) {
        if (acquiredMic) acquiredMic.getTracks().forEach((track) => track.stop());
        return;
      }

      logCallEvent("звонок принят");
      logCallEvent("SDP ответ", "отправлен");
      clearCallNotifications(answeringCallId);
      playCallCue("answered");
      currentCall = serverResponse.call;
      recoveryPending = false;
      const alreadyConnected = isPeerConnected(pc);
      showConnectedControls(alreadyConnected
        ? (remotePlaybackBlocked
          ? "Браузер заблокировал воспроизведение. Нажмите «Включить звук»."
          : `Разговор идёт. Режим: ${getSelectedAudioProfile().label}.`)
        : "Соединяем звонок…");
      if (alreadyConnected && !audioConnectedOnce) {
        handlePeerConnectionState(pc);
      }

      // Process any extra caller ICE candidates that arrived after call.preoffer.
      const extraSignals = Array.isArray(serverResponse.signals) ? serverResponse.signals : [];
      for (const signal of extraSignals) {
        if (currentCall?.callId !== answeringCallId || recoveryPending || answerFlowFailed) break;
        if (processedSignalSequences.has(signal.sequence)) continue;
        const processed = await enqueueSignal(signal);
        if (processed) {
          signalPollCursor = Math.max(signalPollCursor, Number(signal.sequence) || 0);
        }
      }
      // Flush any late local ICE candidates gathered while POST /answer was in flight.
      void iceBatcher.flushNow();
      syncCallPollingCadence({ immediateSignals: false, immediateState: false });
      announce(`Вы ответили ${currentCall.peer.displayName}. Режим звука: ${getSelectedAudioProfile().label}.`);
      return;
    }

    // FALLBACK PATH (e.g. user tapped Answer before caller's pre-offer arrived):
    const icePromise = getIceServers().catch(() => lastIceServers ?? FALLBACK_ICE_SERVERS);
    const sendAnswerRequest = async () => {
      callProfiler.mark("answer_http_start", profileSessionId);
      const response = await api(answerEndpoint, { method: "POST", signal: ensureCallAbortSignal() });
      callProfiler.mark("answer_http_done", profileSessionId);
      serverAccepted = true;
      return response;
    };
    const [iceResult, serverAnswer] = await Promise.allSettled([
      icePromise,
      sendAnswerRequest()
    ]);

    if (currentCall?.callId !== answeringCallId) {
      answerFlowFailed = true;
      void micPromise.then((stream) => {
        stream.getTracks().forEach((track) => track.stop());
      }).catch(() => {});
      return;
    }
    if (serverAnswer.status === "rejected") {
      answerFlowFailed = true;
      void micPromise.then((stream) => {
        stream.getTracks().forEach((track) => track.stop());
      }).catch(() => {});
      throw serverAnswer.reason;
    }

    if (acquiredMic) {
      localStream = acquiredMic;
    }
    const resolvedIceServers = iceResult.status === "fulfilled" ? iceResult.value : null;
    logCallEvent("звонок принят");
    clearCallNotifications(answeringCallId);
    playCallCue("answered");
    currentCall = serverAnswer.value.call;
    recoveryPending = false;

    // Attach deferred microphone track as soon as getUserMedia resolves (or cleanly
    // abort the call if the user denies microphone permission). Serialize through
    // signalProcessingQueue so track attachment never races setRemoteDescription/createAnswer.
    void micPromise.then((stream) => {
      if (answerFlowFailed || currentCall?.callId !== answeringCallId) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      if (localStream !== stream) {
        localStream = stream;
      }
      const attachJob = signalProcessingQueue.then(async () => {
        if (answerFlowFailed || currentCall?.callId !== answeringCallId || !peerConnection) return;
        await attachLocalStreamToPeerConnection(peerConnection, stream, profileSessionId);
      });
      signalProcessingQueue = attachJob.then(() => {}, () => {});
    }).catch((micError) => {
      if (answerFlowFailed || currentCall?.callId !== answeringCallId) return;
      answerFlowFailed = true;
      callProfiler.setMeta({ status: "failed" }, profileSessionId);
      if (serverAccepted) void deliverCallTermination(endEndpoint);
      answeredLocally = false;
      cleanupPeerConnection();
      stopLocalStream();
      elements.callAnswerButton.hidden = false;
      elements.callDeclineButton.hidden = false;
      setCallStatus(`Не удалось ответить: ${friendlyMediaError(micError)}`);
      announce(`Не удалось ответить: ${friendlyMediaError(micError)}`);
    });

    let pc = null;
    try {
      pc = await ensurePeerConnection({
        iceServers: resolvedIceServers,
        allowDeferredMic: !localStream
      });
    } catch {
      if (currentCall?.callId !== answeringCallId) return;
      showConnectedControls("Ответ отправлен. Подключаю резервный аудиомаршрут…");
      startCallPolling();
      void recoverCallConnection({ hard: true, reason: "initial-peer-creation" });
      return;
    }
    if (currentCall?.callId !== answeringCallId || pc !== peerConnection) return;

    // If the mic finished resolving while ensurePeerConnection was in flight, attach it now.
    if (localStream) {
      await attachLocalStreamToPeerConnection(pc, localStream, profileSessionId);
    }

    const alreadyConnectedFallback = isPeerConnected(pc);
    showConnectedControls(alreadyConnectedFallback
      ? (remotePlaybackBlocked
        ? "Браузер заблокировал воспроизведение. Нажмите «Включить звук»."
        : `Разговор идёт. Режим: ${getSelectedAudioProfile().label}.`)
      : "Соединяем звонок…");
    if (alreadyConnectedFallback && !audioConnectedOnce) {
      handlePeerConnectionState(pc);
    }
    const piggybackedSignals = Array.isArray(serverAnswer.value.signals) ? serverAnswer.value.signals : [];
    let hasPreOffer = false;
    for (const signal of piggybackedSignals) {
      if (signal?.kind === "offer") hasPreOffer = true;
    }
    if (piggybackedSignals.length) {
      for (const signal of piggybackedSignals) {
        if (currentCall?.callId !== answeringCallId || recoveryPending || answerFlowFailed) break;
        const processed = await enqueueSignal(signal);
        if (processed) {
          signalPollCursor = Math.max(signalPollCursor, Number(signal.sequence) || 0);
        }
      }
    }
    // If the caller's pre-offer already arrived inside POST /answer, skip the
    // redundant immediate GET /signals burst and keep normal safety polling.
    syncCallPollingCadence({ immediateSignals: !hasPreOffer, immediateState: false });
    announce(`Вы ответили ${currentCall.peer.displayName}. Режим звука: ${getSelectedAudioProfile().label}.`);
  } catch (error) {
    answerFlowFailed = true;
    if (currentCall?.callId !== answeringCallId) return;
    callProfiler.setMeta({ status: "failed" }, profileSessionId);
    answeredLocally = false;
    cleanupPeerConnection();
    stopLocalStream();
    elements.callAnswerButton.hidden = false;
    elements.callDeclineButton.hidden = false;
    setCallStatus(`Не удалось ответить: ${friendlyMediaError(error)}`);
    announce(`Не удалось ответить: ${friendlyMediaError(error)}`);
  } finally {
    elements.callAnswerButton.disabled = false;
  }
}

async function resumeRecoveredCall() {
  if (!account || !currentCall) return;
  // iOS/Safari can establish WebRTC while rejecting the autoplay promise.
  // This action must run play() directly in a real click gesture and MUST NOT
  // close or renegotiate an already-connected peer connection.
  if (isGroupCall(currentCall) && isAnyRemoteAudioBlocked()) {
    let anyStillBlocked = false;
    for (const entry of groupPeers.values()) {
      if (entry.remotePlaybackBlocked && entry.audioEl?.srcObject) {
        try {
          await entry.audioEl.play();
          entry.remotePlaybackBlocked = false;
        } catch {
          anyStillBlocked = true;
        }
      }
    }
    if (!anyStillBlocked) {
      elements.callResumeButton.hidden = true;
      announce("Звук звонка включён.");
      setCallStatus(groupCallStatusText());
    } else {
      setCallStatus("Браузер не разрешил воспроизвести звук. Попробуйте нажать ещё раз.");
    }
    return;
  }
  if (remotePlaybackBlocked && elements.callRemoteAudio.srcObject) {
    const player = elements.callRemoteAudio;
    try {
      await player.play();
      remotePlaybackBlocked = false;
      elements.callResumeButton.hidden = true;
      announce("Звук звонка включён.");
      setCallStatus("Аудио воспроизводится. Разговор продолжается.");
    } catch (error) {
      setCallStatus("Браузер не разрешил воспроизвести звук: " + friendlyMediaError(error));
    }
    return;
  }
  if (!recoveryPending) return;
  elements.callResumeButton.disabled = true;
  try {
    if (!localStream) localStream = await requestMicrophone();
    await prepareRecoveryCursor();
    if (isGroupCall(currentCall)) {
      cleanupGroupPeers();
      recoveryPending = false;
      showConnectedControls("Восстанавливаю групповой звонок…");
      renderCallParticipants();
      await syncGroupPeers({ forceRenegotiate: true });
      startCallPolling();
      announce(`Звук группового звонка «${currentCall.groupTitle || currentCall.peer?.displayName || "Группа"}» восстанавливается.`);
      return;
    }
    cleanupPeerConnection();
    remoteCandidates = [];
    offerStarted = false;
    recoveryPending = false;

    if (currentCall.status === "accepted") {
      showConnectedControls("Восстанавливаю аудиосоединение…");
      startCallPolling();
      clearAutomaticRecoveryTimers();
      recoveryAttempt = 2;
      networkRecoveryActive = true;
      if (currentCall.direction === "outgoing") {
        const restored = await restartOffer({ rebuild: true, refreshIce: true });
        if (!restored) throw new Error("не удалось перестроить аудиосоединение");
      } else {
        await sendSignal("resume", { reason: "client-reconnect", mode: "rebuild" });
      }
      armRecoveryWatchdog();
    } else if (currentCall.status === "ringing" && currentCall.direction === "outgoing") {
      showOutgoing(currentCall);
      startCallPolling();
    } else {
      showIncoming(currentCall);
      startStatePolling();
    }

    announce(`Звук звонка с ${currentCall.peer.displayName} восстанавливается.`);
  } catch (error) {
    recoveryPending = true;
    showRecoveredCall(`Не удалось восстановить звук: ${friendlyMediaError(error)}`);
    announce(`Не удалось восстановить звук: ${friendlyMediaError(error)}`);
  } finally {
    elements.callResumeButton.disabled = false;
  }
}

async function discoverActiveCall() {
  try{
    const result=await api("/api/v1/calls/active");
    if(!result.call || result.call.status!=="accepted") {
      announce("На ваших устройствах нет активного разговора.");
      return;
    }
    if(currentCall?.callId===result.call.callId && !recoveryPending){
      announce("Звонок уже работает на этом устройстве.");
      return;
    }
    if(currentCall && currentCall.callId!==result.call.callId){
      announce("Сначала завершите или закройте предыдущий звонок.");
      return;
    }
    currentCall=result.call;
    recoveryPending=true;
    showRecoveredCall("Активный звонок найден. Можно перенести его на это устройство.");
    announce("Активный звонок найден. Выберите перенос на это устройство.");
  }catch(error){announce("Не удалось проверить активный звонок: "+error.message);}
}

async function handoffCall() {
  if(!currentCall || currentCall.status!=="accepted" || !recoveryPending)return;
  const button=elements.callHandoffButton;
  button.disabled=true;
  try {
    if(!localStream)localStream=await requestMicrophone();
    // Source keeps the call alive until this authenticated device claims it.
    const result=await api(callPath("/handoff"),{method:"POST"});
    currentCall=result.call;
    elements.callHandoffButton.hidden=true;
    announce("Перенос Бульбам Пераход подтверждён. Подключаю звук.");
    await resumeRecoveredCall();
  }catch(error) {
    setCallStatus("Перенос не выполнен: "+error.message);
    announce("Не удалось перенести звонок: "+error.message);
  }finally{button.disabled=false;}
}

async function declineCall() {
  if (!currentCall) return;
  elements.callDeclineButton.disabled = true;
  try {
    await api(callPath("/decline"), { method: "POST" });
    finishCall("Звонок отклонён.");
    announce("Звонок отклонён.");
  } catch (error) {
    setCallStatus(`Не удалось отклонить звонок: ${error.message}`);
  } finally {
    elements.callDeclineButton.disabled = false;
  }
}

async function endCall({ endForAll = false } = {}) {
  if (!currentCall) return;
  const group = isGroupCall(currentCall);
  // Release the mic, speakers, and RTCPeerConnection immediately, regardless
  // of mobile network latency. The room update then ends it on every device.
  const path = callPath(group ? "/leave" : "/end");
  const body = group && endForAll ? { endForAll: true } : null;
  elements.callEndButton.disabled = true;
  if (elements.callEndAllButton) elements.callEndAllButton.disabled = true;
  const endMessage = group
    ? (endForAll ? "Групповой звонок завершён для всех." : "Вы покинули групповой звонок.")
    : "Звонок завершён.";
  finishCall(endMessage);
  announce(endMessage);
  elements.callEndButton.disabled = false;
  if (elements.callEndAllButton) elements.callEndAllButton.disabled = false;
  await deliverCallTermination(path, body);
  if (selectedGroupChatId) void refreshActiveGroupCallForChat(selectedGroupChatId);
}

async function deliverCallTermination(path, body = null) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await api(path, {
        method: "POST",
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      return;
    } catch (error) {
      logCallEvent("завершение не доставлено", "повтор отправки");
      // Retry only on an intermittent network failure, not a permission denial.
      const status = Number(error?.status);
      if (status && status < 500 && status !== 408 && status !== 429) return;
      if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1200 * (attempt + 1)));
    }
  }
}

async function timeoutRinging() {
  if (!currentCall || currentCall.status !== "ringing" || currentCall.direction !== "outgoing") return;
  const path = callPath("/end");
  finishCall("Нет ответа.");
  void deliverCallTermination(path);
  announce("На звонок не ответили.");
}

async function selectedChatFromUi() {
  if (elements.messageForm.hidden) return null;

  const conversationId = elements.messageForm.dataset?.conversationId;
  const kind = elements.messageForm.dataset?.chatKind ?? "direct";
  if (conversationId) return { conversationId, kind };

  // Compatibility fallback for tests and old cached markup. Presence text may follow
  // the username, so never treat the whole visible line as the username.
  const peerText = elements.conversationPeer.textContent.trim();
  const username = peerText.match(/^@([^·\s]+)/u)?.[1] ?? "";
  if (!username) return null;

  const result = await api("/api/v1/chats");
  return (result.chats ?? []).find((chat) => chat.peer?.username === username) ?? null;
}

function connectCallRealtime() {
  if (!account || unsubscribeCallRealtime) return;
  unsubscribeCallRealtime = subscribeRealtime(account.userId, {
    open: () => {
      syncCallPollingCadence();
    },
    message: (payload) => {
      void handleCallEvent(payload).catch((error) => {
        logDiagnostic("Ошибки", "обработка события звонка", diagnosticErrorName(error));
      });
    },
    close: () => {
      syncCallPollingCadence();
    }
  });
}

function closeCallRealtime() {
  if (unsubscribeCallRealtime) {
    unsubscribeCallRealtime();
    unsubscribeCallRealtime = null;
  }
}

async function handleCallEvent(event) {
  if (!account || !event || typeof event !== "object") return;

  if (event.type === "call.group.updated" && event.conversationId) {
    if (event.active) {
      activeGroupCallsByChat.set(event.conversationId, {
        callId: event.callId,
        conversationId: event.conversationId,
        groupTitle: event.groupTitle,
        avatarIcon: event.avatarIcon,
        participantCount: event.participantCount,
        participants: event.participants ?? []
      });
    } else {
      activeGroupCallsByChat.delete(event.conversationId);
    }
    renderGroupCallBanner();
    syncCallButton();
    if (!event.active && currentCall?.callId === event.callId) {
      finishCall("Групповой звонок завершён.");
      announce("Групповой звонок завершён.");
    }
    return;
  }

  if (event.type === "call.active" && event.call) {
    if (currentCall) return;
    currentCall = event.call;
    startCallTrace(currentCall.direction);
    answeredLocally = false;
    offerStarted = false;
    if (isGroupCall(currentCall)) {
      rememberActiveGroupCall(currentCall);
      renderGroupCallBanner();
      if (currentCall.status === "accepted") {
        recoveryPending = true;
        showRecoveredCall("Активный групповой звонок найден. Нажмите «Восстановить звук».");
        renderCallParticipants();
        startStatePolling();
        announce(`Активный групповой звонок «${currentCall.groupTitle || currentCall.peer.displayName}» найден.`);
      } else {
        currentCall = null;
        renderIdle();
      }
      return;
    }
    if (currentCall.status === "ringing" && currentCall.direction === "incoming") {
      recoveryPending = false;
      showIncoming(currentCall);
      void prefetchIceServers().then(() => prewarmIncomingPeerConnection(currentCall));
      startStatePolling();
      announce(`Входящий звонок от ${currentCall.peer.displayName}.`);
    } else if (currentCall.status === "ringing" || currentCall.status === "accepted") {
      recoveryPending = true;
      showRecoveredCall(
        currentCall.status === "accepted"
          ? "Активный звонок найден после переподключения. Нажмите «Восстановить звук»."
          : "Исходящий звонок продолжается. Нажмите «Восстановить звук»."
      );
      startStatePolling();
      announce(`Активный звонок с ${currentCall.peer.displayName} найден.`);
    } else {
      currentCall = null;
      renderIdle();
    }
    return;
  }

  if (event.type === "call.ringing" && event.call) {
    if (isGroupCall(event.call)) {
      rememberActiveGroupCall(event.call);
      renderGroupCallBanner();
    }
    if (!currentCall) {
      currentCall = event.call;
      startCallTrace(currentCall.direction);
      answeredLocally = false;
      offerStarted = false;
      recoveryPending = false;
      showIncoming(currentCall);
      void prefetchIceServers().then(() => {
        if (!isGroupCall(currentCall)) prewarmIncomingPeerConnection(currentCall);
      });
      startStatePolling();
      if (isGroupCall(currentCall)) {
        announce(`Входящий групповой звонок в группе ${currentCall.groupTitle || currentCall.peer.displayName} от ${currentCall.caller?.displayName ?? "участника"}.`);
      } else {
        announce(`Входящий звонок от ${currentCall.peer.displayName}.`);
      }
    }
    return;
  }

  if (!currentCall || event.callId !== currentCall.callId) return;

  if (event.type === "call.participant.joined" && isGroupCall(currentCall)) {
    const joined = event.participant;
    if (Array.isArray(event.participants)) {
      currentCall = { ...currentCall, ...(event.call ?? {}), participants: event.participants, participantCount: event.participants.length };
    }
    rememberActiveGroupCall(currentCall);
    renderGroupCallBanner();
    renderCallParticipants();
    if (currentCall.joined && !recoveryPending) {
      setCallStatus(groupCallStatusText());
      await syncGroupPeers();
      if (joined && joined.userId !== account.userId) {
        playCallCue("answered");
        announce(`${joined.displayName} присоединился к звонку.`);
      }
    }
    return;
  }

  if (event.type === "call.participant.left" && isGroupCall(currentCall)) {
    const previous = (currentCall.participants ?? []).find((entry) => entry.userId === event.userId);
    if (Array.isArray(event.participants)) {
      currentCall = { ...currentCall, ...(event.call ?? {}), participants: event.participants, participantCount: event.participants.length };
    }
    rememberActiveGroupCall(currentCall);
    renderGroupCallBanner();
    if (event.userId) removeGroupPeer(event.userId);
    renderCallParticipants();
    if (currentCall.joined && !recoveryPending) {
      setCallStatus(groupCallStatusText());
      if (previous && previous.userId !== account.userId) {
        announce(`${previous.displayName} покинул звонок.`);
      }
    }
    return;
  }

  if (event.type === "call.participant.updated") {
    if (isGroupCall(currentCall) && Array.isArray(event.participants)) {
      currentCall = { ...currentCall, participants: event.participants, participantCount: event.participants.length };
      renderCallParticipants();
    }
    return;
  }

  if (event.type === "call.handoff") {
    if (event.actorUserId === account.userId && event.newSessionId !== getCurrentSession()?.sessionId) {
      finishCall("Звонок перенесён на другое ваше устройство.");
      announce("Звонок продолжен на другом устройстве.");
    } else if (event.actorUserId !== account.userId) {
      setCallStatus("Собеседник переносит звонок. Сохраняю соединение…");
    }
    return;
  }

  if (event.type === "call.preoffer") {
    if (isGroupCall(currentCall) || currentCall.direction !== "incoming" || currentCall.status !== "ringing") {
      return;
    }
    handleIncomingPreOfferEvent(event);
    return;
  }

  if (event.type === "call.answered") {
    if (isGroupCall(currentCall)) return;
    if (currentCall.status === "accepted") return;
    callProfiler.setMeta({ answerSource: "ws" }, activeProfileSessionId);
    callProfiler.mark("call_answered", activeProfileSessionId, { meta: "ws" });
    logCallEvent("звонок принят");
    stopRingback();
    playCallCue("answered");
    currentCall.status = "accepted";
    currentCall.answeredAt = event.answeredAt ?? Date.now();
    clearTimeout(ringTimeout);
    ringTimeout = null;
    if (currentCall.direction === "outgoing") {
      if (recoveryPending || (!localStream && !outgoingMicPending)) {
        recoveryPending = true;
        showRecoveredCall("Собеседник ответил. Нажмите «Восстановить звук».");
        startStatePolling();
      } else {
        showConnectedControls("Ответ получен. Соединяю звук…");
        await beginOfferIfNeeded({ allowDeferredMic: !localStream && outgoingMicPending });
        // Single-flight fast path: if callee bundled SDP answer + pre-gathered
        // ICE/TURN candidates into POST /answer, process them immediately at +0 ms!
        if (Array.isArray(event.signals) && event.signals.length > 0) {
          for (const signal of event.signals) {
            if (!currentCall || currentCall.callId !== event.callId || recoveryPending) break;
            if (signal && typeof signal === "object") {
              const processed = await enqueueSignal(signal);
              if (processed) {
                signalPollCursor = Math.max(signalPollCursor, Number(signal.sequence) || 0);
              }
            }
          }
        }
      }
    } else if (!answeredLocally) {
      finishCall("На звонок ответили на другом устройстве.");
    }
    return;
  }

  if (event.type === "call.declined") {
    finishCall("Собеседник отклонил звонок.");
    announce("Собеседник отклонил звонок.");
    return;
  }
  if (event.type === "call.ended") {
    if (isGroupCall(currentCall)) {
      activeGroupCallsByChat.delete(currentCall.conversationId);
      renderGroupCallBanner();
    }
    finishCall("Звонок завершён.");
    announce("Звонок завершён.");
    return;
  }
  if (event.type === "call.signal" && event.signal) {
    if (recoveryPending) { logCallEvent("пауза сигналов"); return; }
    await enqueueSignal(event.signal);
    return;
  }
  if (event.type === "call.signals" && Array.isArray(event.signals)) {
    if (recoveryPending) { logCallEvent("пауза сигналов"); return; }
    for (const signal of event.signals) {
      if (signal && typeof signal === "object") await enqueueSignal(signal);
    }
  }
}

function applyRemoteOpusHintsToPeer(pc, sdp) {
  const hints = parseRemoteOpusHints(sdp);
  remotePeerOpusHints = hints.slowPeer ? hints : null;
  if (!hints.slowPeer || !pc) return;
  if (currentCall?.status === "accepted" && !audioConnectedOnce && !isGroupCall(currentCall)) {
    initialConnectionWatchdog.arm(currentCall.callId, effectiveInitialWatchdogMs());
  }
  const sender = pc.getSenders?.().find((candidate) => candidate.track?.kind === "audio");
  if (!sender) return;
  void tuneAudioSender(sender, undefined, {
    managedExternally: true,
    stateKey: pc,
    preserveCurrent: true,
    respectRemoteCap: true,
    slowNetwork: isSlowNetwork(),
    ultraSlowNetwork: isUltraSlowNetwork(),
    remoteSlowPeer: true,
    remoteMaxBitrate: hints.maxAverageBitrate,
    onBitrateChange: handleBitrateChangeEvent
  }).catch(() => {});
}

async function applyLocalDescriptionWithOpusTuning(pc, description, { peerCount = 1 } = {}) {
  const profile = getSelectedAudioProfile();
  const localSlow = isSlowNetwork();
  const localUltraSlow = isUltraSlowNetwork();
  const remoteSlowPeer = Boolean(remotePeerOpusHints?.slowPeer);
  // Only advertise a tight maxaveragebitrate in OUR SDP when WE are on a slow link.
  // Never echo a remote peer's low maxaveragebitrate back into our SDP (which creates
  // a mutual 12 kbps echo-chamber); we already cap our own encoder via setParameters()!
  const initialMaxBitrate = (localSlow || localUltraSlow)
    ? initialBitrateForNetwork(profile, null, {
      slowNetwork: localSlow,
      ultraSlowNetwork: localUltraSlow,
      peerCount
    })
    : null;
  const tunedSdp = tuneOpusSdp(description.sdp, profile.id, {
    slowNetwork: localSlow,
    ultraSlowNetwork: localUltraSlow,
    ptime: (!localSlow && remoteSlowPeer && remotePeerOpusHints?.ptimeMs) ? remotePeerOpusHints.ptimeMs : undefined,
    initialMaxBitrate
  });
  const tuned = tunedSdp !== description.sdp ? { type: description.type, sdp: tunedSdp } : description;
  try {
    await pc.setLocalDescription(tuned);
    return tuned;
  } catch {
    await pc.setLocalDescription(description);
    return description;
  }
}

async function beginOfferIfNeeded({ allowDeferredMic = false } = {}) {
  if (!currentCall || currentCall.direction !== "outgoing" || offerStarted || recoveryPending) return;
  const startingCallId = currentCall.callId;
  const profileSessionId = activeProfileSessionId;
  offerStarted = true;
  logCallEvent("начало согласования", "исходящее предложение");
  try {
    const pc = await ensurePeerConnection({ allowDeferredMic });
    if (currentCall?.callId !== startingCallId || pc !== peerConnection) return;
    if (!localStream) {
      // Negotiate bidirectional sendrecv audio even while iOS microphone capture is
      // still initializing; replaceTrack attaches the real track seamlessly.
      ensureAudioTransceiverSendRecv(pc, { createIfMissing: true });
    }
    localNegotiationId = crypto.randomUUID();
    callProfiler.mark("offer_create_start", profileSessionId);
    const rawOffer = await pc.createOffer();
    const offer = await applyLocalDescriptionWithOpusTuning(pc, rawOffer);
    callProfiler.mark("offer_local_set", profileSessionId);
    callProfiler.mark("offer_send_start", profileSessionId);
    await sendSignal("offer", { type: offer.type, sdp: offer.sdp, negotiationId: localNegotiationId });
    callProfiler.mark("offer_sent", profileSessionId);
    logCallEvent("SDP предложение", "отправлено");
  } catch (error) {
    if (currentCall?.callId !== startingCallId) return;
    offerStarted = false;
    logCallEvent("сигнал ошибка", `offer, ${String(error?.name || "network")}`);
    setCallStatus(`Не удалось создать аудиосоединение: ${error.message}`);
  }
}

async function restartOffer({ rebuild = false, refreshIce = true, automatic = false, reason = "", force = false } = {}) {
  if (!currentCall || currentCall.direction !== "outgoing" || currentCall.status !== "accepted") return false;
  if (restartInFlight) return false;
  if (automatic && !force && isPeerConnected() && reason !== "mic-direction-upgrade") {
    logCallEvent("восстановление отменено", "соединение уже активно");
    return false;
  }
  const sessionGen = callSessionGeneration;
  const targetCallId = currentCall.callId;
  restartInFlight = true;
  try {
    const freshIceServers = refreshIce ? await getIceServers({ refresh: true }) : await getIceServers();
    if (sessionGen !== callSessionGeneration || currentCall?.callId !== targetCallId || currentCall.status !== "accepted") {
      return false;
    }
    if (automatic && !force && isPeerConnected() && reason !== "mic-direction-upgrade") {
      logCallEvent("восстановление отменено", "успело соединиться");
      return false;
    }

    let pc = peerConnection;

    if (rebuild || !pc || pc.signalingState !== "stable") {
      cleanupPeerConnection();
      remoteCandidates = [];
      pc = await ensurePeerConnection({ iceServers: freshIceServers });
      if (sessionGen !== callSessionGeneration || currentCall?.callId !== targetCallId || peerConnection !== pc) {
        return false;
      }
    } else {
      try {
        const currentConfiguration = typeof pc.getConfiguration === "function" ? pc.getConfiguration() : {};
        pc.setConfiguration?.({ ...currentConfiguration, iceServers: freshIceServers });
      } catch {
        // Some browsers reject live ICE-server replacement. The existing routes can still be restarted.
      }
      try { pc.restartIce?.(); } catch {}
    }

    localNegotiationId = crypto.randomUUID();
    abortNegotiationRequests();
    iceBatcher.clear();
    const rawOffer = await pc.createOffer({ iceRestart: true });
    if (sessionGen !== callSessionGeneration || currentCall?.callId !== targetCallId || peerConnection !== pc) {
      return false;
    }
    const pauseIceForOffer = isEitherPeerSlow();
    if (pauseIceForOffer) iceBatcher.setPaused(true);
    let offer;
    try {
      offer = await applyLocalDescriptionWithOpusTuning(pc, rawOffer);
      if (sessionGen !== callSessionGeneration || currentCall?.callId !== targetCallId || peerConnection !== pc) {
        return false;
      }
      offerStarted = true;
      lastOfferSentAt = Date.now();
      await sendSignal("offer", {
        type: offer.type,
        sdp: offer.sdp,
        recoveryMode: rebuild ? "rebuild" : "ice-restart",
        negotiationId: localNegotiationId
      });
    } finally {
      if (pauseIceForOffer) iceBatcher.setPaused(false);
    }
    if (sessionGen !== callSessionGeneration || currentCall?.callId !== targetCallId) return false;
    setCallStatus(rebuild
      ? "Перестраиваю аудиосоединение через свежий сетевой маршрут…"
      : "Восстанавливаю аудио без разрыва медиасессии…");
    return true;
  } catch (error) {
    if (sessionGen === callSessionGeneration && currentCall?.callId === targetCallId) {
      offerStarted = false;
      if (!automatic) setCallStatus(`Не удалось восстановить аудиосоединение: ${error.message}`);
    }
    return false;
  } finally {
    restartInFlight = false;
    // A radio coming back while an offer was being sent deserves an immediate
    // retry after that offer settles, never an overlapping second offer.
    if (pendingFastRecovery) {
      const pending = pendingFastRecovery;
      pendingFastRecovery = null;
      queueMicrotask(() => {
        if (sessionGen === callSessionGeneration &&
            currentCall?.callId === pending.callId && currentCall.status === "accepted" &&
            !recoveryPending && (pending.force || !isPeerConnected()))
          void recoverCallConnection({ hard: pending.hard, reason: pending.reason, force: Boolean(pending.force) });
      });
    }
  }
}

async function prefetchIceServers() {
  try {
    await getIceServers();
  } catch {
    // A later connection attempt still has the built-in STUN fallback.
  }
}

async function prewarmOutgoingPeerConnection({ allowDeferredMic = false } = {}) {
  if (!currentCall || currentCall.direction !== "outgoing" || currentCall.status !== "ringing" || peerConnection) return;
  if (!localStream && !allowDeferredMic) return;
  const ringingCallId = currentCall.callId;
  const profileSessionId = activeProfileSessionId;
  try {
    await ensurePeerConnection({ allowDeferredMic });
    callProfiler.mark("prewarm_pc_ready", profileSessionId);
    // Create and upload the caller's SDP offer + initial ICE/TURN candidates while
    // the callee's phone is still ringing. CallRoom stores them safely until
    // POST /answer and returns them immediately in the answer response.
    if (currentCall?.callId === ringingCallId && currentCall.status === "ringing" && !offerStarted && !recoveryPending) {
      await beginOfferIfNeeded({ allowDeferredMic });
    }
  } catch {
    // Prewarming is only a latency optimization. The normal offer path retries after answer.
  }
}

function createPeerConnectionWithRoutePool(iceServers) {
  const baseConfiguration = {
    iceServers,
    iceTransportPolicy: callIcePolicy(iceServers,isTemporaryTurnOnly())
  };
  const poolSize = isUltraSlowNetwork() ? 1 : (isSlowNetwork() ? 2 : ICE_CANDIDATE_POOL_SIZE);
  try {
    return new RTCPeerConnection({
      ...baseConfiguration,
      iceCandidatePoolSize: poolSize
    });
  } catch {
    // Older WebKit builds may reject candidate pooling. Keep normal trickle ICE working.
    return new RTCPeerConnection(baseConfiguration);
  }
}

async function ensurePeerConnection(options = {}) {
  // Prewarming and the answer event can overlap while the TURN request
  // is pending. Without single-flight these create two competing peers.
  if (peerConnectionPromise) return peerConnectionPromise;
  if (peerConnection) return peerConnection;
  const epoch = peerCreationEpoch;
  const pending = createPeerConnection(options, epoch);
  peerConnectionPromise = pending;
  try {
    return await pending;
  } finally {
    if (peerConnectionPromise === pending) peerConnectionPromise = null;
  }
}

function createPrewarmedIncomingRecord(callId, pc = null, policy = null, iceServers = null) {
  return {
    callId,
    pc,
    policy,
    iceServers,
    promoted: false,
    disposed: false,
    prepareStarted: false,
    preparePromise: null,
    negotiationId: null,
    remoteOfferSignal: null,
    remoteIceSignals: [],
    localAnswerPayload: null,
    localIcePayloads: [],
    discoveredCandidateTypes: new Set(),
    relayCandidateSeen: false,
    firstLocalIceType: null,
    remoteStream: null,
    remoteReceiver: null
  };
}

function attachPrewarmListeners(record) {
  const pc = record?.pc;
  if (!pc) return;
  pc.addEventListener("icecandidate", (event) => {
    if (record.promoted || record.disposed || prewarmedIncoming !== record) return;
    const candidate = event.candidate;
    if (!candidate || !candidate.candidate) return;
    const candidateType = /\btyp (host|srflx|prflx|relay)\b/.exec(candidate.candidate)?.[1] ?? "неизвестно";
    if (candidateType === "relay") record.relayCandidateSeen = true;
    if (!record.firstLocalIceType) record.firstLocalIceType = candidateType;
    record.discoveredCandidateTypes.add(candidateType);
    const payload = {
      candidate: candidate.candidate,
      sdpMid: candidate.sdpMid,
      sdpMLineIndex: candidate.sdpMLineIndex,
      usernameFragment: candidate.usernameFragment ?? null,
      negotiationId: record.negotiationId
    };
    if (record.localIcePayloads.length < 30) {
      record.localIcePayloads.push(payload);
    } else if (candidateType === "relay") {
      // Never drop a TURN relay candidate if host/srflx candidates filled the buffer.
      const replaceIndex = record.localIcePayloads.findIndex(
        (item) => !/\btyp relay\b/.test(item?.candidate ?? "")
      );
      if (replaceIndex >= 0) {
        record.localIcePayloads[replaceIndex] = payload;
      }
    }
  });
  pc.addEventListener("track", (event) => {
    if (record.promoted || record.disposed || prewarmedIncoming !== record) return;
    // Hold remote track purely in RAM until the callee explicitly taps "Ответить".
    record.remoteStream = event.streams[0] ?? new MediaStream([event.track]);
    record.remoteReceiver = event.receiver ?? null;
  });
}

function disposePrewarmedIncoming() {
  if (!prewarmedIncoming) return;
  prewarmedIncoming.disposed = true;
  if (prewarmedIncoming.pc && !prewarmedIncoming.promoted) {
    try { prewarmedIncoming.pc.close(); } catch {}
  }
  prewarmedIncoming = null;
}

function getFreshCachedIceServers() {
  return lastIceServers?.length && (Date.now() - iceServersFetchedAt) < ICE_CACHE_TTL_MS
    ? lastIceServers
    : null;
}

function prewarmIncomingPeerConnection(call) {
  if (!call || isGroupCall(call) || call.direction !== "incoming" || call.status !== "ringing") return;
  if (!currentCall || currentCall.callId !== call.callId || peerConnection || peerConnectionPromise) return;
  if (prewarmedIncoming?.callId === call.callId && prewarmedIncoming.pc) return;
  if (typeof RTCPeerConnection === "undefined") return;
  const iceServers = getFreshCachedIceServers();
  if (!iceServers) {
    // Never reuse expired TURN credentials for prewarming — fetch fresh servers now.
    void prefetchIceServers();
    return;
  }
  const existing = prewarmedIncoming?.callId === call.callId ? prewarmedIncoming : null;
  if (!existing) disposePrewarmedIncoming();
  try {
    const policy = callIcePolicy(iceServers, isTemporaryTurnOnly());
    const pc = createPeerConnectionWithRoutePool(iceServers);
    if (existing) {
      existing.pc = pc;
      existing.policy = policy;
      existing.iceServers = iceServers;
      attachPrewarmListeners(existing);
    } else {
      const record = createPrewarmedIncomingRecord(call.callId, pc, policy, iceServers);
      attachPrewarmListeners(record);
      prewarmedIncoming = record;
    }
  } catch {
    if (!existing) prewarmedIncoming = null;
  }
}

function prepareIncomingPreAnswer(record, offerSignal) {
  if (!record || record.disposed || record.promoted || record.prepareStarted) return;
  if (!offerSignal?.payload?.sdp || typeof RTCPeerConnection === "undefined") return;
  record.prepareStarted = true;
  record.negotiationId = offerSignal.payload.negotiationId ?? null;
  record.preparePromise = (async () => {
    try {
      if (!record.pc) {
        const iceServers = getFreshCachedIceServers() ?? await getIceServers();
        if (
          record.disposed || record.promoted || prewarmedIncoming !== record ||
          !currentCall || currentCall.callId !== record.callId || currentCall.status !== "ringing"
        ) {
          return;
        }
        const policy = callIcePolicy(iceServers, isTemporaryTurnOnly());
        record.iceServers = iceServers;
        record.policy = policy;
        record.pc = createPeerConnectionWithRoutePool(iceServers);
        attachPrewarmListeners(record);
      }
      // Privacy & zero-leak invariant: strip all remote ICE candidates from the SDP
      // before setRemoteDescription so WebRTC cannot send a single packet to the caller
      // while the phone is still ringing.
      const sanitizedSdp = stripSdpCandidates(offerSignal.payload.sdp);
      await record.pc.setRemoteDescription({
        type: offerSignal.payload.type || "offer",
        sdp: sanitizedSdp
      });
      if (
        record.disposed || record.promoted || prewarmedIncoming !== record ||
        !currentCall || currentCall.callId !== record.callId || currentCall.status !== "ringing"
      ) {
        return;
      }
      // Negotiate bidirectional sendrecv now without opening the microphone;
      // replaceTrack attaches the real microphone seamlessly after Answer.
      ensureAudioTransceiverSendRecv(record.pc);
      const rawAnswer = await record.pc.createAnswer();
      const answer = await applyLocalDescriptionWithOpusTuning(record.pc, rawAnswer);
      if (
        record.disposed || record.promoted || prewarmedIncoming !== record ||
        !currentCall || currentCall.callId !== record.callId || currentCall.status !== "ringing"
      ) {
        return;
      }
      record.localAnswerPayload = {
        type: answer.type,
        sdp: answer.sdp,
        negotiationId: record.negotiationId
      };
      // Backfill negotiationId on any early local ICE candidates gathered before payload finalized.
      for (const item of record.localIcePayloads) {
        if (item && item.negotiationId === null) item.negotiationId = record.negotiationId;
      }
      logCallEvent("предобработка ответа", "SDP и ICE готовы");
    } catch {
      if (!record.promoted) {
        record.localAnswerPayload = null;
      }
    } finally {
      record.preparePromise = null;
    }
  })();
}

function handleIncomingPreOfferEvent(event) {
  if (!currentCall || isGroupCall(currentCall)) return;
  if (currentCall.callId !== event.callId || currentCall.direction !== "incoming" || currentCall.status !== "ringing") return;
  if (peerConnection || peerConnectionPromise || answeredLocally) return;

  const incomingSignals = Array.isArray(event.signals)
    ? event.signals
    : (event.signal ? [event.signal] : []);
  if (!incomingSignals.length) return;

  if (!prewarmedIncoming || prewarmedIncoming.callId !== event.callId) {
    prewarmIncomingPeerConnection(currentCall);
    if (!prewarmedIncoming || prewarmedIncoming.callId !== event.callId) {
      disposePrewarmedIncoming();
      prewarmedIncoming = createPrewarmedIncomingRecord(event.callId);
    }
  }
  const record = prewarmedIncoming;
  for (const signal of incomingSignals) {
    if (!signal || typeof signal !== "object") continue;
    if (signal.kind === "offer" && signal.payload?.sdp) {
      if (!record.remoteOfferSignal) {
        record.remoteOfferSignal = signal;
        prepareIncomingPreAnswer(record, signal);
      }
    } else if (signal.kind === "ice" && signal.payload) {
      const seq = Number(signal.sequence);
      const alreadyBuffered = Number.isFinite(seq) && seq > 0 &&
        record.remoteIceSignals.some((entry) => Number(entry.sequence) === seq);
      if (!alreadyBuffered && record.remoteIceSignals.length < 64) {
        record.remoteIceSignals.push(signal);
      }
    }
  }
}

function bindPeerConnectionListeners(pc, discoveredCandidateTypes, profileSessionId) {
  pc.addEventListener("icecandidate", (event) => {
    if (!currentCall || peerConnection !== pc) return;
    if (!event.candidate || !event.candidate.candidate) {
      void iceBatcher.flushNow();
      return;
    }
    const candidate = event.candidate;
    const candidateType = /\btyp (host|srflx|prflx|relay)\b/.exec(candidate.candidate)?.[1] ?? "неизвестно";
    if (candidateType === "relay") {
      relayCandidateSeen = true;
      lastRelayActivityAt = Date.now();
      clearTimeout(missingRelayRecoveryTimer);
      missingRelayRecoveryTimer = null;
      callProfiler.mark("first_local_relay", profileSessionId);
    }
    callProfiler.mark("first_local_ice", profileSessionId, { meta: candidateType });
    callProfiler.setMeta({ firstLocalIceType: candidateType }, profileSessionId);
    if (!discoveredCandidateTypes.has(candidateType)) {
      discoveredCandidateTypes.add(candidateType);
      logCallEvent("ICE получен", candidateType);
    }
    iceBatcher.push({
      kind: "ice",
      payload: {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
        usernameFragment: candidate.usernameFragment ?? null,
        negotiationId: currentCall.direction === "outgoing" ? localNegotiationId : remoteNegotiationId
      }
    });
  });
  pc.addEventListener("icecandidateerror", (event) => {
    const code = Number(event.errorCode);
    if (peerConnection === pc) logCallEvent("ICE ошибка", Number.isInteger(code) ? String(code) : "неизвестно");
  });
  pc.addEventListener("icegatheringstatechange", () => {
    if (peerConnection !== pc) return;
    logCallEvent("ICE состояние", `сбор ${pc.iceGatheringState}`);
    if (pc.iceGatheringState === "complete") {
      void iceBatcher.flushNow();
      // Fast recovery when TURN is configured but yielded 0 relay candidates
      // (e.g. expired credentials or transient UDP drop): give direct P2P 2.5s,
      // then refresh TURN credentials and restart ICE automatically instead of waiting.
      if (currentCall?.status === "accepted" && hasTurnRelay() && !relayCandidateSeen && !isPeerConnected() && getCallSettings().autoRecovery) {
        clearTimeout(missingRelayRecoveryTimer);
        const targetCallId = currentCall.callId;
        const sessionGen = callSessionGeneration;
        missingRelayRecoveryTimer = setTimeout(() => {
          missingRelayRecoveryTimer = null;
          if (sessionGen !== callSessionGeneration) return;
          if (currentCall?.callId !== targetCallId || peerConnection !== pc || currentCall.status !== "accepted") return;
          if (isPeerConnected() || relayCandidateSeen || !getCallSettings().autoRecovery) return;
          logCallEvent("TURN не дал relay", "быстрый перезапуск с обновлением TURN");
          void recoverCallConnection({ hard: false, reason: "missing-turn-relay" });
        }, effectiveMissingRelayMs());
      }
    }
    if (pc.iceGatheringState === "complete" && !discoveredCandidateTypes.has("relay") &&
        pc.getConfiguration?.().iceTransportPolicy === "relay") {
      logCallEvent("TURN не дал relay", "кандидаты не получены");
      setCallStatus("TURN не предоставил маршрут. Проверьте подключение к серверу TURN в этой сети.");
    }
  });
  pc.addEventListener("signalingstatechange", () => {
    if (peerConnection === pc) logCallEvent("состояние звонка", pc.signalingState);
  });
  pc.addEventListener("track", (event) => {
    if (peerConnection !== pc) return;
    callProfiler.mark("remote_track", profileSessionId);
    logCallEvent("SDP ответ", "удалённая аудиодорожка");
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    elements.callRemoteAudio.srcObject = stream;
    applyJitterBufferTarget(event.receiver, jitterController.targetMs);
    void Promise.resolve().then(() => elements.callRemoteAudio.play()).then(() => {
      if (peerConnection !== pc) return;
      remotePlaybackBlocked = false;
      if (!recoveryPending) elements.callResumeButton.hidden = true;
    }).catch(() => {
      if (peerConnection !== pc) return;
      remotePlaybackBlocked = true;
      logCallEvent("воспроизведение заблокировано", "нужно нажать включить звук");
      elements.callResumeButton.hidden = false;
      elements.callResumeButton.textContent = "Включить звук";
      setCallStatus("Соединение есть, но Safari заблокировал воспроизведение. Нажмите «Включить звук».");
    });
  });
  pc.addEventListener("connectionstatechange", () => {
    if (peerConnection !== pc) return;
    handlePeerConnectionState(pc);
  });
  pc.addEventListener("iceconnectionstatechange", () => {
    if (peerConnection !== pc) return;
    handleIceConnectionState(pc);
  });
}

function ensureAudioTransceiverSendRecv(pc, { createIfMissing = false } = {}) {
  if (!pc || typeof pc.getTransceivers !== "function") return null;
  let audioTransceiver = pc.getTransceivers().find(
    (item) => item?.receiver?.track?.kind === "audio" || item?.sender?.track?.kind === "audio"
  );
  if (!audioTransceiver && createIfMissing && typeof pc.addTransceiver === "function") {
    try {
      audioTransceiver = pc.addTransceiver("audio", { direction: "sendrecv" });
    } catch {
      return null;
    }
  }
  if (audioTransceiver && audioTransceiver.direction !== "sendrecv") {
    try {
      audioTransceiver.direction = "sendrecv";
    } catch {
      // Some older implementations lock direction on closed/stopped transceivers.
    }
  }
  return audioTransceiver ?? null;
}

async function attachLocalStreamToPeerConnection(pc, stream, profileSessionId = null) {
  if (!pc || pc !== peerConnection || !stream || pc.signalingState === "closed") return false;
  const audioTrack = stream.getAudioTracks()[0];
  if (!audioTrack) return false;
  audioTrack.enabled = !muted;

  const transceivers = typeof pc.getTransceivers === "function" ? pc.getTransceivers() : [];
  const audioTransceiver = transceivers.find(
    (item) => item?.receiver?.track?.kind === "audio" || item?.sender?.track?.kind === "audio"
  ) ?? null;
  const existingSender = audioTransceiver?.sender
    ?? (pc.getSenders?.() ?? []).find((candidate) => candidate.track?.kind === "audio" || !candidate.track)
    ?? null;

  if (existingSender?.track === audioTrack) return true;

  let sender = existingSender;
  if (sender && typeof sender.replaceTrack === "function") {
    try {
      await sender.replaceTrack(audioTrack);
      try { sender.setStreams?.(stream); } catch {}
      logDiagnostic("Звонки", "дорожка добавлена", "audio");
    } catch {
      sender = pc.addTrack(audioTrack, stream);
      logDiagnostic("Звонки", "дорожка добавлена", "audio");
    }
  } else {
    sender = pc.addTrack(audioTrack, stream);
    logDiagnostic("Звонки", "дорожка добавлена", "audio");
  }

  if (sender) {
    void tuneAudioSender(sender, undefined, {
      managedExternally: true,
      stateKey: pc,
      preserveCurrent: Boolean(existingSender),
      respectRemoteCap: Boolean(remotePeerOpusHints?.slowPeer),
      slowNetwork: isSlowNetwork(),
      ultraSlowNetwork: isUltraSlowNetwork(),
      remoteSlowPeer: Boolean(remotePeerOpusHints?.slowPeer),
      remoteMaxBitrate: remotePeerOpusHints?.maxAverageBitrate ?? null,
      initialCeilingBps: callLastCongestedBitrateBps,
      onBitrateChange: handleBitrateChangeEvent
    }).catch(() => {});
  }
  if (profileSessionId) {
    callProfiler.mark("mic_attached", profileSessionId);
  }
  // If iOS CoreAudio route switching momentarily paused remote playback while
  // opening the microphone, immediately resume playback without user action.
  if (elements.callRemoteAudio?.srcObject && elements.callRemoteAudio.paused) {
    void elements.callRemoteAudio.play().catch(() => {});
  }
  // Safety check: if a browser failed to negotiate sendrecv before track attach,
  // request a seamless non-rebuilding renegotiation so remote hears our voice.
  if (audioTransceiver && audioTransceiver.currentDirection === "recvonly") {
    try { audioTransceiver.direction = "sendrecv"; } catch {}
    if (!recoveryPending) {
      void recoverCallConnection({ hard: false, reason: "mic-direction-upgrade" });
    }
  }
  return true;
}

async function createPeerConnection({ iceServers: providedIceServers = null, refreshIce = false, allowDeferredMic = false } = {}, epoch) {
  const profileSessionId = activeProfileSessionId;
  const sessionGen = callSessionGeneration;
  if (!localStream && !allowDeferredMic) {
    const acquired = await requestMicrophone();
    if (epoch !== peerCreationEpoch || sessionGen !== callSessionGeneration || !currentCall) {
      for (const track of acquired.getTracks()) track.stop();
      throw new Error("Создание устаревшего аудиосоединения отменено.");
    }
    localStream = acquired;
  }
  const iceServers = providedIceServers ?? await getIceServers({ refresh: refreshIce });
  if (epoch !== peerCreationEpoch || sessionGen !== callSessionGeneration || !currentCall) {
    throw new Error("Создание устаревшего аудиосоединения отменено.");
  }
  callProfiler.mark("pc_create_start", profileSessionId);
  const desiredPolicy = callIcePolicy(iceServers, isTemporaryTurnOnly());
  let pc = null;
  if (
    !refreshIce &&
    prewarmedIncoming &&
    prewarmedIncoming.callId === currentCall?.callId &&
    prewarmedIncoming.policy === desiredPolicy &&
    !prewarmedIncoming.prepareStarted &&
    !prewarmedIncoming.localAnswerPayload &&
    prewarmedIncoming.pc?.signalingState === "stable"
  ) {
    prewarmedIncoming.promoted = true;
    pc = prewarmedIncoming.pc;
    prewarmedIncoming = null;
  } else {
    disposePrewarmedIncoming();
    pc = createPeerConnectionWithRoutePool(iceServers);
  }
  relayCandidateSeen = false;
  const discoveredCandidateTypes = new Set();
  logCallEvent("новый WebRTC создан", `маршрут ${desiredPolicy}`);
  peerConnection = pc;
  setCallRouteAvailability(iceServers);

  if (localStream) {
    for (const track of localStream.getTracks()) {
      if (epoch !== peerCreationEpoch || sessionGen !== callSessionGeneration) {
        pc.close();
        throw new Error("Создание устаревшего аудиосоединения отменено.");
      }
      const sender = pc.addTrack(track, localStream);
      logDiagnostic('Звонки','дорожка добавлена',track.kind==='audio'?'audio':'другое');
      if (track.kind === "audio") {
        // Do not block SDP offer/answer creation waiting for sender encoder tuning.
        void tuneAudioSender(sender, undefined, {
          managedExternally: true,
          stateKey: pc,
          slowNetwork: isSlowNetwork(),
          ultraSlowNetwork: isUltraSlowNetwork(),
          remoteSlowPeer: Boolean(remotePeerOpusHints?.slowPeer),
          remoteMaxBitrate: remotePeerOpusHints?.maxAverageBitrate ?? null,
          initialCeilingBps: callLastCongestedBitrateBps,
          onBitrateChange: handleBitrateChangeEvent
        }).catch(() => {});
      }
    }
  }
  callProfiler.mark("pc_created", profileSessionId);

  bindPeerConnectionListeners(pc, discoveredCandidateTypes, profileSessionId);
  if (epoch !== peerCreationEpoch || sessionGen !== callSessionGeneration) {
    pc.close();
    throw new Error("Создание устаревшего аудиосоединения отменено.");
  }
  return pc;
}

function stopFirstAudioFrameProbe() {
  clearTimeout(firstAudioProbeTimer);
  firstAudioProbeTimer = null;
  firstAudioProbeAttempts = 0;
}

function logProfilerSummaryOnce(sessionId) {
  if (!sessionId || profileLoggedForSessionId === sessionId) return;
  const snapshot = callProfiler.getLatest();
  if (!snapshot || snapshot.id !== sessionId || snapshot.totalConnectMs === null) return;
  const summary = formatCallProfileCompact(snapshot);
  if (!summary) return;
  profileLoggedForSessionId = sessionId;
  logCallEvent("профайлер", summary);
}

function startFirstAudioFrameProbe(pc, sessionId) {
  stopFirstAudioFrameProbe();
  if (!pc || typeof pc.getStats !== "function" || !sessionId) {
    logProfilerSummaryOnce(sessionId);
    return;
  }
  const poll = async () => {
    firstAudioProbeTimer = null;
    if (peerConnection !== pc || activeProfileSessionId !== sessionId || pc.connectionState !== "connected") return;
    firstAudioProbeAttempts += 1;
    try {
      const stats = await pc.getStats();
      if (peerConnection !== pc || activeProfileSessionId !== sessionId) return;
      const route = selectedCallRoute(stats);
      if (route === "через TURN-сервер") callProfiler.setMeta({ route: "turn" }, sessionId);
      else if (route === "прямое соединение") callProfiler.setMeta({ route: "direct" }, sessionId);

      let rttMs = null;
      let inboundPackets = 0;
      stats.forEach((report) => {
        if (report.type === "candidate-pair" && (report.nominated || report.state === "succeeded")) {
          if (typeof report.currentRoundTripTime === "number" && Number.isFinite(report.currentRoundTripTime)) {
            rttMs = report.currentRoundTripTime * 1000;
          }
        }
        const kind = report.kind ?? report.mediaType;
        if (report.type === "inbound-rtp" && kind === "audio" && !report.isRemote) {
          inboundPackets = Math.max(inboundPackets, Number(report.packetsReceived) || 0);
        }
      });
      if (rttMs !== null) callProfiler.setMeta({ rttMs }, sessionId);
      if (inboundPackets > 0) {
        callProfiler.mark("first_audio_frame", sessionId);
        logProfilerSummaryOnce(sessionId);
        return;
      }
    } catch {
      logProfilerSummaryOnce(sessionId);
      return;
    }
    const slow = isSlowNetwork();
    const maxAttempts = slow ? 25 : 50;
    const probeIntervalMs = slow ? 120 : 40;
    if (firstAudioProbeAttempts < maxAttempts) {
      firstAudioProbeTimer = setTimeout(() => void poll(), probeIntervalMs);
    } else {
      logProfilerSummaryOnce(sessionId);
    }
  };
  void poll();
}

function handlePeerConnectionState(pc) {
  logCallEvent("WebRTC состояние", pc.connectionState);
  updateCallDiagnostics(pc);
  syncCallPollingCadence();
  if (pc.connectionState === "connected") {
    callProfiler.mark("pc_connected", activeProfileSessionId);
    startFirstAudioFrameProbe(pc, activeProfileSessionId);
    initialConnectionWatchdog.disarm();
    watchdogExtended = false;
    recoveryGate.reset();
    lastConnectedAt = Date.now();
    if (!callTelemetrySummary) callTelemetrySummary = createFreshCallTelemetry();
    if (!callTelemetrySummary.connectedAt) callTelemetrySummary.connectedAt = lastConnectedAt;
    const recovered = networkRecoveryActive;
    clearAutomaticRecoveryTimers();
    // Do NOT zero recoveryAttempt immediately on a brief ICE/connected flicker:
    // require 8 seconds of sustained connected state so flaky routes escalate to
    // attempt 2 (full PeerConnection rebuild) instead of looping attempt 1 forever.
    clearTimeout(stableRecoveryResetTimer);
    if (recoveryAttempt > 0) {
      const stablePc = pc;
      const stableGen = callSessionGeneration;
      stableRecoveryResetTimer = setTimeout(() => {
        stableRecoveryResetTimer = null;
        if (stableGen === callSessionGeneration && peerConnection === stablePc && isPeerConnected()) {
          recoveryAttempt = 0;
        }
      }, 8_000);
    }
    recoveryWatchdogExtendedForRelay = false;
    networkRecoveryActive = false;
    applyJitterBufferToPeer(pc, jitterController.onConnected({ recovered }));
    if (recovered) {
      const audioSender = pc.getSenders?.().find((candidate) => candidate.track?.kind === "audio");
      if (audioSender) markBitrateNetworkRecovered(audioSender, pc);
    }
    startQualityMonitoring(pc);
    setCallStatus(remotePlaybackBlocked
      ? "Браузер заблокировал воспроизведение. Нажмите «Включить звук»."
      : `Разговор идёт. Режим: ${getSelectedAudioProfile().label}.`);
    if (!audioConnectedOnce) {
      audioConnectedOnce = true;
      logCallEvent("звук соединён");
      playCallCue("connected");
      announce(`Аудиозвонок с ${currentCall?.peer?.displayName ?? "собеседником"} соединён.`);
    } else if (recovered) {
      announce("Связь восстановлена. Разговор продолжается.");
    }
    return;
  }

  if (pc.connectionState === "connecting") {
    callProfiler.mark("pc_connecting", activeProfileSessionId);
    setCallStatus(networkRecoveryActive ? "Восстанавливаю аудио…" : "Соединяю аудио…");
    return;
  }

  if (pc.connectionState === "disconnected") {
    raiseJitterBufferForNetworkStress(pc, "degraded");
    if (getCallSettings().autoRecovery) {
      setCallStatus("Связь нестабильна. Ненадолго увеличиваю аудиобуфер и удерживаю разговор…");
      scheduleAutomaticRecovery(pc, "connection-disconnected");
    } else {
      elements.callResumeButton.hidden = false;
      elements.callResumeButton.textContent = "Восстановить звук";
      setCallStatus("Связь нестабильна. Автовосстановление выключено в настройках.");
    }
    return;
  }

  if (pc.connectionState === "failed") {
    raiseJitterBufferForNetworkStress(pc, "severe");
    if (getCallSettings().autoRecovery) {
      setCallStatus("Связь пропала. Автоматически восстанавливаю аудио через новый сетевой маршрут…");
      void recoverCallConnection({ hard: false, reason: "connection-failed" });
    } else {
      elements.callResumeButton.hidden = false;
      elements.callResumeButton.textContent = "Восстановить звук";
      setCallStatus("Связь пропала. Автовосстановление выключено — нажмите «Восстановить звук».");
    }
  }
}

function handleIceConnectionState(pc) {
  logCallEvent("ICE состояние", pc.iceConnectionState);
  if (pc.iceConnectionState === "checking") {
    callProfiler.mark("ice_checking", activeProfileSessionId);
  } else if (pc.iceConnectionState === "connected" || pc.iceConnectionState === "completed") {
    callProfiler.mark("ice_connected", activeProfileSessionId);
  }
  syncCallPollingCadence();
  if (pc.iceConnectionState === "disconnected") {
    raiseJitterBufferForNetworkStress(pc, "degraded");
    if (getCallSettings().autoRecovery) scheduleAutomaticRecovery(pc, "ice-disconnected");
  } else if (pc.iceConnectionState === "failed") {
    raiseJitterBufferForNetworkStress(pc, "severe");
    if (getCallSettings().autoRecovery) void recoverCallConnection({ hard: false, reason: "ice-failed" });
  }
}

function scheduleAutomaticRecovery(pc, reason) {
  if (!getCallSettings().autoRecovery) return;
  if (disconnectRecoveryTimer || restartInFlight || recoveryPending) return;
  if (!currentCall || currentCall.status !== "accepted") return;
  const sessionGen = callSessionGeneration;
  disconnectRecoveryTimer = setTimeout(() => {
    disconnectRecoveryTimer = null;
    if (sessionGen !== callSessionGeneration) return;
    if (peerConnection !== pc || !currentCall || currentCall.status !== "accepted") return;
    if (!getCallSettings().autoRecovery) return;
    const stillDisconnected = pc.connectionState === "disconnected" ||
      pc.connectionState === "failed" ||
      pc.iceConnectionState === "disconnected" ||
      pc.iceConnectionState === "failed";
    if (stillDisconnected) void recoverCallConnection({ hard: false, reason });
  }, effectiveDisconnectGraceMs());
}

async function recoverCallConnection({ hard, reason, force = false }) {
  if (!currentCall || currentCall.status !== "accepted" || recoveryPending) return;
  if (!force && isPeerConnected() && reason !== "client-reconnect" && reason !== "mic-direction-upgrade") {
    logCallEvent("восстановление пропущено", "соединение уже активно");
    return;
  }
  const terminalFailure = reason === "ice-failed" || reason === "connection-failed";
  const cooldownMs = effectiveRecoveryCooldownMs({ terminalFailure });
  if (restartInFlight || !recoveryGate.admit(currentCall.callId, Date.now(), cooldownMs)) {
    logCallEvent("восстановление пропущено", "ожидаю текущую попытку");
    return;
  }

  const sessionGen = callSessionGeneration;
  const targetCallId = currentCall.callId;
  clearTimeout(disconnectRecoveryTimer);
  disconnectRecoveryTimer = null;
  recoveryWatchdogExtendedForRelay = false;
  networkRecoveryActive = true;
  // Always increment recoveryAttempt and escalate to full PeerConnection rebuild on attempt >= 2,
  // preventing infinite "попытка 1, обновление ice" loops when a dead ICE/TURN transport refuses soft restart.
  const nextAttempt = recoveryAttempt + 1;
  const effectiveHard = Boolean(hard) || nextAttempt >= 2;
  recoveryAttempt = effectiveHard ? Math.max(2, nextAttempt) : nextAttempt;
  if (!callTelemetrySummary) callTelemetrySummary = createFreshCallTelemetry();
  callTelemetrySummary.recoveries += 1;
  logCallEvent("восстановление", `попытка ${recoveryAttempt}, ${effectiveHard ? "пересоздание" : "обновление ice"}`);
  callProfiler.mark("ice_restart_triggered", activeProfileSessionId, { meta: String(reason || "recovery") });
  raiseJitterBufferForNetworkStress(peerConnection, effectiveHard ? "severe" : "degraded");
  setCallStatus(effectiveHard
    ? "Первый маршрут не восстановился. Перестраиваю соединение и обновляю STUN/TURN…"
    : "Сеть прервалась. Восстанавливаю звонок автоматически…");

  try {
    if (currentCall.direction === "outgoing") {
      // Refresh TURN on rebuild when fast, or when slow and cache is older than 2 min / attempt >= 3,
      // avoiding wasted 2.7s GET /calls/ice stalls on 66 kbps when TURN creds were just fetched.
      const slow = isSlowNetwork();
      const shouldRefreshIce = !hasFreshTurnCache(effectiveHard ? 120_000 : 480_000) ||
        force ||
        reason === "missing-turn-relay" ||
        (effectiveHard && (!slow || recoveryAttempt >= 3)) ||
        (!slow && (reason === "initial-connection-timeout" || terminalFailure));
      await restartOffer({ rebuild: effectiveHard, refreshIce: shouldRefreshIce, automatic: true, reason, force });
    } else {
      await sendSignal("resume", {
        reason,
        mode: effectiveHard ? "rebuild" : "ice-restart"
      });
    }
  } catch {
    // The network may still be completely offline. The watchdog retries with a fresh route.
  } finally {
    if (sessionGen === callSessionGeneration && currentCall?.callId === targetCallId && !isPeerConnected()) {
      armRecoveryWatchdog();
    }
  }
}

function armRecoveryWatchdog(overrideDelayMs = null) {
  clearTimeout(recoveryWatchdogTimer);
  const sessionGen = callSessionGeneration;
  const delayMs = Number.isFinite(overrideDelayMs) && overrideDelayMs > 0
    ? overrideDelayMs
    : effectiveRecoveryWatchdogMs();
  recoveryWatchdogTimer = setTimeout(() => {
    recoveryWatchdogTimer = null;
    if (sessionGen !== callSessionGeneration) return;
    if (!currentCall || currentCall.status !== "accepted" || recoveryPending) return;
    if (isPeerConnected()) {
      clearAutomaticRecoveryTimers();
      recoveryAttempt = 0;
      recoveryWatchdogExtendedForRelay = false;
      networkRecoveryActive = false;
      return;
    }
    // If a fresh TURN relay candidate just arrived while WebRTC is actively checking/connecting,
    // grant one short 5s grace extension instead of tearing down an almost-connected handover.
    const relayJustArrived = lastRelayActivityAt > 0 && (Date.now() - lastRelayActivityAt) <= RELAY_IN_PROGRESS_WATCHDOG_GRACE_MS;
    const activelyChecking = peerConnection &&
      (peerConnection.iceConnectionState === "checking" || peerConnection.connectionState === "connecting");
    if (!recoveryWatchdogExtendedForRelay && relayJustArrived && activelyChecking) {
      recoveryWatchdogExtendedForRelay = true;
      logCallEvent("ожидание подключения", "медленная сеть, жду ICE");
      armRecoveryWatchdog(RELAY_IN_PROGRESS_WATCHDOG_GRACE_MS);
      return;
    }
    // Do not strand an active call in a manual retry loop. If the radio went
    // offline, the "online" handler will resume; otherwise renegotiate on
    // a fresh ICE route with bounded pacing until sound returns or call ends.
    if (navigator.onLine === false) {
      setCallStatus("Соединение с интернетом отсутствует. Автоматически продолжу после подключения.");
      return;
    }
    if (recoveryAttempt >= 3 && !hasTurnRelay()) {
      // ICE restarts cannot punch through every symmetric NAT without TURN.
      // Warn honestly and avoid repeatedly tearing down a route on unchanged
      // connectivity. Still retry on a slower cadence and immediately online.
      setCallStatus("Прямое соединение не устанавливается, резервный TURN-сервер пока не настроен. Ожидаю новый сетевой маршрут…");
      recoveryWatchdogTimer = setTimeout(() => {
        recoveryWatchdogTimer = null;
        if (sessionGen === callSessionGeneration && currentCall?.status === "accepted" && !recoveryPending && !isPeerConnected())
          void recoverCallConnection({ hard: true, reason: "stun-only-retry" });
      }, 35_000);
      return;
    }
    // On slow Edge links, try soft ICE restart before destructive PeerConnection teardown.
    const shouldRebuild = isSlowNetwork() ? recoveryAttempt >= 2 : true;
    setCallStatus("Звук пока не вернулся. Проверяю новое соединение автоматически, звонок сохраняется…");
    void recoverCallConnection({ hard: shouldRebuild, reason: "recovery-watchdog" });
  }, delayMs);
}

function hasTurnRelay() {
  return (lastIceServers ?? []).some(server => {
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    return urls.some(url => typeof url === "string" && /^turns?:/i.test(url));
  });
}

function isPeerConnected() {
  if (isGroupCall(currentCall)) {
    if (!groupPeers.size) return true;
    for (const entry of groupPeers.values()) {
      const state = entry.pc?.connectionState;
      const iceState = entry.pc?.iceConnectionState;
      if (state !== "connected" && iceState !== "connected" && iceState !== "completed") return false;
    }
    return true;
  }
  return peerConnection?.connectionState === "connected" || peerConnection?.iceConnectionState === "connected" ||
    peerConnection?.iceConnectionState === "completed";
}

function clearAutomaticRecoveryTimers() {
  clearTimeout(disconnectRecoveryTimer);
  clearTimeout(recoveryWatchdogTimer);
  clearTimeout(missingRelayRecoveryTimer);
  clearTimeout(stableRecoveryResetTimer);
  disconnectRecoveryTimer = null;
  recoveryWatchdogTimer = null;
  missingRelayRecoveryTimer = null;
  stableRecoveryResetTimer = null;
}

function startQualityMonitoring(pc) {
  stopQualityMonitoring();
  silentMediaStallTicks = 0;
  lastTransportActivitySnapshot = null;
  qualityMonitorTimer = setInterval(() => void sampleInboundAudioQuality(pc), QUALITY_SAMPLE_MS);
  void sampleInboundAudioQuality(pc);
}

function stopQualityMonitoring() {
  clearInterval(qualityMonitorTimer);
  qualityMonitorTimer = null;
  lastInboundAudioStats = null;
  lastSelectedCallRoute = null;
  silentMediaStallTicks = 0;
  lastTransportActivitySnapshot = null;
}

function startGroupQualityMonitoring() {
  if (groupQualityMonitorTimer || !groupPeers.size) return;
  groupQualityMonitorTimer = setInterval(() => void sampleGroupAudioQuality(), QUALITY_SAMPLE_MS);
}

function stopGroupQualityMonitoring() {
  clearInterval(groupQualityMonitorTimer);
  groupQualityMonitorTimer = null;
}

async function sampleGroupAudioQuality() {
  if (!currentCall || !isGroupCall(currentCall) || !groupPeers.size) {
    stopGroupQualityMonitoring();
    return;
  }
  const settings = getCallSettings();
  const profile = getSelectedAudioProfile();
  const slowNetwork = isSlowNetwork();
  const ultraSlowNetwork = isUltraSlowNetwork();
  const peerCount = Math.max(1, groupPeers.size);
  for (const entry of groupPeers.values()) {
    const pc = entry.pc;
    if (!pc || pc.connectionState !== "connected" || typeof pc.getStats !== "function") continue;
    const sender = pc.getSenders?.().find((candidate) => candidate.track?.kind === "audio");
    if (!sender) continue;
    try {
      const stats = await pc.getStats();
      await stepAdaptiveBitrateWithStats(sender, profile, stats, {
        enabled: settings.smartAutoBitrate,
        stateKey: pc,
        slowNetwork,
        ultraSlowNetwork,
        peerCount,
        onNetworkHealth: handleWebRtcNetworkHealth,
        onBitrateChange: handleBitrateChangeEvent
      });
    } catch {}
  }
}

async function sampleInboundAudioQuality(pc) {
  if (peerConnection !== pc || pc.connectionState !== "connected" || typeof pc.getStats !== "function") return;
  try {
    const settings = getCallSettings();
    const stats = await pc.getStats();
    const audioSender = pc.getSenders?.().find((candidate) => candidate.track?.kind === "audio");
    if (audioSender) {
      await stepAdaptiveBitrateWithStats(audioSender, getSelectedAudioProfile(), stats, {
        enabled: settings.smartAutoBitrate,
        stateKey: pc,
        slowNetwork: isSlowNetwork(),
        ultraSlowNetwork: isUltraSlowNetwork(),
        remoteSlowPeer: Boolean(remotePeerOpusHints?.slowPeer),
        remoteMaxBitrate: remotePeerOpusHints?.maxAverageBitrate ?? null,
        ptimeMs: remotePeerOpusHints?.ptimeMs ?? undefined,
        onNetworkHealth: handleWebRtcNetworkHealth,
        onBitrateChange: handleBitrateChangeEvent
      });
    }
    let inbound = null;
    let pairRttMs = null;
    let pairResponsesReceived = null;
    let pairBytesReceived = null;
    stats.forEach((report) => {
      const kind = report.kind ?? report.mediaType;
      if (!inbound && report.type === "inbound-rtp" && kind === "audio" && !report.isRemote) inbound = report;
      if (report.type === "candidate-pair" && (report.selected || (report.nominated && report.state === "succeeded"))) {
        if (Number.isFinite(Number(report.currentRoundTripTime)) && Number(report.currentRoundTripTime) >= 0) {
          pairRttMs = Math.round(Number(report.currentRoundTripTime) * 1000);
        }
        if (Number.isFinite(Number(report.responsesReceived)) && Number(report.responsesReceived) >= 0) {
          pairResponsesReceived = Number(report.responsesReceived);
        }
        if (Number.isFinite(Number(report.bytesReceived)) && Number(report.bytesReceived) >= 0) {
          pairBytesReceived = Number(report.bytesReceived);
        }
      }
    });

    const prevTransport = lastTransportActivitySnapshot;
    lastTransportActivitySnapshot = {
      responsesReceived: pairResponsesReceived,
      bytesReceived: pairBytesReceived
    };
    const transportAlive = Boolean(
      prevTransport && (
        (pairResponsesReceived !== null && prevTransport.responsesReceived !== null && pairResponsesReceived > prevTransport.responsesReceived) ||
        (pairBytesReceived !== null && prevTransport.bytesReceived !== null && pairBytesReceived > prevTransport.bytesReceived)
      )
    );

    let actualBufferDelayMs = null;
    let currentLossPct = null;
    let currentJitterMs = null;
    if (inbound) {
      const current = {
        id: inbound.id,
        packetsReceived: Number(inbound.packetsReceived) || 0,
        packetsLost: Number(inbound.packetsLost) || 0,
        jitterMs: Math.max(0, (Number(inbound.jitter) || 0) * 1000),
        jitterBufferDelay: Number.isFinite(Number(inbound.jitterBufferDelay)) ? Number(inbound.jitterBufferDelay) : null,
        jitterBufferEmittedCount: Number.isFinite(Number(inbound.jitterBufferEmittedCount)) ? Number(inbound.jitterBufferEmittedCount) : null,
        concealedSamples: Number.isFinite(Number(inbound.concealedSamples)) ? Number(inbound.concealedSamples) : null,
        totalSamplesReceived: Number.isFinite(Number(inbound.totalSamplesReceived)) ? Number(inbound.totalSamplesReceived) : null
      };
      currentJitterMs = Math.round(current.jitterMs);
      const previous = lastInboundAudioStats;
      lastInboundAudioStats = current;

      if (previous && previous.id === current.id) {
        const receivedDelta = Math.max(0, current.packetsReceived - previous.packetsReceived);
        const lostDelta = Math.max(0, current.packetsLost - previous.packetsLost);
        const packetDelta = receivedDelta + lostDelta;
        const lossRate = packetDelta > 0 ? lostDelta / packetDelta : 0;
        currentLossPct = Math.round(lossRate * 100);
        const postReconnectSilent = Boolean(
          lastConnectedAt > 0 &&
          lastInboundPacketAt < lastConnectedAt &&
          (Date.now() - lastConnectedAt) >= 10_000
        );
        if (receivedDelta > 0 || (transportAlive && !postReconnectSilent)) {
          if (receivedDelta > 0) lastInboundPacketAt = Date.now();
          silentMediaStallTicks = 0;
        } else if ((lastInboundPacketAt > 0 || postReconnectSilent) && !restartInFlight && !recoveryPending) {
          // Trigger recovery when BOTH inbound RTP and STUN transport go silent (UDP blackhole),
          // OR when ZERO inbound audio packets arrive for >=10s after a reconnect (dead post-recovery
          // media pipeline where STUN keepalives still pass). Active connections where a remote iOS
          // mic simply paused in background (lastInboundPacketAt >= lastConnectedAt) stay untouched.
          silentMediaStallTicks += 1;
          const stallThreshold = postReconnectSilent ? 3 : (isSlowNetwork() ? 12 : 8);
          const nowMs = Date.now();
          if (
            silentMediaStallTicks >= stallThreshold &&
            settings.autoRecovery &&
            (nowMs - lastMediaStallRecoveryAt) >= 30_000
          ) {
            silentMediaStallTicks = 0;
            lastMediaStallRecoveryAt = nowMs;
            logCallEvent("восстановление", "маршрут изменился");
            void recoverCallConnection({ hard: postReconnectSilent, reason: "media-stall", force: true });
          }
        }

        if (
          current.jitterBufferDelay !== null &&
          previous.jitterBufferDelay !== null &&
          current.jitterBufferEmittedCount !== null &&
          previous.jitterBufferEmittedCount !== null
        ) {
          const dDelay = Math.max(0, current.jitterBufferDelay - previous.jitterBufferDelay);
          const dEmitted = current.jitterBufferEmittedCount - previous.jitterBufferEmittedCount;
          if (dEmitted > 0) {
            actualBufferDelayMs = (dDelay / dEmitted) * 1000;
          }
        }

        let concealedRatio = null;
        if (
          current.concealedSamples !== null &&
          previous.concealedSamples !== null &&
          current.totalSamplesReceived !== null &&
          previous.totalSamplesReceived !== null
        ) {
          const dConcealed = Math.max(0, current.concealedSamples - previous.concealedSamples);
          const dSamples = current.totalSamplesReceived - previous.totalSamplesReceived;
          if (dSamples > 0) {
            concealedRatio = Math.min(1, dConcealed / dSamples);
          }
        }

        const slow = isSlowNetwork();
        const ultraSlow = isUltraSlowNetwork();
        const transition = jitterController.onStatsSample({
          lossRate,
          jitterMs: current.jitterMs,
          packetDelta,
          actualBufferDelayMs,
          concealedRatio,
          autoDelayDrain: settings.autoDelayDrain,
          slowNetwork: slow,
          ptimeMs: ultraSlow ? 60 : (slow ? 40 : 20)
        });
        applyJitterBufferToPeer(pc, transition);

        if (jitterController.consumeFlushRequest()) {
          flushRemoteAudioElementBuffer(pc, actualBufferDelayMs);
        }

        // Downlink congestion brake: if the remote peer (e.g. Wi-Fi "music" 192 kbps)
        // is flooding our narrow downlink (66 kbps / EDGE) so our playout buffer or RTT
        // is exploding, send one lightweight bitrate-cap hint so the remote sender drops
        // to 14-20 kbps immediately instead of pouring 100+ KB into the queue.
        const recvSnap = getAdaptiveBitrateSnapshot(audioSender, pc);
        const rxKbps = recvSnap?.actualRecvKbps ?? null;
        const acuteDownlinkOverload = Boolean(
          settings.smartAutoBitrate &&
          currentCall?.status === "accepted" &&
          !isGroupCall(currentCall) &&
          rxKbps !== null &&
          rxKbps >= 32 &&
          (
            (Number.isFinite(actualBufferDelayMs) && actualBufferDelayMs >= 650) ||
            (pairRttMs !== null && pairRttMs >= 700) ||
            lossRate >= 0.08
          )
        );
        if (acuteDownlinkOverload && (Date.now() - lastBitrateHintSentAt) >= 12_000) {
          lastBitrateHintSentAt = Date.now();
          const severeOverload = Boolean(
            (pairRttMs !== null && pairRttMs >= 1_500) ||
            (Number.isFinite(actualBufferDelayMs) && actualBufferDelayMs >= 1_200) ||
            lossRate >= 0.15
          );
          void sendSignal("hint", {
            type: "bitrate-cap",
            maxBitrate: severeOverload ? 14_000 : 20_000,
            ttlMs: 20_000
          }).catch(() => {});
        }
      } else if (current.packetsReceived > 0) {
        lastInboundPacketAt = Date.now();
      }
    }

    if (peerConnection === pc && currentCall) {
      const bitrateSnapshot = getAdaptiveBitrateSnapshot(audioSender, pc);
      const inboundQuiet = Boolean(lastInboundPacketAt > 0 && (Date.now() - lastInboundPacketAt) >= 3_000);
      const bufferDelay = actualBufferDelayMs ?? (inboundQuiet ? null : jitterController.lastActualBufferDelayMs);
      elements.callDiagnosticsText.textContent = describeCallDiagnostics(pc, stats, {
        bitrateSnapshot,
        bufferDelayMs: bufferDelay,
        bufferMode: jitterController.mode
      });
      const selected = selectedCallRoute(stats);
      const routeShort = selected === "через TURN-сервер"
        ? "turn"
        : (selected === "прямое соединение" ? "прямой" : "");
      if (selected !== lastSelectedCallRoute && selected !== "определяется") {
        lastSelectedCallRoute = selected;
        logCallEvent("проверка качества", selected === "через TURN-сервер" ? "маршрут turn" : "маршрут прямой");
      }

      if (!callTelemetrySummary) callTelemetrySummary = createFreshCallTelemetry();
      if (bitrateSnapshot?.currentBitrate) {
        callTelemetrySummary.minBitrate = Math.min(callTelemetrySummary.minBitrate, bitrateSnapshot.currentBitrate);
        callTelemetrySummary.maxBitrate = Math.max(callTelemetrySummary.maxBitrate, bitrateSnapshot.currentBitrate);
        callTelemetrySummary.sumBitrate += bitrateSnapshot.currentBitrate;
        callTelemetrySummary.bitrateSamples += 1;
      }
      if (currentLossPct !== null) {
        callTelemetrySummary.peakLossPct = Math.max(callTelemetrySummary.peakLossPct, currentLossPct);
      }
      if (pairRttMs !== null) {
        callTelemetrySummary.sumRttMs += pairRttMs;
        callTelemetrySummary.rttSamples += 1;
      }
      if (Number.isFinite(bufferDelay)) {
        callTelemetrySummary.peakBufferMs = Math.max(callTelemetrySummary.peakBufferMs, bufferDelay);
      }
      if (routeShort) callTelemetrySummary.route = routeShort;

      const nowMs = Date.now();
      if (nowMs - lastTelemetryLoggedAt >= 5_000) {
        lastTelemetryLoggedAt = nowMs;
        const fields = [];
        if (bitrateSnapshot?.currentBitrate) {
          fields.push(`цель ${Math.round(bitrateSnapshot.currentBitrate / 1000)} кбит/с`);
        }
        if (bitrateSnapshot?.actualSentKbps !== null && bitrateSnapshot?.actualSentKbps !== undefined) {
          fields.push(`отпр ${bitrateSnapshot.actualSentKbps}`);
        }
        if (bitrateSnapshot?.actualRecvKbps !== null && bitrateSnapshot?.actualRecvKbps !== undefined) {
          fields.push(`приём ${bitrateSnapshot.actualRecvKbps}`);
        }
        if (currentLossPct !== null) fields.push(`потери ${currentLossPct}%`);
        if (pairRttMs !== null) fields.push(`RTT ${pairRttMs} мс`);
        if (currentJitterMs !== null) fields.push(`джиттер ${currentJitterMs} мс`);
        if (Number.isFinite(bufferDelay)) fields.push(`буфер ${Math.round(bufferDelay)} мс`);
        if (routeShort) fields.push(routeShort);
        if (fields.length) logCallEvent("телеметрия", fields.join(", "));
      }
    }
  } catch {
    // getStats and jitterBufferTarget are optional enhancements; WebRTC keeps its own jitter buffer without them.
  }
}

function flushRemoteAudioElementBuffer(pc, observedDelayMs = null) {
  if (peerConnection !== pc || !currentCall || remoteAudioStopping) return;
  // Never detach/rebind audio.srcObject while ICE or connection recovery is active:
  // interrupting WebKit/Chromium media pipelines mid-handover can lock inbound audio at 0 kbps.
  if (networkRecoveryActive || restartInFlight || pc.connectionState !== "connected" || (pc.iceConnectionState !== "connected" && pc.iceConnectionState !== "completed")) {
    return;
  }
  const audioEl = elements.callRemoteAudio;
  if (!audioEl || remotePlaybackBlocked) return;
  const receiver = pc.getReceivers?.().find((candidate) => candidate.track?.kind === "audio" && candidate.track.readyState === "live");
  const track = receiver?.track ?? audioEl.srcObject?.getAudioTracks?.()[0];
  if (!track || track.readyState !== "live") return;
  if (callTelemetrySummary) callTelemetrySummary.flushes += 1;
  logCallEvent(
    "буфер звука",
    Number.isFinite(observedDelayMs)
      ? `сброс зависшей задержки (${Math.round(observedDelayMs)} мс)`
      : "сброс зависшей задержки"
  );
  if (receiver) applyJitterBufferTarget(receiver, 0);
  // In Chromium (where jitterBufferTarget is supported), detaching and rebinding
  // audioEl.srcObject does not reset NetEQ and only injects audible chops on EDGE.
  // Keep NetEQ draining via jitterBufferTarget=0 unless delay is catastrophically hung.
  const supportsTargetDrain = Boolean(receiver && ("jitterBufferTarget" in receiver));
  if (supportsTargetDrain && Number.isFinite(observedDelayMs) && observedDelayMs < 2_200) {
    return;
  }
  const wasStopping = remoteAudioStopping;
  remoteAudioStopping = true;
  try {
    const freshStream = new MediaStream([track]);
    audioEl.srcObject = null;
    audioEl.srcObject = freshStream;
    void Promise.resolve().then(() => audioEl.play()).catch(() => {});
  } catch {
    // Never interrupt an active call if browser rejects rapid srcObject rebind.
  } finally {
    remoteAudioStopping = wasStopping;
  }
}

function raiseJitterBufferForNetworkStress(pc, severity) {
  if (!pc) return;
  const transition = jitterController.onNetworkStress(severity);
  applyJitterBufferToPeer(pc, transition);
}

function applyJitterBufferToPeer(pc, transition) {
  if (!transition) return;
  if (transition.changed) {
    logCallEvent("буфер звука", formatJitterBufferLabel(transition.targetMs));
  }
  for (const receiver of pc?.getReceivers?.() ?? []) {
    if (receiver.track?.kind === "audio") {
      applyJitterBufferTarget(receiver, transition.targetMs);
    }
  }
}

function applyAudioProfileDuringCall() {
  const epoch = ++profileSwitchEpoch;
  const profile = getSelectedAudioProfile();
  // Queuing rather than racing gUM requests avoids Android's old settings
  // appearing to apply only on the *next* quality change.
  profileSwitchQueue = profileSwitchQueue.catch(() => {}).then(async () => {
    if (epoch !== profileSwitchEpoch) return;
    const oldStream = localStream;
    const track = oldStream?.getAudioTracks?.()[0];
    if (!track || !currentCall) return;
    const callId = currentCall.callId;
    const pc = peerConnection;
    const primarySender = pc?.getSenders?.().find((candidate) => candidate.track?.kind === "audio");
    const groupSenders = [...groupPeers.values()]
      .map((entry) => entry.pc?.getSenders?.().find((candidate) => candidate.track?.kind === "audio"))
      .filter(Boolean);
    const sender = primarySender ?? groupSenders[0] ?? null;
    logDiagnostic("Микрофон", "переключение в звонке", profile.id);
    const trace = (stage, detail = "") => logDiagnostic("Микрофон", stage, detail);
    try {
      const switchResult = await switchCallAudioProfile({
        oldStream, sender,
        acquire: () => acquireFilteredCallMic(profile.id, Boolean(censorSession(oldStream))),
        applyExisting: (oldTrack) => applySelectedAudioProfileToTrack(rawCensorTrack(oldTrack), profile.id),
        isCurrent: () => epoch === profileSwitchEpoch && currentCall?.callId === callId &&
          peerConnection === pc && localStream === oldStream,
        muted, trace
      });
      if (switchResult.status === "stale") { trace("переключение пропущено"); return; }
      if (switchResult.captureError) logDiagnostic("Микрофон", "новая дорожка недоступна", switchResult.captureError);
      if (switchResult.status === "failed") {
        logDiagnostic("Микрофон", "ошибка переключения", switchResult.fallbackError);
        announce(`Не удалось переключить режим «${profile.label}». Предыдущий звук сохранён.`);
        return;
      }
      if (switchResult.status === "replaced") {
        localStream = switchResult.stream;
        attachLocalTrackListeners(localStream);
        // Replace the track on all additional group call peer senders too.
        for (const extraSender of groupSenders) {
          if (extraSender !== sender && typeof extraSender.replaceTrack === "function") {
            try { await extraSender.replaceTrack(switchResult.track); } catch {}
          }
        }
      }
      const result = switchResult.status === "replaced"
        ? updateAudioProfileStatus(rawCensorTrack(switchResult.track), profile.id)
        : switchResult.result;
      if (epoch !== profileSwitchEpoch || currentCall?.callId !== callId) return;
      const allSenders = [...new Set([primarySender, ...groupSenders].filter(Boolean))];
      for (const activeSender of allSenders) {
        trace("настройка кодировщика начало");
        const activePc = activeSender === primarySender
          ? pc
          : [...groupPeers.values()].find((entry) => entry.pc?.getSenders?.().includes(activeSender))?.pc;
        try {
          await tuneAudioSender(activeSender, profile.id, {
            managedExternally: true,
            stateKey: activePc ?? activeSender,
            slowNetwork: isSlowNetwork(),
            ultraSlowNetwork: isUltraSlowNetwork(),
            remoteSlowPeer: activePc === pc ? Boolean(remotePeerOpusHints?.slowPeer) : false,
            remoteMaxBitrate: activePc === pc ? (remotePeerOpusHints?.maxAverageBitrate ?? null) : null,
            peerCount: isGroupCall(currentCall) ? Math.max(1, groupPeers.size) : 1,
            preserveCurrent: true,
            onBitrateChange: handleBitrateChangeEvent
          });
          trace("настройка кодировщика успешно");
        } catch (error) {
          trace("настройка кодировщика ошибка", diagnosticErrorName(error));
        }
      }
      const partial = switchResult.status === "fallback" || result?.mismatches?.length || result?.unknown?.length;
      logDiagnostic("Микрофон", partial ? "режим применён частично" : "режим применён", profile.id);
      announce(partial
        ? `Режим «${profile.label}» применён к действующему микрофону, но браузер не подтвердил все параметры.`
        : `Режим звука «${profile.label}» применён к текущему микрофону.`);
    } catch (error) {
      trace("непредвиденная ошибка переключения", mediaErrorCategory(error));
      logDiagnostic("Микрофон", "ошибка переключения", mediaErrorCategory(error));
      if (currentCall?.callId === callId) announce(`Не удалось переключить режим звука во время звонка: ${friendlyMediaError(error)}.`);
    }
  });
  return profileSwitchQueue;
}

async function sendSignal(kind, payload, { targetUserId = null } = {}) {
  if (!currentCall) return;
  // Capture the current call so an old request cannot mutate the next one's cursor.
  const sendingCallId = currentCall.callId;
  const path = callPath("/signals");
  const retries = kind === "hint" ? 0 : (kind === "ice" ? 1 : 2);
  const body = targetUserId ? { kind, payload, targetUserId } : { kind, payload };
  const signal = (kind === "resume" || kind === "hint") ? ensureCallAbortSignal() : ensureNegotiationAbortSignal();
  try {
    const result = await api(path, {
      method: "POST",
      retries,
      timeoutMs: kind === "hint" ? 10_000 : (isSlowNetwork() ? 12_000 : 8_000),
      optional: kind === "hint",
      signal,
      body: JSON.stringify(body)
    });
    if (currentCall?.callId !== sendingCallId) return;
    if (result.signal?.sequence) processedSignalSequences.add(result.signal.sequence);
    if (kind !== "ice") logCallEvent("сигнал отправлен", kind);
  } catch (error) {
    if (error?.name === "AbortError" || kind === "hint") return;
    if (currentCall?.callId === sendingCallId)
      logCallEvent("сигнал ошибка", `${kind}, ${String(error?.name || "network")}`);
    throw error;
  }
}

async function flushIceCandidateBatch(signals) {
  if (!currentCall || !Array.isArray(signals) || !signals.length) return;
  const profileSessionId = activeProfileSessionId;
  const markedFlush = callProfiler.mark("first_ice_flush_start", profileSessionId, { meta: String(signals.length) });
  if (markedFlush) callProfiler.setMeta({ firstIceBatchSize: signals.length }, profileSessionId);
  if (signals.length === 1) {
    try {
      await sendSignal("ice", signals[0].payload);
      if (markedFlush) callProfiler.mark("first_ice_flush_done", profileSessionId);
    } catch {
      // Already logged by sendSignal; a closed call or offline radio may reject late candidates.
    }
    return;
  }
  const sendingCallId = currentCall.callId;
  const path = callPath("/signals");
  try {
    const result = await api(path, {
      method: "POST",
      retries: 1,
      timeoutMs: isSlowNetwork() ? 12_000 : 8_000,
      signal: ensureNegotiationAbortSignal(),
      body: JSON.stringify({ signals })
    });
    if (markedFlush) callProfiler.mark("first_ice_flush_done", profileSessionId);
    if (currentCall?.callId !== sendingCallId) return;
    for (const signal of result.signals ?? []) {
      if (signal?.sequence) processedSignalSequences.add(signal.sequence);
    }
  } catch (error) {
    if (currentCall?.callId === sendingCallId && error?.name !== "AbortError")
      logCallEvent("сигнал ошибка", `ice, ${String(error?.name || "network")}`);
  }
}

async function prepareRecoveryCursor() {
  if (!currentCall || currentCall.status !== "accepted") return;
  try {
    const result = await api(`${callPath("/signals")}?after=0`);
    for (const signal of result.signals ?? []) {
      const sequence = Number(signal.sequence) || 0;
      if (sequence > 0) processedSignalSequences.add(sequence);
      signalPollCursor = Math.max(signalPollCursor, sequence);
    }
  } catch {
    // Resume itself still creates a fresh negotiation if history lookup fails.
  }
}

function enqueueSignal(signal) {
  const job = signalProcessingQueue.then(() => processSignal(signal));
  signalProcessingQueue = job.then(() => {}, () => {});
  return job;
}

async function processSignal(signal) {
  if (!currentCall || signal.callId !== currentCall.callId) return true;
  if (signal.senderUserId === account?.userId || processedSignalSequences.has(signal.sequence)) return true;
  if (isGroupCall(currentCall)) {
    return processGroupSignal(signal);
  }
  const processingCallId = currentCall.callId;
  if (signal.kind !== "ice") logCallEvent("сигнал получен", signal.kind);
  try {
    if (signal.kind === "hint") {
      if (signal.payload?.type === "bitrate-cap" && peerConnection) {
        const audioSender = peerConnection.getSenders?.().find((candidate) => candidate.track?.kind === "audio");
        if (audioSender) {
          const requestedCap = Number(signal.payload?.maxBitrate);
          const requestedTtl = Number(signal.payload?.ttlMs);
          await applyRemoteBitrateHint(audioSender, {
            maxBitrate: Number.isFinite(requestedCap) && requestedCap >= 6_000 ? requestedCap : 16_000,
            ttlMs: Number.isFinite(requestedTtl) && requestedTtl >= 5_000 ? requestedTtl : 20_000,
            reason: "ограничение от собеседника"
          }, peerConnection);
        }
      }
      processedSignalSequences.add(signal.sequence);
      return true;
    }

    if (signal.kind === "resume") {
      if (currentCall.direction === "outgoing" && !recoveryPending) {
        const hard = signal.payload?.mode === "rebuild";
        const reason = typeof signal.payload?.reason === "string" ? signal.payload.reason : "peer-reconnect";
        const isManualClientReconnect = reason === "client-reconnect";
        const isPeerMediaStall = reason === "media-stall" || reason === "inbound-audio-stall";
        const createdAt = Number(signal.createdAt) || 0;
        const healthyAudio = isAudioFlowingRecently();
        // A resume created AFTER we already connected (createdAt > lastConnectedAt + 5s)
        // is a fresh request from a peer whose side genuinely dropped (e.g. one-sided
        // ICE disconnected or unidirectional media loss), NOT a delayed stale signal.
        const isFreshPostConnectResume = Boolean(createdAt > 0 && lastConnectedAt > 0 && createdAt > lastConnectedAt + 5_000);
        const isStaleDuringHealthyCall = isPeerConnected() &&
          !isManualClientReconnect &&
          !isPeerMediaStall &&
          !isFreshPostConnectResume &&
          (healthyAudio || !hard);
        const alreadyNegotiatingFreshOffer = Boolean(
          networkRecoveryActive &&
          !isManualClientReconnect &&
          !isPeerMediaStall &&
          peerConnection &&
          (peerConnection.iceConnectionState === "checking" || peerConnection.connectionState === "connecting") &&
          lastOfferSentAt > 0 &&
          (Date.now() - lastOfferSentAt) < 15_000
        );
        if (isStaleDuringHealthyCall || alreadyNegotiatingFreshOffer) {
          logCallEvent("восстановление пропущено", alreadyNegotiatingFreshOffer ? "ожидаю текущую попытку" : (healthyAudio ? "аудиопоток активен" : "соединение уже активно"));
        } else {
          await recoverCallConnection({
            hard: isSlowNetwork() && !isManualClientReconnect && !hard ? false : hard,
            reason,
            force: isManualClientReconnect || isPeerMediaStall || isFreshPostConnectResume
          });
        }
      }
      processedSignalSequences.add(signal.sequence);
      return true;
    }

    const recoveryMode = signal.payload?.recoveryMode;
    const profileSessionId = activeProfileSessionId;
    const sessionGen = callSessionGeneration;
    if (signal.kind === "offer") callProfiler.mark("offer_received", profileSessionId);
    else if (signal.kind === "answer") callProfiler.mark("answer_received", profileSessionId);
    else if (signal.kind === "ice") callProfiler.mark("first_remote_ice", profileSessionId);
    let pc = await ensurePeerConnection();
    if (sessionGen !== callSessionGeneration || currentCall?.callId !== processingCallId || pc !== peerConnection) return true;
    if (signal.kind === "offer") {
      const incomingNegotiation = signal.payload?.negotiationId ?? null;
      // A repeated WebSocket + polling delivery must not rebuild twice.
      if (incomingNegotiation && incomingNegotiation === remoteNegotiationId &&
          pc.remoteDescription?.sdp === signal.payload.sdp) {
        processedSignalSequences.add(signal.sequence);
        return true;
      }
      const peerTransportFailed = pc.iceConnectionState === "failed" || pc.connectionState === "failed";
      if (recoveryMode === "rebuild" || peerTransportFailed) {
        const pendingCandidates = remoteCandidates;
        cleanupPeerConnection();
        remoteCandidates = pendingCandidates;
        pc = await ensurePeerConnection({ refreshIce: !isSlowNetwork() || !hasFreshTurnCache(120_000) });
        if (sessionGen !== callSessionGeneration || currentCall?.callId !== processingCallId || pc !== peerConnection) return true;
      } else if (pc.signalingState !== "stable") {
        const pendingCandidates = remoteCandidates;
        cleanupPeerConnection();
        remoteCandidates = pendingCandidates;
        pc = await ensurePeerConnection();
        if (sessionGen !== callSessionGeneration || currentCall?.callId !== processingCallId || pc !== peerConnection) return true;
      }
      remoteNegotiationId = incomingNegotiation;
      abortNegotiationRequests();
      iceBatcher.clear();
      applyRemoteOpusHintsToPeer(pc, signal.payload.sdp);
      await pc.setRemoteDescription({ type: signal.payload.type, sdp: signal.payload.sdp });
      callProfiler.mark("offer_remote_set", profileSessionId);
      logCallEvent("SDP предложение", "принято");
      // Ensure bidirectional audio is negotiated even if iOS microphone capture is
      // still initializing in parallel; replaceTrack attaches the mic seamlessly.
      ensureAudioTransceiverSendRecv(pc);
      if (localStream) {
        await attachLocalStreamToPeerConnection(pc, localStream, profileSessionId);
      }
      callProfiler.mark("answer_create_start", profileSessionId);
      const pauseIceForAnswer = isEitherPeerSlow();
      if (pauseIceForAnswer) iceBatcher.setPaused(true);
      try {
        const rawAnswer = await pc.createAnswer();
        const answer = await applyLocalDescriptionWithOpusTuning(pc, rawAnswer);
        callProfiler.mark("answer_local_set", profileSessionId);
        callProfiler.mark("answer_send_start", profileSessionId);
        // Do not stall SDP answer upload behind remote addIceCandidate calls or
        // competing local ICE POSTs on a 66 kbps uplink: transmit SDP answer first,
        // then flush all gathered local ICE candidates together in one compact batch.
        const sendAnswerPromise = sendSignal("answer", {
          type: answer.type,
          sdp: answer.sdp,
          negotiationId: remoteNegotiationId
        });
        const flushIcePromise = flushRemoteCandidates();
        await sendAnswerPromise;
        callProfiler.mark("answer_sent", profileSessionId);
        logCallEvent("SDP ответ", "отправлен");
        await flushIcePromise;
      } finally {
        if (pauseIceForAnswer) iceBatcher.setPaused(false);
      }
      showConnectedControls("Соединяю аудио…");
      processedSignalSequences.add(signal.sequence);
      return true;
    }
    if (signal.kind === "answer") {
      if (signal.payload?.negotiationId && signal.payload.negotiationId !== localNegotiationId) {
        processedSignalSequences.add(signal.sequence);
        return true;
      }
      if (
        (pc.remoteDescription?.type === "answer" && pc.remoteDescription?.sdp === signal.payload.sdp) ||
        (pc.signalingState === "stable" && pc.remoteDescription?.type === "answer")
      ) {
        processedSignalSequences.add(signal.sequence);
        return true;
      }
      applyRemoteOpusHintsToPeer(pc, signal.payload.sdp);
      await pc.setRemoteDescription({ type: signal.payload.type, sdp: signal.payload.sdp });
      callProfiler.mark("answer_remote_set", profileSessionId);
      logCallEvent("SDP ответ", "получен");
      if (networkRecoveryActive && !isPeerConnected()) {
        // Fresh SDP answer just arrived and ICE checking is starting now: re-arm the
        // recovery watchdog so an older offer-era timer never tears down live checking!
        recoveryWatchdogExtendedForRelay = false;
        armRecoveryWatchdog();
      }
      await flushRemoteCandidates();
      processedSignalSequences.add(signal.sequence);
      return true;
    }
    if (signal.kind === "ice") {
      if (/\btyp relay\b/.test(signal.payload?.candidate ?? "")) {
        lastRelayActivityAt = Date.now();
        callProfiler.mark("first_remote_relay", profileSessionId);
      }
      const generation = signal.payload?.negotiationId;
      const currentGeneration = currentCall.direction === "outgoing" ? localNegotiationId : remoteNegotiationId;
      const disposition = classifyIceCandidate(
        generation, currentGeneration, currentCall.direction === "incoming"
      );
      if (disposition === "ignore") {
        logCallEvent("сигнал проигнорирован", "старый ice");
        processedSignalSequences.add(signal.sequence);
        return true;
      }
      if (disposition === "queue" || !pc.remoteDescription) {
        remoteCandidates.push(signal.payload);
        if (remoteCandidates.length > 128) remoteCandidates.splice(0, remoteCandidates.length - 128);
      } else {
        // Never allow one stale/mismatched ICE candidate (OperationError) to abort
        // processSignal and stall the signaling cursor ahead of an incoming SDP answer.
        try {
          await pc.addIceCandidate(signal.payload);
        } catch (error) {
          if (peerConnection === pc) {
            logCallEvent("ICE ошибка", String(error?.name || "candidate"));
          }
        }
      }
    }
    processedSignalSequences.add(signal.sequence);
    return true;
  } catch (error) {
    if (currentCall?.callId !== processingCallId) return true;
    logCallEvent("сигнал ошибка", `${signal.kind}, ${String(error?.name || "network")}`);
    // Leave rejected offer/answer unprocessed so polling can try again
    // after the browser becomes ready. Do not advance the signaling cursor.
    setCallStatus(`Ошибка согласования аудио: ${error.message}`);
    return false;
  }
}

async function flushRemoteCandidates() {
  const pc = peerConnection;
  if (!pc?.remoteDescription) return;
  const queued = remoteCandidates;
  if (!queued.length) return;
  remoteCandidates = [];
  const expected = currentCall?.direction === "outgoing" ? localNegotiationId : remoteNegotiationId;
  const relevant = queued.filter((candidate) => !candidate.negotiationId || !expected || candidate.negotiationId === expected);
  if (!relevant.length) return;
  await Promise.allSettled(
    relevant.map((candidate) =>
      pc.addIceCandidate(candidate).catch((error) => {
        if (peerConnection === pc) logCallEvent("ICE ошибка", String(error?.name || "candidate"));
      })
    )
  );
}

function syncCallPollingCadence({ immediateSignals = false, immediateState = false } = {}) {
  if (!currentCall) {
    stopCallPolling();
    return;
  }
  const { signalMs, stateMs } = computeCallPollingIntervals({
    status: currentCall.status,
    peerConnected: isPeerConnected(),
    realtimeOpen: realtimeConnected(),
    recoveryPending,
    slowNetwork: isEitherPeerSlow()
  });

  if (signalMs !== activeSignalPollMs) {
    clearInterval(signalPollTimer);
    signalPollTimer = null;
    activeSignalPollMs = signalMs;
    if (signalMs) {
      signalPollTimer = setInterval(() => void pollSignals(), signalMs);
    }
  }
  if (stateMs !== activeStatePollMs) {
    clearInterval(statePollTimer);
    statePollTimer = null;
    activeStatePollMs = stateMs;
    if (stateMs) {
      statePollTimer = setInterval(() => void pollCallState(), stateMs);
    }
  }

  if (immediateSignals && signalMs) void pollSignals();
  if (immediateState && stateMs) void pollCallState();
}

function startCallPolling() {
  stopCallPolling();
  if (!currentCall) return;
  syncCallPollingCadence({ immediateSignals: true, immediateState: true });
}

function startStatePolling() {
  if (!currentCall) return;
  syncCallPollingCadence({ immediateState: true });
}

function stopCallPolling() {
  clearInterval(signalPollTimer);
  clearInterval(statePollTimer);
  signalPollTimer = null;
  statePollTimer = null;
  activeSignalPollMs = null;
  activeStatePollMs = null;
  statePollRequestId += 1;
  statePollInFlight = false;
}

async function pollSignals() {
  if (!currentCall || currentCall.status !== "accepted" || recoveryPending || signalPollInFlight) return;
  signalPollInFlight = true;
  const requestId = ++signalPollRequestId;
  try {
    const callId = currentCall.callId;
    const result = await api(`${callPath("/signals")}?after=${signalPollCursor}`, {
      signal: ensureCallAbortSignal()
    });
    if (currentCall?.callId !== callId) return;
    for (const signal of result.signals ?? []) {
      if (currentCall?.callId !== callId || recoveryPending) break;
      const processed = await enqueueSignal(signal);
      if (!processed) break;
      signalPollCursor = Math.max(signalPollCursor, Number(signal.sequence) || 0);
    }
  } catch (error) {
    // The single foreground reconnect is handled separately; do not log every polling tick.
    if (currentCall?.status === "accepted" && error?.name !== "AbortError")
      logCallEvent("ошибка опроса", String(error?.name || "network"));
  } finally {
    if (signalPollRequestId === requestId) signalPollInFlight = false;
  }
}

async function pollCallState() {
  // Network requests on a congested 2G connection may take longer than the
  // polling interval. Do not stack duplicate GETs that starve SDP/ICE posts.
  if (!currentCall || statePollInFlight) return;
  statePollInFlight = true;
  const requestId = ++statePollRequestId;
  const polledCallId = currentCall.callId;
  const path = callPath();
  try {
    const result = await api(path, { signal: ensureCallAbortSignal() });
    lastStatePollAt = Date.now();
    const latest = result.call;
    if (!matchesCallResponse(currentCall, polledCallId, latest)) return;

    if (latest.status === "accepted" && currentCall.status === "ringing") {
      callProfiler.setMeta({ answerSource: "poll" }, activeProfileSessionId);
      callProfiler.mark("call_answered", activeProfileSessionId, { meta: "poll" });
      stopRingback();
      currentCall = latest;
      clearTimeout(ringTimeout);
      ringTimeout = null;
      if (latest.direction === "outgoing") {
        if (recoveryPending || (!localStream && !outgoingMicPending)) {
          recoveryPending = true;
          showRecoveredCall("Собеседник ответил. Нажмите «Восстановить звук».");
          startStatePolling();
        } else {
          showConnectedControls("Ответ получен. Соединяю звук…");
          await beginOfferIfNeeded({ allowDeferredMic: !localStream && outgoingMicPending });
        }
      } else if (!answeredLocally) {
        finishCall("На звонок ответили на другом устройстве.");
      }
      return;
    }

    if (latest.status === "accepted" && currentCall.sessionOwnerId
      && latest.sessionOwnerId && latest.sessionOwnerId !== getCurrentSession()?.sessionId
      && !recoveryPending) {
      finishCall("Звонок перенесён на другое ваше устройство.");
      return;
    }
    const wasGroup = isGroupCall(currentCall);
    currentCall = { ...currentCall, ...latest };
    if (wasGroup) {
      if (latest.status === "ended") {
        activeGroupCallsByChat.delete(latest.conversationId);
        renderGroupCallBanner();
        finishCall("Групповой звонок завершён.");
        return;
      }
      rememberActiveGroupCall(currentCall);
      renderGroupCallBanner();
      renderCallParticipants();
      if (currentCall.joined && !recoveryPending) {
        await syncGroupPeers();
      }
      return;
    }
    if (latest.status === "declined") finishCall("Собеседник отклонил звонок.");
    else if (latest.status === "ended") finishCall("Звонок завершён.");
  } catch {
    // The WebSocket event and next successful poll can still recover state.
  } finally {
    if (requestId === statePollRequestId) statePollInFlight = false;
  }
}

async function restoreCallFromUrl() {
  const url = new URL(location.href);
  const callId = url.searchParams.get("call");
  const conversationId = url.searchParams.get("chat");
  if (!callId || !conversationId || !account) return;
  url.searchParams.delete("call");
  history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);

  try {
    const result = await api(
      `/api/v1/chats/${encodeURIComponent(conversationId)}/calls/${encodeURIComponent(callId)}`
    );
    currentCall = result.call;
    if (currentCall?.direction === "incoming" && currentCall.status === "ringing") {
      recoveryPending = false;
      showIncoming(currentCall);
      startStatePolling();
      elements.callTitle.focus();
      announce(`Входящий звонок от ${currentCall.peer.displayName}.`);
    } else if (currentCall?.status === "ringing" || currentCall?.status === "accepted") {
      recoveryPending = true;
      showRecoveredCall(
        currentCall.status === "accepted"
          ? "Активный звонок открыт. Нажмите «Восстановить звук»."
          : "Исходящий звонок открыт. Нажмите «Восстановить звук»."
      );
      startStatePolling();
      elements.callTitle.focus();
    } else {
      currentCall = null;
      renderFinished("Этот звонок уже завершён.");
    }
  } catch (error) {
    announce(`Не удалось открыть звонок: ${error.message}`);
  }
}

async function getIceServers({ refresh = false } = {}) {
  clearTimeout(icePrefetchTimer);
  icePrefetchTimer = null;
  const profileSessionId = activeProfileSessionId;
  const cacheFresh = !refresh && lastIceServers && (Date.now() - iceServersFetchedAt) < ICE_CACHE_TTL_MS;
  if (cacheFresh) {
    callProfiler.setMeta({ iceCacheHit: true, iceHasTurn: turnAvailable(lastIceServers) }, profileSessionId);
    setCallRouteAvailability(lastIceServers);
    return lastIceServers;
  }
  if (refresh || (iceServersFetchedAt > 0 && (Date.now() - iceServersFetchedAt) >= ICE_CACHE_TTL_MS)) {
    iceRequestEpoch.invalidate();
    iceServersPromise = null;
  }
  if (!iceServersPromise) {
    const requestToken = iceRequestEpoch.token();
    logCallEvent("запрос TURN", "обновление серверов");
    callProfiler.mark("ice_fetch_start", profileSessionId);
    const hasCachedTurn = turnAvailable(lastIceServers);
    iceServersPromise = api("/api/v1/calls/ice", {
      timeoutMs: hasCachedTurn ? 6_000 : (isSlowNetwork() ? 10_000 : 7_000),
      retries: hasCachedTurn ? 0 : 1
    })
      .then((result) => {
        if (!iceRequestEpoch.isCurrent(requestToken)) return FALLBACK_ICE_SERVERS;
        const servers = Array.isArray(result.iceServers) ? result.iceServers : [];
        if (servers.length) {
          lastIceServers = servers;
          iceServersFetchedAt = Date.now();
        }
        const resolved = lastIceServers ?? FALLBACK_ICE_SERVERS;
        callProfiler.mark("ice_fetch_done", profileSessionId);
        callProfiler.setMeta({ iceCacheHit: false, iceHasTurn: turnAvailable(resolved) }, profileSessionId);
        setCallRouteAvailability(resolved);
        return resolved;
      })
      .catch((error) => {
        if (!iceRequestEpoch.isCurrent(requestToken)) return FALLBACK_ICE_SERVERS;
        iceServersPromise = null;
        callProfiler.mark("ice_fetch_done", profileSessionId, { meta: "error" });
        callProfiler.setMeta({ iceCacheHit: false, iceHasTurn: turnAvailable(lastIceServers ?? FALLBACK_ICE_SERVERS) }, profileSessionId);
        logCallEvent("TURN недоступен", String(error?.name || "network"));
        return lastIceServers ?? FALLBACK_ICE_SERVERS;
      });
  }
  return iceServersPromise;
}

function callPath(suffix = "") {
  if (!currentCall?.conversationId || !currentCall?.callId) throw new Error("Звонок ещё не создан.");
  return `/api/v1/chats/${encodeURIComponent(currentCall.conversationId)}/calls/${encodeURIComponent(currentCall.callId)}${suffix}`;
}

async function acquireFilteredCallMic(profileId, enabled){
  const raw=await requestCallMicrophone(profileId);
  if(!enabled)return raw;
  try{
    const filtered=await makeCensoredStream(raw,{active:!muted,onFailure:reason=>{
      if(reason==="late")announce("Распознавание отстаёт: увеличена задержка звука.");
      else announce("Локальная цензура звонка остановилась. Микрофон не передаёт звук.");
    }});
    if(muted)censorSession(filtered)?.setMuted(true);
    return filtered;
  }catch(error){
    raw.getTracks().forEach(track=>track.stop());
    announce("Цензура недоступна. Звонок не начат без неё.");
    throw error;
  }
}
async function requestMicrophone() {
  const stream = await acquireFilteredCallMic(undefined, localStream?Boolean(censorSession(localStream)):censorEnabled("call"));
  // Keep the caller muted even if iOS replaces a capture track on recovery.
  if (muted) for (const track of stream.getAudioTracks()) track.enabled = false;
  attachLocalTrackListeners(stream);
  return stream;
}

function attachLocalTrackListeners(stream) {
  for (const track of stream?.getAudioTracks?.() ?? []) {
    if (typeof track.addEventListener !== "function") continue;
    track.addEventListener("ended", () => {
      if (!currentCall || localStream !== stream || recoveryPending) return;
      logDiagnostic("Микрофон", "дорожка микрофона завершилась");
      void recoverLocalMicrophoneTrack();
    });
  }
}

async function recoverLocalMicrophoneTrack() {
  if (localTrackRecovering || !currentCall || recoveryPending) return;
  const targetCallId = currentCall.callId;
  localTrackRecovering = true;
  try {
    const freshStream = await acquireFilteredCallMic(undefined, localStream?Boolean(censorSession(localStream)):censorEnabled("call"));
    if (currentCall?.callId !== targetCallId) {
      for (const track of freshStream.getTracks()) track.stop();
      return;
    }
    const freshTrack = freshStream.getAudioTracks()[0];
    if (!freshTrack) return;
    freshTrack.enabled = !muted;
    const oldStream = localStream;
    localStream = freshStream;
    attachLocalTrackListeners(freshStream);
    const allPcs = [peerConnection, ...[...groupPeers.values()].map((entry) => entry.pc)].filter(Boolean);
    for (const pc of allPcs) {
      const sender = pc.getSenders?.().find((candidate) => candidate.track?.kind === "audio" || !candidate.track);
      if (sender && typeof sender.replaceTrack === "function") {
        try {
          await sender.replaceTrack(freshTrack);
          await tuneAudioSender(sender, undefined, {
            managedExternally: true,
            stateKey: pc,
            slowNetwork: isSlowNetwork(),
            ultraSlowNetwork: isUltraSlowNetwork(),
            remoteSlowPeer: pc === peerConnection ? Boolean(remotePeerOpusHints?.slowPeer) : false,
            remoteMaxBitrate: pc === peerConnection ? (remotePeerOpusHints?.maxAverageBitrate ?? null) : null,
            peerCount: isGroupCall(currentCall) ? Math.max(1, groupPeers.size) : 1,
            preserveCurrent: true,
            onBitrateChange: handleBitrateChangeEvent
          });
        } catch {}
      }
    }
    if (oldStream && oldStream !== freshStream) {
      for (const oldTrack of oldStream.getTracks()) oldTrack.stop();
    }
    logDiagnostic("Микрофон", "микрофон восстановлен");
  } catch (error) {
    logDiagnostic("Микрофон", "ошибка восстановления микрофона", mediaErrorCategory(error));
  } finally {
    localTrackRecovering = false;
  }
}

function rememberActiveGroupCall(call) {
  if (!call || call.kind !== "group" || !call.conversationId) return;
  if (call.status === "accepted") {
    activeGroupCallsByChat.set(call.conversationId, {
      callId: call.callId,
      conversationId: call.conversationId,
      groupTitle: call.groupTitle || call.peer?.displayName || "Группа",
      avatarIcon: call.avatarIcon || "👥",
      participantCount: call.participantCount ?? call.participants?.length ?? 0,
      participants: call.participants ?? []
    });
  } else {
    activeGroupCallsByChat.delete(call.conversationId);
  }
}

async function refreshActiveGroupCallForChat(conversationId) {
  if (!account || !conversationId) return;
  try {
    const result = await api(`/api/v1/chats/${encodeURIComponent(conversationId)}/calls/active`);
    if (result.call && result.call.kind === "group" && result.call.status === "accepted") {
      rememberActiveGroupCall(result.call);
    } else {
      activeGroupCallsByChat.delete(conversationId);
    }
    renderGroupCallBanner();
    syncCallButton();
  } catch {
    // Ignore transient lookup errors; realtime updates will refresh the banner.
  }
}

function renderGroupCallBanner() {
  if (!elements.groupCallBanner) return;
  const active = selectedGroupChatId ? activeGroupCallsByChat.get(selectedGroupChatId) : null;
  const alreadyInThisCall = Boolean(currentCall && currentCall.conversationId === selectedGroupChatId && currentCall.joined !== false);
  if (!active || alreadyInThisCall || !account) {
    elements.groupCallBanner.hidden = true;
    return;
  }
  elements.groupCallBanner.hidden = false;
  if (elements.groupCallBannerTitle) {
    elements.groupCallBannerTitle.textContent = translateText(buildGroupCallBannerText(active));
  }
  if (elements.groupCallBannerMeta) {
    const names = (active.participants ?? []).map((entry) => entry.displayName).filter(Boolean).slice(0, 4);
    elements.groupCallBannerMeta.textContent = names.length ? names.join(", ") : "";
  }
  if (elements.groupCallJoinButton) {
    elements.groupCallJoinButton.disabled = Boolean(currentCall);
  }
}

function groupCallStatusText() {
  if (!currentCall || !isGroupCall(currentCall)) return "";
  if (isAnyRemoteAudioBlocked()) {
    return "Браузер заблокировал воспроизведение. Нажмите «Включить звук».";
  }
  const count = currentCall.participants?.length ?? 1;
  if (count <= 1) {
    return `Ожидаем участников… Режим: ${getSelectedAudioProfile().label}.`;
  }
  return `В звонке: ${formatParticipantCount(count)}. Режим: ${getSelectedAudioProfile().label}.`;
}

function renderCallParticipants() {
  if (!elements.callParticipantsSection || !elements.callParticipantsList) return;
  if (!currentCall || !isGroupCall(currentCall)) {
    elements.callParticipantsSection.hidden = true;
    elements.callParticipantsList.replaceChildren();
    if (elements.callEndAllButton) elements.callEndAllButton.hidden = true;
    return;
  }
  const list = Array.isArray(currentCall.participants) ? currentCall.participants : [];
  elements.callParticipantsSection.hidden = !list.length;
  elements.callParticipantsList.replaceChildren();
  for (const participant of list) {
    const isSelf = participant.userId === account?.userId;
    const peerEntry = groupPeers.get(participant.userId);
    const connectionState = isSelf
      ? "connected"
      : (peerEntry?.pc?.connectionState || "connecting");
    const isMuted = isSelf ? muted : Boolean(participant.muted);

    const item = document.createElement("li");
    item.className = "call-participant-item";
    if (isMuted) item.classList.add("is-muted");
    item.dataset.userId = participant.userId;

    const name = document.createElement("span");
    name.className = "call-participant-name";
    name.dataset.userContent = "true";
    name.textContent = isSelf ? `${participant.displayName} (${translateText("вы")})` : participant.displayName;

    const state = document.createElement("span");
    state.className = "call-participant-state";
    const statusText = isSelf
      ? translateText(isMuted ? "микрофон выключен" : "микрофон включён")
      : translateText(
          connectionState === "connected"
            ? (isMuted ? "на связи · без микрофона" : "на связи")
            : connectionState === "failed" || connectionState === "disconnected"
              ? (isMuted ? "переподключается · без микрофона" : "переподключается")
              : (isMuted ? "соединяется · без микрофона" : "соединяется")
        );
    state.textContent = statusText;

    item.setAttribute(
      "aria-label",
      translateText(formatParticipantStatus({
        displayName: participant.displayName,
        muted: isMuted,
        connectionState,
        isSelf
      }))
    );
    item.append(name, state);
    elements.callParticipantsList.append(item);
  }
  const canEndAll = Boolean(
    currentCall.joined &&
    currentCall.callerUserId === account?.userId &&
    list.length > 1
  );
  if (elements.callEndAllButton) elements.callEndAllButton.hidden = !canEndAll;
}

async function syncGroupPeers({ forceRenegotiate = false } = {}) {
  if (!currentCall || !isGroupCall(currentCall) || !currentCall.joined || recoveryPending || !account) return;
  const { toConnect, toRemove } = reconcileMeshPeers(
    account.userId,
    currentCall.participants ?? [],
    [...groupPeers.keys()]
  );
  for (const peerId of toRemove) {
    removeGroupPeer(peerId);
  }
  if (!toConnect.length && !forceRenegotiate) {
    renderCallParticipants();
    return;
  }
  const iceServers = await getIceServers();
  if (!currentCall || !isGroupCall(currentCall)) return;
  for (const item of toConnect) {
    const entry = await ensureGroupPeer(item.userId, { iceServers });
    if (!entry || !currentCall || !isGroupCall(currentCall)) continue;
    if (item.shouldOffer) {
      await sendGroupOffer(entry, { iceRestart: false });
    }
  }
  if (forceRenegotiate) {
    for (const [peerId, entry] of groupPeers.entries()) {
      if (shouldInitiateOffer(account.userId, peerId)) {
        await sendGroupOffer(entry, { iceRestart: true, recoveryMode: "rebuild" });
      } else {
        await sendSignal("resume", { reason: "client-reconnect", mode: "rebuild" }, { targetUserId: peerId }).catch(() => {});
      }
    }
  }
  renderCallParticipants();
  setCallStatus(groupCallStatusText());
}

async function ensureGroupPeer(peerUserId, { iceServers: providedIceServers = null, refreshIce = false } = {}) {
  const existing = groupPeers.get(peerUserId);
  if (existing?.pc && existing.pc.signalingState !== "closed") return existing;
  if (!localStream) localStream = await requestMicrophone();
  const iceServers = providedIceServers ?? await getIceServers({ refresh: refreshIce });
  if (!currentCall || !isGroupCall(currentCall)) return null;

  const pc = createPeerConnectionWithRoutePool(iceServers);
  const audioEl = document.createElement("audio");
  audioEl.autoplay = true;
  audioEl.playsInline = true;
  audioEl.dataset.peerUserId = peerUserId;
  audioEl.addEventListener("pause", () => {
    if (!currentCall || remoteAudioStopping || !audioEl.srcObject) return;
    void Promise.resolve().then(() => audioEl.play()).catch(() => {});
  });
  elements.callRemoteAudios?.append(audioEl);

  const entry = {
    userId: peerUserId,
    pc,
    audioEl,
    localNegotiationId: null,
    remoteNegotiationId: null,
    remoteCandidates: [],
    offerStarted: false,
    restartInFlight: false,
    disconnectTimer: null,
    recoveryWatchdog: null,
    recoveryAttempt: 0,
    remotePlaybackBlocked: false,
    iceBatcher: null
  };
  entry.iceBatcher = createIceCandidateBatcher({
    flush: (signals) => flushGroupIceBatch(peerUserId, signals),
    windowMs: () => (isSlowNetwork() ? 220 : 40),
    maxBatch: 8,
    immediateFirst: true,
    shouldDelayFirst: shouldDelaySlowLocalCandidate,
    isUrgent: isRelayCandidateSignal,
    prioritize: iceCandidatePriority
  });
  groupPeers.set(peerUserId, entry);

  for (const track of localStream.getTracks()) {
    const sender = pc.addTrack(track, localStream);
    if (track.kind === "audio") {
      void tuneAudioSender(sender, undefined, {
        managedExternally: true,
        slowNetwork: isSlowNetwork(),
        ultraSlowNetwork: isUltraSlowNetwork(),
        peerCount: Math.max(1, groupPeers.size),
        onBitrateChange: handleBitrateChangeEvent
      }).catch(() => {});
    }
  }

  pc.addEventListener("icecandidate", (event) => {
    if (!currentCall || groupPeers.get(peerUserId)?.pc !== pc) return;
    if (!event.candidate || !event.candidate.candidate) {
      void entry.iceBatcher.flushNow();
      return;
    }
    const candidate = event.candidate;
    const isInitiator = shouldInitiateOffer(account?.userId, peerUserId);
    entry.iceBatcher.push({
      kind: "ice",
      targetUserId: peerUserId,
      payload: {
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
        usernameFragment: candidate.usernameFragment ?? null,
        negotiationId: isInitiator ? entry.localNegotiationId : entry.remoteNegotiationId
      }
    });
  });

  pc.addEventListener("icegatheringstatechange", () => {
    if (groupPeers.get(peerUserId)?.pc !== pc) return;
    if (pc.iceGatheringState === "complete") void entry.iceBatcher.flushNow();
  });

  pc.addEventListener("track", (event) => {
    if (groupPeers.get(peerUserId)?.pc !== pc) return;
    const stream = event.streams[0] ?? new MediaStream([event.track]);
    audioEl.srcObject = stream;
    applyJitterBufferTarget(event.receiver, jitterController.targetMs);
    void Promise.resolve().then(() => audioEl.play()).then(() => {
      if (groupPeers.get(peerUserId)?.pc !== pc) return;
      entry.remotePlaybackBlocked = false;
      if (!recoveryPending && !isAnyRemoteAudioBlocked()) elements.callResumeButton.hidden = true;
    }).catch(() => {
      if (groupPeers.get(peerUserId)?.pc !== pc) return;
      entry.remotePlaybackBlocked = true;
      elements.callResumeButton.hidden = false;
      elements.callResumeButton.textContent = "Включить звук";
      setCallStatus("Соединение есть, но Safari заблокировал воспроизведение. Нажмите «Включить звук».");
    });
  });

  pc.addEventListener("connectionstatechange", () => {
    if (groupPeers.get(peerUserId)?.pc !== pc) return;
    renderCallParticipants();
    syncCallPollingCadence();
    if (pc.connectionState === "connected") {
      clearTimeout(entry.disconnectTimer);
      clearTimeout(entry.recoveryWatchdog);
      entry.disconnectTimer = null;
      entry.recoveryWatchdog = null;
      entry.recoveryAttempt = 0;
      startGroupQualityMonitoring();
      setCallStatus(groupCallStatusText());
      return;
    }
    if (pc.connectionState === "disconnected") {
      raiseJitterBufferForNetworkStress(pc, "degraded");
      if (!entry.disconnectTimer) {
        entry.disconnectTimer = setTimeout(() => {
          entry.disconnectTimer = null;
          if (groupPeers.get(peerUserId)?.pc !== pc || !currentCall) return;
          if (pc.connectionState === "disconnected" || pc.connectionState === "failed") {
            void recoverGroupPeer(peerUserId, "connection-disconnected", false);
          }
        }, effectiveDisconnectGraceMs());
      }
      return;
    }
    if (pc.connectionState === "failed") {
      raiseJitterBufferForNetworkStress(pc, "severe");
      void recoverGroupPeer(peerUserId, "connection-failed", false);
    }
  });

  return entry;
}

async function sendGroupOffer(entry, { iceRestart = false, recoveryMode = null } = {}) {
  if (!currentCall || !isGroupCall(currentCall) || !entry?.pc) return;
  if (entry.restartInFlight) return;
  entry.restartInFlight = true;
  try {
    entry.localNegotiationId = crypto.randomUUID();
    const rawOffer = await entry.pc.createOffer(iceRestart ? { iceRestart: true } : undefined);
    const offer = await applyLocalDescriptionWithOpusTuning(entry.pc, rawOffer, {
      peerCount: Math.max(1, groupPeers.size)
    });
    entry.offerStarted = true;
    const payload = {
      type: offer.type,
      sdp: offer.sdp,
      negotiationId: entry.localNegotiationId,
      ...(recoveryMode ? { recoveryMode } : {})
    };
    await sendSignal("offer", payload, { targetUserId: entry.userId });
  } catch (error) {
    logCallEvent("сигнал ошибка", `offer, ${String(error?.name || "network")}`);
  } finally {
    entry.restartInFlight = false;
  }
}

async function flushGroupIceBatch(peerUserId, signals) {
  if (!currentCall || !isGroupCall(currentCall) || !Array.isArray(signals) || !signals.length) return;
  if (signals.length === 1) {
    try {
      await sendSignal("ice", signals[0].payload, { targetUserId: peerUserId });
    } catch {}
    return;
  }
  const sendingCallId = currentCall.callId;
  try {
    const result = await api(callPath("/signals"), {
      method: "POST",
      retries: 1,
      timeoutMs: isSlowNetwork() ? 12_000 : 8_000,
      signal: ensureCallAbortSignal(),
      body: JSON.stringify({ signals })
    });
    if (currentCall?.callId !== sendingCallId) return;
    for (const signal of result.signals ?? []) {
      if (signal?.sequence) processedSignalSequences.add(signal.sequence);
    }
  } catch (error) {
    if (currentCall?.callId === sendingCallId) {
      logCallEvent("сигнал ошибка", `ice, ${String(error?.name || "network")}`);
    }
  }
}

async function processGroupSignal(signal) {
  const peerUserId = signal.senderUserId;
  const processingCallId = currentCall?.callId;
  if (!peerUserId || !processingCallId) return true;
  if (signal.kind !== "ice") logCallEvent("сигнал получен", signal.kind);
  try {
    if (signal.kind === "resume") {
      if (shouldInitiateOffer(account?.userId, peerUserId) && !recoveryPending) {
        const hard = signal.payload?.mode === "rebuild";
        await recoverGroupPeer(peerUserId, signal.payload?.reason || "peer-reconnect", hard);
      }
      processedSignalSequences.add(signal.sequence);
      return true;
    }

    let entry = await ensureGroupPeer(peerUserId);
    if (!entry || currentCall?.callId !== processingCallId) return true;

    if (signal.kind === "offer") {
      const incomingNegotiation = signal.payload?.negotiationId ?? null;
      if (incomingNegotiation && incomingNegotiation === entry.remoteNegotiationId &&
          entry.pc.remoteDescription?.sdp === signal.payload.sdp) {
        processedSignalSequences.add(signal.sequence);
        return true;
      }
      if (signal.payload?.recoveryMode === "rebuild" || entry.pc.signalingState !== "stable") {
        const pendingCandidates = entry.remoteCandidates;
        removeGroupPeer(peerUserId);
        entry = await ensureGroupPeer(peerUserId, { refreshIce: signal.payload?.recoveryMode === "rebuild" });
        if (!entry || currentCall?.callId !== processingCallId) return true;
        entry.remoteCandidates = pendingCandidates;
      }
      entry.remoteNegotiationId = incomingNegotiation;
      await entry.pc.setRemoteDescription({ type: signal.payload.type, sdp: signal.payload.sdp });
      await flushGroupRemoteCandidates(entry);
      const rawAnswer = await entry.pc.createAnswer();
      const answer = await applyLocalDescriptionWithOpusTuning(entry.pc, rawAnswer, {
        peerCount: Math.max(1, groupPeers.size)
      });
      await sendSignal("answer", {
        type: answer.type,
        sdp: answer.sdp,
        negotiationId: entry.remoteNegotiationId
      }, { targetUserId: peerUserId });
      processedSignalSequences.add(signal.sequence);
      return true;
    }

    if (signal.kind === "answer") {
      if (signal.payload?.negotiationId && signal.payload.negotiationId !== entry.localNegotiationId) {
        processedSignalSequences.add(signal.sequence);
        return true;
      }
      if (entry.pc.signalingState === "have-local-offer") {
        await entry.pc.setRemoteDescription({ type: signal.payload.type, sdp: signal.payload.sdp });
        await flushGroupRemoteCandidates(entry);
      }
      processedSignalSequences.add(signal.sequence);
      return true;
    }

    if (signal.kind === "ice") {
      const isInitiator = shouldInitiateOffer(account?.userId, peerUserId);
      const currentGen = isInitiator ? entry.localNegotiationId : entry.remoteNegotiationId;
      const disposition = classifyIceCandidate(signal.payload?.negotiationId, currentGen, !isInitiator);
      if (disposition === "ignore") {
        processedSignalSequences.add(signal.sequence);
        return true;
      }
      if (disposition === "queue" || !entry.pc.remoteDescription) {
        entry.remoteCandidates.push(signal.payload);
        if (entry.remoteCandidates.length > 128) entry.remoteCandidates.splice(0, entry.remoteCandidates.length - 128);
      } else {
        await entry.pc.addIceCandidate(signal.payload);
      }
    }
    processedSignalSequences.add(signal.sequence);
    return true;
  } catch (error) {
    if (currentCall?.callId !== processingCallId) return true;
    logCallEvent("сигнал ошибка", `${signal.kind}, ${String(error?.name || "network")}`);
    return false;
  }
}

async function flushGroupRemoteCandidates(entry) {
  if (!entry?.pc?.remoteDescription) return;
  const queued = entry.remoteCandidates;
  entry.remoteCandidates = [];
  const isInitiator = shouldInitiateOffer(account?.userId, entry.userId);
  const expected = isInitiator ? entry.localNegotiationId : entry.remoteNegotiationId;
  for (const candidate of queued) {
    if (candidate.negotiationId && expected && candidate.negotiationId !== expected) continue;
    try { await entry.pc.addIceCandidate(candidate); } catch {}
  }
}

async function recoverGroupPeer(peerUserId, reason, hard) {
  if (!currentCall || !isGroupCall(currentCall) || recoveryPending) return;
  let entry = groupPeers.get(peerUserId);
  if (!entry) return;
  entry.recoveryAttempt += 1;
  if (shouldInitiateOffer(account?.userId, peerUserId)) {
    const shouldRefreshIce = !hasFreshTurnCache() || hard || !isSlowNetwork();
    const freshIce = await getIceServers({ refresh: shouldRefreshIce });
    if (hard || entry.pc.signalingState !== "stable") {
      removeGroupPeer(peerUserId);
      entry = await ensureGroupPeer(peerUserId, { iceServers: freshIce });
      if (!entry) return;
    } else {
      try { entry.pc.restartIce?.(); } catch {}
    }
    await sendGroupOffer(entry, { iceRestart: true, recoveryMode: hard ? "rebuild" : "ice-restart" });
  } else {
    await sendSignal("resume", { reason, mode: hard ? "rebuild" : "ice-restart" }, { targetUserId: peerUserId }).catch(() => {});
  }
}

async function recoverAllGroupPeers(reason, hard) {
  for (const peerUserId of [...groupPeers.keys()]) {
    await recoverGroupPeer(peerUserId, reason, hard);
  }
}

function removeGroupPeer(peerUserId) {
  const entry = groupPeers.get(peerUserId);
  if (!entry) return;
  groupPeers.delete(peerUserId);
  clearTimeout(entry.disconnectTimer);
  clearTimeout(entry.recoveryWatchdog);
  entry.iceBatcher?.clear();
  for (const sender of entry.pc?.getSenders?.() ?? []) stopAdaptiveBitrate(sender, entry.pc);
  stopAdaptiveBitrate(null, entry.pc);
  remoteAudioStopping = true;
  try { entry.audioEl?.pause?.(); } catch {}
  if (entry.audioEl) {
    entry.audioEl.srcObject = null;
    entry.audioEl.remove();
  }
  remoteAudioStopping = false;
  try { entry.pc?.close?.(); } catch {}
}

function cleanupGroupPeers() {
  stopGroupQualityMonitoring();
  for (const peerId of [...groupPeers.keys()]) {
    removeGroupPeer(peerId);
  }
}

function showIncoming(call) {
  setCallActivityFlag(true);
  startCallTimer();
  elements.callPanel.hidden = false;
  setCallPresentation("incoming");
  const group = isGroupCall(call);
  elements.callTitle.textContent = group ? "Входящий групповой звонок" : "Входящий звонок";
  elements.callPeer.textContent = group
    ? `${call.groupTitle || call.peer.displayName} · ${call.caller?.displayName ?? ""}`.trim()
    : `${call.peer.displayName}, @${call.peer.username}`;
  setCallStatus(group ? "Приглашение в групповой аудиозвонок." : "Входящий аудиозвонок.");
  elements.callAnswerButton.textContent = group ? "Присоединиться" : "Ответить";
  elements.callAnswerButton.hidden = false;
  elements.callDeclineButton.hidden = false;
  elements.callResumeButton.hidden = true;
  elements.callHandoffButton.hidden = true;
  elements.callMuteButton.hidden = true;
  if (document.querySelector("#call-audio-cycle")) document.querySelector("#call-audio-cycle").hidden = true;
  elements.callEndButton.hidden = true;
  if (elements.callEndAllButton) elements.callEndAllButton.hidden = true;
  renderCallParticipants();
  syncCallButton();
  elements.callAnswerButton.focus();
}

function showOutgoing(call) {
  setCallActivityFlag(true);
  startCallTimer();
  elements.callPanel.hidden = false;
  setCallPresentation("outgoing");
  elements.callTitle.textContent = "Исходящий звонок";
  elements.callPeer.textContent = `${call.peer.displayName}, @${call.peer.username}`;
  setCallStatus(`Ожидаю ответа… Режим: ${getSelectedAudioProfile().label}.`);
  elements.callAnswerButton.hidden = true;
  elements.callDeclineButton.hidden = true;
  elements.callResumeButton.hidden = true;
  elements.callHandoffButton.hidden = true;
  elements.callMuteButton.hidden = false;
  headsetControls?.activate(muted);
  elements.callMuteButton.setAttribute?.("aria-pressed", String(muted));
  if (document.querySelector("#call-audio-cycle")) document.querySelector("#call-audio-cycle").hidden = false;
  elements.callEndButton.textContent = "Завершить звонок";
  elements.callEndButton.hidden = false;
  if (elements.callEndAllButton) elements.callEndAllButton.hidden = true;
  renderCallParticipants();
  syncCallButton();
  elements.callEndButton.focus();
}

function showConnectedControls(status) {
  setCallActivityFlag(true);
  startCallTimer();
  if (currentCall?.status === "accepted" && !audioConnectedOnce && !isGroupCall(currentCall))
    initialConnectionWatchdog.arm(currentCall.callId, effectiveInitialWatchdogMs());
  elements.callPanel.hidden = false;
  const focusMoved = [elements.callAnswerButton, elements.callResumeButton].includes(document.activeElement);
  setCallPresentation("connected");
  const group = isGroupCall(currentCall);
  elements.callTitle.textContent = group ? "Групповой звонок" : "Аудиозвонок";
  if (group) {
    elements.callPeer.textContent = currentCall.groupTitle || currentCall.peer?.displayName || "Группа";
  }
  setCallStatus(status);
  elements.callAnswerButton.hidden = true;
  elements.callDeclineButton.hidden = true;
  elements.callResumeButton.hidden = !isAnyRemoteAudioBlocked();
  elements.callHandoffButton.hidden = true;
  elements.callMuteButton.hidden = false;
  headsetControls?.activate(muted);
  elements.callMuteButton.setAttribute?.("aria-pressed", String(muted));
  if (document.querySelector("#call-audio-cycle")) document.querySelector("#call-audio-cycle").hidden = false;
  elements.callEndButton.textContent = group ? "Покинуть звонок" : "Завершить звонок";
  elements.callEndButton.hidden = false;
  renderCallParticipants();
  syncCallButton();
  if (focusMoved) elements.callEndButton.focus();
}

function showRecoveredCall(status) {
  startCallTimer();
  if (!currentCall) return;
  elements.callPanel.hidden = false;
  setCallPresentation("connected");
  const group = isGroupCall(currentCall);
  elements.callTitle.textContent = group ? "Активный групповой звонок" : "Активный звонок";
  elements.callPeer.textContent = group
    ? (currentCall.groupTitle || currentCall.peer.displayName)
    : `${currentCall.peer.displayName}, @${currentCall.peer.username}`;
  setCallStatus(status);
  elements.callAnswerButton.hidden = true;
  elements.callDeclineButton.hidden = true;
  const moved = currentCall.status === "accepted" &&
    currentCall.sessionOwnerId && currentCall.sessionOwnerId !== getCurrentSession()?.sessionId;
  elements.callResumeButton.hidden = Boolean(moved);
  elements.callHandoffButton.hidden = !moved;
  elements.callMuteButton.hidden = true;
  if (document.querySelector("#call-audio-cycle")) document.querySelector("#call-audio-cycle").hidden = true;
  elements.callEndButton.textContent = group ? "Покинуть звонок" : "Завершить звонок";
  elements.callEndButton.hidden = false;
  renderCallParticipants();
  syncCallButton();
}

function clearCallNotifications(callId) {
  try {
    if (!("serviceWorker" in navigator)) return;
    const message = { type: "bulbam.call-clear", callId: typeof callId === "string" ? callId : "" };
    if (navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage(message);
      return;
    }
    navigator.serviceWorker.ready?.then((registration) => {
      registration?.active?.postMessage(message);
    }).catch(() => {});
  } catch {}
}

function finishCall(message) {
  if (currentCall) {
    callProfiler.mark("call_ended", activeProfileSessionId);
    logProfilerSummaryOnce(activeProfileSessionId);
    logCallTelemetrySummary();
    clearCallNotifications(currentCall.callId);
    logCallEvent(message.includes("отклон") ? "звонок отклонён" : "звонок завершён");
    stopCallCues();
    playCallCue(message.includes("отклон") ? "declined" : "ended");
  }
  cleanupMedia();
  currentCall = null;
  answeredLocally = false;
  offerStarted = false;
  recoveryPending = false;
  renderFinished(message);
  renderCallParticipants();
  renderGroupCallBanner();
  syncCallButton();
}

function renderFinished(message) {
  elements.callPanel.hidden = false;
  setCallPresentation("finished");
  elements.callDiagnostics.hidden = false;
  elements.callTitle.textContent = "Звонок";
  elements.callPeer.textContent = "";
  setCallStatus(message);
  elements.callAnswerButton.hidden = true;
  elements.callDeclineButton.hidden = true;
  elements.callResumeButton.hidden = true;
  elements.callHandoffButton.hidden = true;
  elements.callMuteButton.hidden = true;
  if (document.querySelector("#call-audio-cycle")) document.querySelector("#call-audio-cycle").hidden = true;
  elements.callEndButton.hidden = true;
  if (elements.callEndAllButton) elements.callEndAllButton.hidden = true;
  elements.callDismissButton.focus();
}

function renderIdle() {
  elements.callPanel.hidden = true;
  setCallPresentation("idle");
  elements.callPeer.textContent = "";
  elements.callStatus.textContent = "Звонок не активен.";
  elements.callAnswerButton.hidden = true;
  elements.callDeclineButton.hidden = true;
  elements.callResumeButton.hidden = true;
  elements.callHandoffButton.hidden = true;
  elements.callMuteButton.hidden = true;
  if (document.querySelector("#call-audio-cycle")) document.querySelector("#call-audio-cycle").hidden = true;
  elements.callEndButton.hidden = true;
  if (elements.callEndAllButton) elements.callEndAllButton.hidden = true;
  renderCallParticipants();
}

function setCallPresentation(mode) {
  elements.callDiagnostics.hidden = !(mode === "incoming" || mode === "outgoing" || mode === "connected");
  if (["incoming", "outgoing", "finished", "idle"].includes(mode)) {
    elements.callPanel.classList.remove("is-minimized");
  }
  const canMinimize = mode === "outgoing" || mode === "connected";
  const minimized = elements.callPanel.classList.contains("is-minimized");
  elements.callMinimizeButton.hidden = !canMinimize || minimized;
  elements.callExpandButton.hidden = !canMinimize || !minimized;
  elements.callDismissButton.hidden = mode !== "finished";
  const fullScreen = !elements.callPanel.hidden && !minimized;
  const shell = document.querySelector(".messenger-shell");
  if (shell) shell.inert = fullScreen;
  if (fullScreen) elements.callPanel.setAttribute?.("aria-modal", "true");
  else elements.callPanel.removeAttribute?.("aria-modal");
}

function minimizeCall() {
  if (!currentCall) return;
  elements.callPanel.classList.add("is-minimized");
  setCallPresentation("connected");
  elements.callExpandButton.focus();
}

function expandCall() {
  if (!currentCall) return;
  elements.callPanel.classList.remove("is-minimized");
  setCallPresentation("connected");
  elements.callTitle.focus();
}

function dismissFinishedCall() {
  if (currentCall) return;
  renderIdle();
  const target = document.body.classList.contains("conversation-open")
    ? elements.conversationTitle
    : document.querySelector("#chats-title");
  target?.focus();
}

function startCallTimer() {
  stopCallTimer();
  refreshCallTimer();
  if (currentCall?.status === "accepted") {
    callTimerInterval = setInterval(refreshCallTimer, 1_000);
  }
}

function refreshCallTimer() {
  const active = currentCall?.status === "accepted" &&
    Number.isFinite(Number(currentCall.answeredAt)) && Number(currentCall.answeredAt) > 0;
  elements.callDuration.hidden = !active;
  if (active) elements.callDuration.textContent =
    `Время звонка: ${formatCallDuration(currentCall.answeredAt)}`;
}

function stopCallTimer() {
  clearInterval(callTimerInterval);
  callTimerInterval = null;
  elements.callDuration.hidden = true;
}

function setCallRouteAvailability(servers) {
  if (!currentCall) return;
  logCallEvent("ICE конфигурация", turnAvailable(servers) ? "turn и stun" : "только stun");
  elements.callDiagnosticsText.textContent = turnAvailable(servers)
    ? "TURN-сервер доступен в настройках. Реальный маршрут определится после соединения."
    : "TURN-сервер не настроен. Используется попытка прямого соединения.";
}

function updateCallDiagnostics(pc) {
  if (peerConnection !== pc || !currentCall) return;
  elements.callDiagnosticsText.textContent = describeCallDiagnostics(pc, null);
}

function setCallStatus(text) {
  elements.callStatus.textContent = text;
}

function syncCallButton() {
  const chatSelected = Boolean(account) &&
    !elements.messageForm.hidden &&
    Boolean(elements.messageForm.dataset?.conversationId ||
      elements.conversationPeer.textContent.trim().startsWith("@"));
  elements.callStartButton.hidden = !chatSelected || Boolean(currentCall);
}

function toggleMute() { setMuted(!muted); }

function setMuted(nextMuted) {
  if (!localStream || !currentCall) return;
  if (currentCall.status !== "accepted" && currentCall.status !== "ringing") return;
  const next = Boolean(nextMuted);
  if (next === muted) {
    ensureRemoteAudioPlaying();
    return;
  }
  muted = next;
  const tracks = localStream.getAudioTracks();
  const hasLiveTrack = tracks.some((track) => track.readyState !== "ended");
  if (!muted && !hasLiveTrack) {
    void recoverLocalMicrophoneTrack();
  }
  censorSession(localStream)?.setMuted(muted);
  for (const track of tracks) track.enabled = !muted;
  const allPcs = [peerConnection, ...[...groupPeers.values()].map((entry) => entry.pc)].filter(Boolean);
  for (const pc of allPcs) {
    for (const sender of pc.getSenders?.() ?? []) {
      if (sender.track?.kind === "audio") sender.track.enabled = !muted;
    }
  }
  elements.callMuteButton.textContent = muted ? "Включить микрофон" : "Выключить микрофон";
  elements.callMuteButton.setAttribute?.("aria-pressed", String(muted));
  headsetControls?.updateMuted(muted);
  ensureRemoteAudioPlaying();
  announce(muted ? "Микрофон выключен." : "Микрофон включён.");
  if (isGroupCall(currentCall) && currentCall.status === "accepted" && currentCall.joined) {
    if (Array.isArray(currentCall.participants)) {
      currentCall.participants = currentCall.participants.map((entry) =>
        entry.userId === account?.userId ? { ...entry, muted } : entry
      );
      renderCallParticipants();
    }
    void api(callPath("/mute"), {
      method: "POST",
      body: JSON.stringify({ muted })
    }).catch(() => {});
  }
}

function cleanupMedia() {
  callSessionGeneration += 1;
  lastInboundPacketAt = 0;
  lastTelemetryLoggedAt = 0;
  callTelemetrySummary = null;
  silentMediaStallTicks = 0;
  lastMediaStallRecoveryAt = 0;
  lastBitrateHintSentAt = 0;
  lastTransportActivitySnapshot = null;
  remotePeerOpusHints = null;
  lastRelayActivityAt = 0;
  recoveryWatchdogExtendedForRelay = false;
  callLastCongestedBitrateBps = null;
  lastStatePollAt = 0;
  lastOfferSentAt = 0;
  setCallActivityFlag(false);
  abortCallRequests();
  initialConnectionWatchdog.disarm();
  watchdogExtended = false;
  recoveryGate.reset();
  networkRestoration.reset();
  pendingFastRecovery = null;
  headsetControls?.deactivate();
  profileSwitchEpoch += 1;
  logCallEvent("очистка звонка");
  stopCallTimer();
  stopRingback();
  clearTimeout(ringTimeout);
  ringTimeout = null;
  stopCallPolling();
  cleanupPeerConnection();
  cleanupGroupPeers();
  stopLocalStream();
  clearNetworkRecoveryState();
  processedSignalSequences = new Set();
  signalPollCursor = 0;
  signalProcessingQueue = Promise.resolve();
  signalPollInFlight = false;
  signalPollRequestId++;
  remoteCandidates = [];
  remotePlaybackBlocked = false;
  elements.callResumeButton.textContent = "Восстановить звук";
  iceBatcher.clear();
  muted = false;
  restartInFlight = false;
  outgoingMicPending = false;
  const iceCacheFresh = lastIceServers && (Date.now() - iceServersFetchedAt) < ICE_CACHE_TTL_MS;
  if (!iceCacheFresh) {
    iceRequestEpoch.invalidate();
    iceServersPromise = null;
    lastIceServers = null;
    iceServersFetchedAt = 0;
  }
  elements.callMuteButton.textContent = "Выключить микрофон";
  elements.callMuteButton.setAttribute?.("aria-pressed", "false");
  remoteAudioStopping = true;
  try { elements.callRemoteAudio.pause(); } catch {}
  elements.callRemoteAudio.srcObject = null;
  remoteAudioStopping = false;
}

function cleanupPeerConnection() {
  peerCreationEpoch += 1;
  abortNegotiationRequests();
  disposePrewarmedIncoming();
  stopFirstAudioFrameProbe();
  iceBatcher.clear();
  jitterController.reset();
  if (peerConnection) {
    logCallEvent("WebRTC закрыт");
    for (const sender of peerConnection.getSenders?.() ?? []) stopAdaptiveBitrate(sender, peerConnection);
    stopAdaptiveBitrate(null, peerConnection);
  }
  peerConnectionPromise = null;
  stopQualityMonitoring();
  if (elements.callRemoteAudio) {
    remoteAudioStopping = true;
    try { elements.callRemoteAudio.pause(); } catch {}
    elements.callRemoteAudio.srcObject = null;
    remoteAudioStopping = false;
  }
  remotePlaybackBlocked = false;
  if (peerConnection) {
    try { peerConnection.close(); } catch {}
  }
  peerConnection = null;
  relayCandidateSeen = false;
  remoteCandidates = [];
  localNegotiationId = null;
  remoteNegotiationId = null;
}

function clearNetworkRecoveryState() {
  clearAutomaticRecoveryTimers();
  stopQualityMonitoring();
  recoveryAttempt = 0;
  jitterController.reset();
  audioConnectedOnce = false;
  networkRecoveryActive = false;
  lastConnectedAt = 0;
  watchdogExtended = false;
}

function stopLocalStream() {
  if (localStream) {
    for (const track of localStream.getTracks()) track.stop();
  }
  localStream = null;
}

function resetCallRuntime() {
  callSessionGeneration += 1;
  lastInboundPacketAt = 0;
  lastTelemetryLoggedAt = 0;
  callTelemetrySummary = null;
  remotePeerOpusHints = null;
  lastRelayActivityAt = 0;
  recoveryWatchdogExtendedForRelay = false;
  callLastCongestedBitrateBps = null;
  lastStatePollAt = 0;
  lastOfferSentAt = 0;
  setCallActivityFlag(false);
  abortCallRequests();
  initialConnectionWatchdog.disarm();
  watchdogExtended = false;
  recoveryGate.reset();
  networkRestoration.reset();
  pendingFastRecovery = null;
  headsetControls?.deactivate();
  profileSwitchEpoch += 1;
  clearTimeout(icePrefetchTimer);
  icePrefetchTimer = null;
  iceBatcher.clear();
  stopCallTimer();
  clearTimeout(ringTimeout);
  ringTimeout = null;
  stopCallPolling();
  cleanupPeerConnection();
  cleanupGroupPeers();
  stopLocalStream();
  processedSignalSequences = new Set();
  signalPollCursor = 0;
  signalProcessingQueue = Promise.resolve();
  signalPollInFlight = false;
  signalPollRequestId++;
  remotePlaybackBlocked = false;
  elements.callResumeButton.textContent = "Восстановить звук";
  answeredLocally = false;
  offerStarted = false;
  restartInFlight = false;
  outgoingMicPending = false;
  recoveryPending = false;
  muted = false;
  iceRequestEpoch.invalidate();
  iceServersPromise = null;
  lastIceServers = null;
  iceServersFetchedAt = 0;
  clearNetworkRecoveryState();
}

function friendlyMediaError(error) {
  return explainMicrophoneError(error);
}
