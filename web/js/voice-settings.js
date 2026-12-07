import { api, isSlowNetwork } from "./api.js";
import { announce } from "./ui.js";

const BITRATE_KEY = "bulbam.voice.bitrate";
const SHARE_KEY_PREFIX = "bulbam.voice.shareListening.";
const BITRATES = [24000, 32000, 48000, 64000, 96000, 192000];
const ALLOWED_BITRATES = new Set(BITRATES);

let bitrateBps = readBitrate();
let explicitBitrateChoice = readHasExplicitBitrate();
let shareListening = true;
let bitrateSelect = null;
let shareCheckbox = null;
let currentAccountId = null;
let settingsGeneration = 0;
let shareSettingLoaded = false;
let deferredLoadTimer = null;

export function setupVoiceSettings() {
  bitrateSelect = document.querySelector("#voice-bitrate");
  shareCheckbox = document.querySelector("#voice-share-listening");
  if (bitrateSelect) {
    bitrateSelect.value = String(bitrateBps);
    bitrateSelect.addEventListener("change", () => {
      applyBitrate(Number(bitrateSelect.value));
    });
  }
  const quickQuality = document.querySelector("#voice-quality-cycle");
  quickQuality?.addEventListener("click", () => {
    const index = BITRATES.indexOf(bitrateBps);
    applyBitrate(BITRATES[(index + 1) % BITRATES.length]);
  });
  window.addEventListener("bulbam:voice-recording-changed", event => {
    if (quickQuality) quickQuality.disabled = Boolean(event.detail?.recording);
  });
  renderQuickQuality();
  if (shareCheckbox) {
    shareCheckbox.checked = true;
    shareCheckbox.disabled = true;
    shareCheckbox.addEventListener("change", () => void setShareListening(shareCheckbox.checked));
  }

  window.addEventListener("bulbam:settings-screen-opened", (event) => {
    const screenId = event.detail?.id;
    if ((screenId === "general" || screenId === "audio") && currentAccountId && !shareSettingLoaded) {
      clearTimeout(deferredLoadTimer);
      deferredLoadTimer = null;
      void loadShareSetting(currentAccountId, settingsGeneration);
    }
  });

  window.addEventListener("bulbam:account-changed", (event) => {
    const generation = ++settingsGeneration;
    clearTimeout(deferredLoadTimer);
    deferredLoadTimer = null;
    shareSettingLoaded = false;
    const account = event.detail?.account ?? null;
    currentAccountId = account?.userId ?? null;

    if (!currentAccountId) {
      shareListening = true;
      if (shareCheckbox) {
        shareCheckbox.checked = true;
        shareCheckbox.disabled = true;
      }
      return;
    }

    const cached = localStorage.getItem(shareKey(currentAccountId));
    shareListening = cached === null ? true : cached !== "false";
    if (shareCheckbox) {
      shareCheckbox.checked = shareListening;
      shareCheckbox.disabled = false;
    }
    if (cached !== null) return;
    const targetAccountId = currentAccountId;
    deferredLoadTimer = setTimeout(() => {
      deferredLoadTimer = null;
      const callActive = typeof document !== "undefined" && document.documentElement?.dataset?.bulbamCallActive === "true";
      if (generation !== settingsGeneration || targetAccountId !== currentAccountId || shareSettingLoaded || callActive) return;
      void loadShareSetting(targetAccountId, generation);
    }, isSlowNetwork() ? 20_000 : 8_000);
  });
}

function applyBitrate(next) {
  if (!ALLOWED_BITRATES.has(next)) return;
  bitrateBps = next;
  explicitBitrateChoice = true;
  if (bitrateSelect) bitrateSelect.value = String(next);
  localStorage.setItem(BITRATE_KEY, String(next));
  renderQuickQuality();
  const label = bitrateSelect?.selectedOptions?.[0]?.textContent.trim() ?? String(next);
  announce(`Качество голосовых: ${label}.`);
}
function renderQuickQuality() {
  const button=document.querySelector("#voice-quality-cycle");
  if (!button) return;
  const option=bitrateSelect?.querySelector(`option[value="${bitrateBps}"]`);
  const label=option?.textContent.trim() ?? String(bitrateBps);
  button.textContent=`Качество записи: ${label}`;
  button.setAttribute("aria-label",`Качество записи: ${label}. Нажмите, чтобы переключить.`);
}

export function getVoiceBitrate() {
  if (!explicitBitrateChoice && isSlowNetwork()) return 24000;
  return bitrateBps;
}

export function getShareListening() {
  return shareListening;
}

async function loadShareSetting(accountId, generation) {
  try {
    const result = await api("/api/v1/voice/settings");
    if (generation !== settingsGeneration || accountId !== currentAccountId) return;
    shareSettingLoaded = true;
    shareListening = result.shareListening !== false;
    localStorage.setItem(shareKey(accountId), String(shareListening));
    if (shareCheckbox) shareCheckbox.checked = shareListening;
  } catch {
    // Keep the account-scoped cached/default value when the server is temporarily unavailable.
  } finally {
    if (generation === settingsGeneration && accountId === currentAccountId && shareCheckbox) {
      shareCheckbox.disabled = false;
    }
  }
}

async function setShareListening(next) {
  const accountId = currentAccountId;
  const generation = settingsGeneration;
  if (!accountId) {
    if (shareCheckbox) {
      shareCheckbox.checked = true;
      shareCheckbox.disabled = true;
    }
    return;
  }

  const previous = shareListening;
  shareListening = next;
  localStorage.setItem(shareKey(accountId), String(next));
  if (shareCheckbox) shareCheckbox.disabled = true;

  try {
    const result = await api("/api/v1/voice/settings", {
      method: "PUT",
      body: JSON.stringify({ shareListening: next })
    });
    if (generation !== settingsGeneration || accountId !== currentAccountId) return;
    shareListening = result.shareListening !== false;
    localStorage.setItem(shareKey(accountId), String(shareListening));
    if (shareCheckbox) shareCheckbox.checked = shareListening;
    announce(shareListening
      ? "Собеседники снова увидят прогресс прослушивания голосовых."
      : "Прогресс прослушивания голосовых скрыт от собеседников.");
  } catch (error) {
    if (generation !== settingsGeneration || accountId !== currentAccountId) return;
    shareListening = previous;
    localStorage.setItem(shareKey(accountId), String(previous));
    if (shareCheckbox) shareCheckbox.checked = previous;
    announce(`Не удалось изменить приватность голосовых: ${error.message}`);
  } finally {
    if (generation === settingsGeneration && accountId === currentAccountId && shareCheckbox) {
      shareCheckbox.disabled = false;
    }
  }
}

function shareKey(accountId) {
  return `${SHARE_KEY_PREFIX}${accountId}`;
}

function readHasExplicitBitrate() {
  const stored = Number(localStorage.getItem(BITRATE_KEY));
  return ALLOWED_BITRATES.has(stored);
}

function readBitrate() {
  const stored = Number(localStorage.getItem(BITRATE_KEY));
  return ALLOWED_BITRATES.has(stored) ? stored : 64000;
}
