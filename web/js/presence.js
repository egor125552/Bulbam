import {logTraceEvent,logDiagnostic,diagnosticErrorName} from "./diagnostics-log.js";
import { api, isSlowNetwork } from "./api.js";
import { language } from "./i18n.js";
import { formatPresence } from "./presence-format.js";

let accountId = null;
let heartbeatTimer = null;
let refreshTimer = null;
let startupTimer = null;
let requestInFlight = false;
let generation = 0;
let statusList = [];
let sharePresence = true;
let settingsLoaded = false;

function isCallActive() {
  return typeof document !== "undefined" && document.documentElement?.dataset?.bulbamCallActive === "true";
}

export function setupPresence() {
  const checkbox = document.querySelector("#presence-share");
  checkbox?.addEventListener("change", async () => {
    if (!accountId) return;
    const userId=accountId;
    const before=sharePresence;
    const status=document.querySelector("#presence-settings-status");
    if(status)status.textContent="Сохраняю настройку активности…";
    checkbox.disabled=true;
    try {
      const response = await api("/api/v1/presence/settings", {
        method: "PUT",body:JSON.stringify({sharePresence:checkbox.checked})
      });
      if (accountId!==userId)return;
      sharePresence=response.sharePresence;
      checkbox.checked=sharePresence;
      if(status)status.textContent=sharePresence
        ? "Собеседники могут видеть вашу активность."
        : "Ваша активность скрыта от собеседников.";
    } catch {
      if (accountId===userId) {
        checkbox.checked=before;
        if(status)status.textContent="Не удалось сохранить настройку активности. Попробуйте снова.";
      }
    } finally {
      if (accountId===userId)checkbox.disabled=false;
    }
  });

  window.addEventListener("bulbam:language-changed", () => publishPresence());
  window.addEventListener("bulbam:settings-screen-opened", (event) => {
    if (event.detail?.id === "general" && accountId && !settingsLoaded) {
      void loadSettings(generation);
    }
  });
  window.addEventListener("bulbam:account-changed", (event) => {
    generation++;
    clearTimeout(startupTimer);
    clearInterval(heartbeatTimer);
    clearInterval(refreshTimer);
    startupTimer=null;
    heartbeatTimer=null;
    refreshTimer=null;
    settingsLoaded=false;
    accountId=event.detail?.account?.userId ?? null;
    statusList=[];
    publishPresence();
    if (!accountId) {
      const status=document.querySelector("#presence-settings-status");
      if(status)status.textContent="";
      return;
    }
    const currentGeneration=generation;
    const startDelay = isSlowNetwork() ? 1_400 : 350;
    startupTimer = setTimeout(() => {
      startupTimer = null;
      if (currentGeneration !== generation || !accountId) return;
      void heartbeat();
      void refreshPresence();
    }, startDelay);
    heartbeatTimer=setInterval(()=>void heartbeat(),20000);
    refreshTimer=setInterval(()=>void refreshPresence(),15000);
  });

  window.addEventListener("bulbam:call-activity-changed", (event) => {
    if (!accountId || event.detail?.active) return;
    if (document.visibilityState === "visible") {
      void heartbeat();
      void refreshPresence();
    }
  });

  document.addEventListener("visibilitychange", () => {
    if (!accountId)return;
    if (isCallActive() && document.visibilityState === "visible") return;
    void heartbeat();
    if (document.visibilityState==="visible")void refreshPresence();
  });
  window.addEventListener("pagehide", () => {
    // A short-lived visibility lease also expires if the browser suspends
    // requests before pagehide reaches the Worker.
    if (accountId)void heartbeat(false);
  });
  window.addEventListener("online", () => {
    if (!accountId || isCallActive())return;
    void heartbeat();
    void refreshPresence();
  });
}

async function heartbeat(visible=document.visibilityState==="visible") {
  if (!accountId)return;
  if (visible && isCallActive()) return;
  if (visible && typeof navigator !== "undefined" && navigator.onLine === false) return;
  try {
    await api("/api/v1/presence/heartbeat", {
      method:"PUT",keepalive:!visible,body:JSON.stringify({visible}),retries:0
    });
  } catch {
    // Foreground lease expires automatically when the connection is lost.
  }
}

async function loadSettings(currentGeneration) {
  try {
    const result=await api("/api/v1/presence/settings");
    if(currentGeneration!==generation)return;
    settingsLoaded=true;
    sharePresence=result.sharePresence!==false;
    const checkbox=document.querySelector("#presence-share");
    if(checkbox)checkbox.checked=sharePresence;
  } catch {
    // Default to the server default until preferences are available.
  }
}

async function refreshPresence() {
  if (!accountId || requestInFlight || document.visibilityState!=="visible" || isCallActive())return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  requestInFlight=true;
  logDiagnostic('Сеть','проверка присутствия запущена');
  const currentGeneration=generation;
  try {
    const result=await api("/api/v1/presence", { retries: 0 });
    if(currentGeneration!==generation)return;
    statusList=Array.isArray(result.users)?result.users:[];
    logTraceEvent('Сеть','проверка присутствия завершена','',{count:statusList.length});
    publishPresence();
  } catch (error) {
    logDiagnostic('Ошибки','не удалось проверить присутствие',diagnosticErrorName(error));
    // Do not falsely claim someone is online if their status cannot be read.
    if(currentGeneration===generation){statusList=[];publishPresence();}
  } finally {
    requestInFlight=false;
  }
}

function publishPresence() {
  const users=statusList.map(status=>({
    ...status,label:formatPresence(status,Date.now(),language())
  }));
  window.dispatchEvent(new CustomEvent("bulbam:presence-updated",{detail:{users}}));
}
