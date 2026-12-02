import { logDiagnostic, describeApiOperation, logApiStart, logApiResult, logTraceEvent, diagnosticErrorName } from "./diagnostics-log.js";
import { language, translateText } from "./i18n.js";
const responseObservers = new Set();

const RETRYABLE_STATUSES = new Set([408, 502, 503, 504]);
const RETRY_DELAYS_MS = [450, 1100];
const SLOW_RETRY_DELAYS_MS = [850, 2200];
let observedSlowNetworkUntil = 0;
let observedWebRtcSlowUntil = 0;
let observedWebRtcUltraSlowUntil = 0;
let observedHttpRttMs = 0;

export function getObservedHttpRttMs() {
  return observedHttpRttMs;
}

export function reportSlowNetworkSignal({ severity = "slow", ttlMs = 120_000 } = {}) {
  const duration = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Number(ttlMs) : 120_000;
  const until = Date.now() + duration;
  observedWebRtcSlowUntil = Math.max(observedWebRtcSlowUntil, until);
  if (severity === "ultra-slow") {
    observedWebRtcUltraSlowUntil = Math.max(observedWebRtcUltraSlowUntil, until);
  }
}

export function clearObservedWebRtcSlowNetwork() {
  observedWebRtcSlowUntil = 0;
  observedWebRtcUltraSlowUntil = 0;
}

export function clearObservedSlowNetwork() {
  observedSlowNetworkUntil = 0;
  observedWebRtcSlowUntil = 0;
  observedWebRtcUltraSlowUntil = 0;
  observedHttpRttMs = 0;
}

export function getNetworkTier() {
  const now = Date.now();
  try {
    const conn = typeof navigator !== "undefined" ? navigator.connection : null;
    if (conn) {
      const type = String(conn.effectiveType || "").toLowerCase();
      if (type === "slow-2g") return "ultra-slow";
      if (Number.isFinite(conn.downlink) && conn.downlink > 0 && conn.downlink <= 0.12) return "ultra-slow";
      if (Number.isFinite(conn.rtt) && conn.rtt >= 1_000) return "ultra-slow";
      if (type === "2g" || conn.saveData === true) return "slow";
      if (Number.isFinite(conn.rtt) && conn.rtt >= 500) return "slow";
      if (Number.isFinite(conn.downlink) && conn.downlink > 0 && conn.downlink <= 0.4) return "slow";
    }
  } catch {}
  if (now < observedWebRtcUltraSlowUntil) return "ultra-slow";
  if (now < observedWebRtcSlowUntil || now < observedSlowNetworkUntil) return "slow";
  return "normal";
}

export function isUltraSlowNetwork() {
  return getNetworkTier() === "ultra-slow";
}

export function isSlowNetwork() {
  return getNetworkTier() !== "normal";
}

function defaultTimeoutMs(method) {
  if (isSlowNetwork()) {
    return method === "GET" ? 14_000 : 18_000;
  }
  return method === "GET" ? 10_000 : 16_000;
}

function canRetryRequest(path, method, options) {
  if (options.signal?.aborted) return false;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return false;
  if (typeof options.retries === "number") return options.retries > 0;
  if (method !== "GET") return false;
  if (path === "/api/v1/presence" || path.startsWith("/api/v1/presence?")) return false;
  return true;
}

