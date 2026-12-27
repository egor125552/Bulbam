import { api } from "./api.js";
import { translateText } from "./i18n.js";
import { announce, getCurrentAccount } from "./ui.js";

let pendingProfileUsername = null;
let loadedProfile = null;

export function buildProfileUrl(username) {
  const clean = String(username ?? "").trim().replace(/^@/, "");
  if (!clean) return "";
  return `${location.origin}/?profile=${encodeURIComponent(clean)}`;
}

export async function shareOrCopyProfileLink(username, { mode = "copy", statusEl = null } = {}) {
  const url = buildProfileUrl(username);
  if (!url) return;

  if (mode === "share" && typeof navigator.share === "function") {
    try {
      await navigator.share({
        title: `${translateText("Профиль в Бульбаме")}: @${username}`,
        url
      });
      if (statusEl) statusEl.textContent = translateText("Ссылка на профиль отправлена.");
      announce("Ссылка на профиль отправлена.");
      return;
    } catch (error) {
      if (error?.name === "AbortError") return;
      // Fall back to clipboard copy if share sheet is unavailable
    }
  }

  try {
    await navigator.clipboard.writeText(url);
    const msg = `${translateText("Ссылка на профиль скопирована")}: ${url}`;
    if (statusEl) statusEl.textContent = msg;
    announce("Ссылка на профиль скопирована.");
  } catch {
    if (statusEl) statusEl.textContent = url;
    announce(`Ссылка на профиль: ${url}`);
  }
}

async function openProfileDialog(username) {
  const dialog = document.querySelector("#profile-link-dialog");
  const titleEl = document.querySelector("#profile-link-title");
  const statusEl = document.querySelector("#profile-link-status");
  const detailsEl = document.querySelector("#profile-link-details");
  const displayNameEl = document.querySelector("#profile-link-display-name");
  const usernameEl = document.querySelector("#profile-link-username");
  const visibilityEl = document.querySelector("#profile-link-visibility");
  const messageBtn = document.querySelector("#profile-link-message");
  const copyBtn = document.querySelector("#profile-link-copy");
  if (!dialog) return;

  loadedProfile = null;
  if (detailsEl) detailsEl.hidden = true;
  if (messageBtn) messageBtn.hidden = true;
  if (copyBtn) copyBtn.hidden = true;
  if (statusEl) statusEl.textContent = translateText("Загружаю профиль…");

  if (!dialog.open) dialog.showModal();
  titleEl?.focus({ preventScroll: true });

  try {
    const res = await api(`/api/v1/profiles/${encodeURIComponent(username)}`);
    const profile = res.profile;
    loadedProfile = profile;

    if (profile.closed && !profile.displayName) {
      if (titleEl) titleEl.textContent = `@${profile.username}`;
      if (statusEl) statusEl.textContent = translateText("Этот профиль закрыт.");
      if (copyBtn) copyBtn.hidden = false;
      announce("Этот профиль закрыт.");
      return;
    }

    if (titleEl) titleEl.textContent = profile.displayName || `@${profile.username}`;
    if (displayNameEl) displayNameEl.textContent = profile.displayName || profile.username;
    if (usernameEl) usernameEl.textContent = `@${profile.username}`;
    if (visibilityEl) {
      visibilityEl.textContent = profile.profilePublic
        ? translateText("Открытый профиль")
        : translateText("Закрытый профиль");
    }
    if (detailsEl) detailsEl.hidden = false;
    if (copyBtn) copyBtn.hidden = false;
    if (messageBtn) messageBtn.hidden = !profile.canMessage;
    if (statusEl) {
      statusEl.textContent = profile.canMessage
        ? translateText("Можно начать переписку с этим пользователем.")
        : profile.isSelf
          ? translateText("Это ваш профиль в Бульбаме.")
          : translateText("Войдите в аккаунт, чтобы написать сообщение.");
    }
  } catch (error) {
    if (statusEl) statusEl.textContent = error.message || translateText("Профиль не найден.");
    announce(error.message || "Профиль не найден.");
  }
}

function readProfileQueryOnStartup() {
  try {
    const url = new URL(location.href);
    const param = (url.searchParams.get("profile") || "").trim();
    if (!param) return null;
    url.searchParams.delete("profile");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    return param;
  } catch {
    return null;
  }
}

export function setupProfileLinks() {
  const accountStatus = document.querySelector("#account-profile-link-status");
  const favStatus = document.querySelector("#favorites-dialog-status");

  document.querySelector("#account-share-profile-link")?.addEventListener("click", () => {
    const account = getCurrentAccount();
    if (!account?.username) return;
    void shareOrCopyProfileLink(account.username, { mode: "share", statusEl: accountStatus });
  });

  document.querySelector("#account-copy-profile-link")?.addEventListener("click", () => {
    const account = getCurrentAccount();
    if (!account?.username) return;
    void shareOrCopyProfileLink(account.username, { mode: "copy", statusEl: accountStatus });
  });

  document.querySelector("#favorites-share-profile-link")?.addEventListener("click", () => {
    const account = getCurrentAccount();
    if (!account?.username) return;
    void shareOrCopyProfileLink(account.username, { mode: "share", statusEl: favStatus });
  });

  document.querySelector("#share-peer-profile-link")?.addEventListener("click", (event) => {
    const peerUsername = event.currentTarget?.dataset?.peerUsername || "";
    if (!peerUsername) return;
    void shareOrCopyProfileLink(peerUsername, { mode: "share" });
  });

  document.querySelector("#profile-link-close")?.addEventListener("click", () => {
    document.querySelector("#profile-link-dialog")?.close();
  });

  document.querySelector("#profile-link-copy")?.addEventListener("click", () => {
    if (!loadedProfile?.username) return;
    void shareOrCopyProfileLink(loadedProfile.username, {
      mode: "copy",
      statusEl: document.querySelector("#profile-link-status")
    });
  });

  document.querySelector("#profile-link-message")?.addEventListener("click", () => {
    if (!loadedProfile?.userId) return;
    document.querySelector("#profile-link-dialog")?.close();
    window.dispatchEvent(
      new CustomEvent("bulbam:open-direct-user", {
        detail: {
          userId: loadedProfile.userId,
          username: loadedProfile.username,
          displayName: loadedProfile.displayName || loadedProfile.username
        }
      })
    );
  });

  pendingProfileUsername = readProfileQueryOnStartup();
  if (pendingProfileUsername) {
    queueMicrotask(() => {
      if (pendingProfileUsername) {
        const target = pendingProfileUsername;
        pendingProfileUsername = null;
        void openProfileDialog(target);
      }
    });
  }
}