async function fetchWithTimeout(path, fetchOptions, timeoutMs) {
  const externalSignal = fetchOptions.signal;
  if ((!timeoutMs || timeoutMs <= 0) || typeof AbortController === "undefined") {
    return fetch(path, fetchOptions);
  }
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else if (typeof externalSignal.addEventListener === "function") {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(path, { ...fetchOptions, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    if (externalSignal && typeof externalSignal.removeEventListener === "function") {
      externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export async function api(path, options = {}) {
  const method = String(options.method ?? "GET").toUpperCase();
  const operation = describeApiOperation(path, method);
  const started = Date.now();
  const timeoutMs = typeof options.timeoutMs === "number" ? options.timeoutMs : defaultTimeoutMs(method);
  const retryDelays = isSlowNetwork() ? SLOW_RETRY_DELAYS_MS : RETRY_DELAYS_MS;
  const maxRetries = canRetryRequest(path, method, options)
    ? Math.max(0, Math.min(3, typeof options.retries === "number" ? options.retries : retryDelays.length))
    : 0;
  // Cap total wall-clock budget across all retries so a single request never stacks
  // 3x28s = 68-87s on EDGE/66k and blocks call recovery.
  const totalBudgetMs = maxRetries > 0
    ? Math.min(28_000, Math.max(timeoutMs, Math.round(timeoutMs * 1.6)))
    : timeoutMs;
  const deadlineAt = started + totalBudgetMs;

  const { retries: _ignoredRetries, timeoutMs: _ignoredTimeout, optional = false, ...rawFetchOptions } = options;
  const fetchOptions = {
    cache: "no-store",
    credentials: "same-origin",
    ...rawFetchOptions,
    headers: {
      accept: "application/json",
      "accept-language": language() === "be" ? "be" : "ru",
      ...(rawFetchOptions.body ? { "content-type": "application/json" } : {}),
      ...(rawFetchOptions.headers || {})
    }
  };

  logApiStart(operation);
  logTraceEvent('Сеть','API ожидание ответа','',{active:true});
  let response = null;
  let lastNetworkError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const remainingMs = deadlineAt - Date.now();
    if (attempt > 0 && remainingMs < 1_500) break;
    const attemptTimeoutMs = attempt === 0
      ? Math.min(timeoutMs, Math.max(1_000, remainingMs))
      : Math.min(timeoutMs, Math.max(1_500, remainingMs));
    try {
      response = await fetchWithTimeout(path, fetchOptions, attemptTimeoutMs);
      if (attempt < maxRetries && RETRYABLE_STATUSES.has(response.status)) {
        const waitMs = retryDelays[Math.min(attempt, retryDelays.length - 1)];
        if ((deadlineAt - Date.now()) <= waitMs + 1_500) break;
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      lastNetworkError = null;
      break;
    } catch (error) {
      lastNetworkError = error;
      if (attempt >= maxRetries || options.signal?.aborted || (typeof navigator !== "undefined" && navigator.onLine === false)) {
        break;
      }
      const waitMs = retryDelays[Math.min(attempt, retryDelays.length - 1)];
      if ((deadlineAt - Date.now()) <= waitMs + 1_500) break;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }

  if (lastNetworkError || !response) {
    const error = lastNetworkError || new Error("Сеть недоступна.");
    // Intentional caller aborts (e.g. superseding an old SDP/ICE request or ending a call)
    // or best-effort optional hints must never latch slow-network mode or spam error logs.
    if (options.signal?.aborted || optional) {
      logTraceEvent("Сеть", "API запрос отменён", operation, { durationMs: Date.now() - started });
      throw error;
    }
    observedSlowNetworkUntil = Date.now() + 120_000;
    logDiagnostic("Сервер", "сбой сети", operation);
    logTraceEvent('Ошибки','API ошибка транспорта',diagnosticErrorName(error),{durationMs:Date.now()-started});
    throw error;
  }
  const elapsedMs = Date.now() - started;
  observedHttpRttMs = observedHttpRttMs > 0
    ? Math.round(observedHttpRttMs * 0.65 + elapsedMs * 0.35)
    : elapsedMs;
  if (elapsedMs >= 1_500) {
    observedSlowNetworkUntil = Date.now() + 120_000;
  } else if (elapsedMs <= 350 && observedHttpRttMs <= 400) {
    observedSlowNetworkUntil = 0;
  }
  logApiResult(operation, response.status, elapsedMs);
  logTraceEvent('Сеть','API заголовки получены','',{status:response.status,durationMs:elapsedMs});

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
    logDiagnostic('Ошибки','API ответ без JSON',operation);
  }

  if (!response.ok) {
    logTraceEvent('Ошибки','API ответ с ошибкой','',{status:response.status});
    const error = new Error(translateText(payload?.error?.message || `Ошибка HTTP ${response.status}`));
    error.code = payload?.error?.code || "request_failed";
    error.status = response.status;
    if (
      response.status === 401 &&
      error.code === "invalid_session" &&
      path !== "/api/v1/auth/me" &&
      path !== "/api/v1/auth/login" &&
      path !== "/api/v1/auth/register" &&
      typeof window !== "undefined"
    ) {
      window.dispatchEvent(new CustomEvent("bulbam:session-expired", { detail: { path } }));
    }
    throw error;
  }

  logDiagnostic('Сервер','API данные обработаны',operation);
  notifyResponseObservers({
    path,
    method,
    payload
  });
  return payload;
}

export function observeApiResponses(observer) {
  if (typeof observer !== "function") return () => undefined;
  responseObservers.add(observer);
  return () => responseObservers.delete(observer);
}

function notifyResponseObservers(event) {
  for (const observer of responseObservers) {
    try {
      observer(event);
    } catch {
      // Observability helpers must never break the API request that produced the response.
    }
  }
}

export function deviceName() {
  const platform = navigator.userAgentData?.platform || navigator.platform || "браузер";
  return `Web · ${platform}`;
}
