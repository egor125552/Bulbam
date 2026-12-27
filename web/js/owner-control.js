import { api } from "./api.js";
import { language, translateText } from "./i18n.js";
import { announce, getCurrentAccount } from "./ui.js";

let refreshing = false;
let refreshQueued = false;
let lastRefreshCompletedAt = 0;
let lastUsers = [];
let selectionMode = false;
const selectedUserIds = new Set();

function isOwnerAccount() {
  return getCurrentAccount()?.role === "owner";
}

function roleLabel(role) {
  if (role === "owner") return translateText("Владелец");
  if (role === "admin") return translateText("Администратор");
  return translateText("Участник");
}

function profileVisibilityLabel(profilePublic) {
  return profilePublic ? translateText("Профиль: открытый") : translateText("Профиль: закрытый");
}

function formatTimestamp(ms) {
  if (!Number.isFinite(Number(ms)) || Number(ms) <= 0) return "";
  try {
    return new Date(Number(ms)).toLocaleString(language() === "be" ? "be-BY" : "ru-RU", {
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit"
    });
  } catch {
    return new Date(Number(ms)).toLocaleString();
  }
}

function buildStatusLine(user) {
  const parts = [];
  if (user.online) {
    parts.push(translateText("В сети"));
  } else if (user.lastActiveAt) {
    parts.push(`${translateText("Не в сети")} · ${translateText("был(а)")} ${formatTimestamp(user.lastActiveAt)}`);
  } else {
    parts.push(translateText("Не в сети"));
  }

  if (user.activeSessionsCount > 0) {
    parts.push(`${translateText("Активных сеансов")}: ${user.activeSessionsCount}`);
  } else if (user.restorableSessionsCount > 0) {
    parts.push(translateText("Сеанс истёк или завершён (можно восстановить)"));
  } else {
    parts.push(translateText("Нет сохранённых сеансов"));
  }

  if (user.lastDeviceName) {
    parts.push(`${translateText("Устройство")}: ${user.lastDeviceName}`);
  }
  return parts.join(" · ");
}

function setStatusText(text, { speak = false, focus = false } = {}) {
  const status = document.querySelector("#owner-control-status");
  const translated = translateText(text);
  if (status) {
    status.textContent = translated;
    if (focus) status.focus({ preventScroll: true });
  }
  if (speak) announce(text);
}

function selectableMembers() {
  return lastUsers.filter((u) => !u.isSelf && u.role !== "owner");
}

function syncBulkControls() {
  const toggleBtn = document.querySelector("#owner-select-toggle");
  const bulkBar = document.querySelector("#owner-bulk-bar");
  const countEl = document.querySelector("#owner-bulk-count");
  const selectAllBtn = document.querySelector("#owner-bulk-select-all");
  const actionButtons = [
    document.querySelector("#owner-bulk-revoke"),
    document.querySelector("#owner-bulk-links"),
    document.querySelector("#owner-bulk-open-profiles"),
    document.querySelector("#owner-bulk-close-profiles")
  ];

  // Clean up IDs that are no longer in list
  const validIds = new Set(selectableMembers().map((u) => u.userId));
  for (const id of [...selectedUserIds]) {
    if (!validIds.has(id)) selectedUserIds.delete(id);
  }

  if (toggleBtn) {
    toggleBtn.setAttribute("aria-pressed", selectionMode ? "true" : "false");
    toggleBtn.textContent = selectionMode ? translateText("Готово (закрыть выбор)") : translateText("Выбрать участников");
  }
  if (bulkBar) bulkBar.hidden = !selectionMode;
  if (countEl) countEl.textContent = `${translateText("Выбрано")}: ${selectedUserIds.size}`;

  const allSelected = validIds.size > 0 && selectedUserIds.size === validIds.size;
  if (selectAllBtn) {
    selectAllBtn.textContent = allSelected ? translateText("Снять выбор со всех") : translateText("Выбрать всех");
    selectAllBtn.disabled = validIds.size === 0;
  }

  for (const btn of actionButtons) {
    if (btn) btn.disabled = selectedUserIds.size === 0;
  }

  const list = document.querySelector("#owner-users-list");
  if (list) {
    for (const item of list.children) {
      const wrap = item.querySelector(".owner-select-label");
      const cb = item.querySelector(".owner-select-checkbox");
      if (wrap) wrap.hidden = !selectionMode;
      if (cb) cb.checked = selectedUserIds.has(item.dataset.userId);
    }
  }
}

function updateCardStatus(li, user) {
  li.dataset.online = user.online ? "true" : "false";
  li.dataset.profilePublic = user.profilePublic ? "true" : "false";
  const statusEl = li.querySelector(".owner-user-status");
  if (statusEl) statusEl.textContent = buildStatusLine(user);
  const badge = li.querySelector(".owner-presence-badge");
  if (badge) {
    badge.textContent = user.online ? translateText("В сети") : translateText("Не в сети");
    badge.dataset.online = user.online ? "true" : "false";
  }
  const visBadge = li.querySelector(".owner-profile-badge");
  if (visBadge) {
    visBadge.textContent = profileVisibilityLabel(Boolean(user.profilePublic));
    visBadge.dataset.public = user.profilePublic ? "true" : "false";
  }
  const visBtn = li.querySelector('[data-owner-action="toggle-profile-visibility"]');
  if (visBtn) {
    visBtn.textContent = user.profilePublic
      ? translateText("Закрыть профиль (без уведомления)")
      : translateText("Открыть профиль (без уведомления)");
  }
  const restoreButton = li.querySelector('[data-owner-action="restore"]');
  if (restoreButton) restoreButton.disabled = !user.canRestoreSession;
  const revokeButton = li.querySelector('[data-owner-action="revoke"]');
  if (revokeButton) revokeButton.disabled = user.activeSessionsCount === 0;
}

function createUserCard(user) {
  const li = document.createElement("li");
  li.className = "owner-user-card";
  li.dataset.userId = user.userId;
  li.dataset.online = user.online ? "true" : "false";
  li.dataset.profilePublic = user.profilePublic ? "true" : "false";

  const header = document.createElement("div");
  header.className = "owner-user-header";

  if (!user.isSelf && user.role !== "owner") {
    const selectLabel = document.createElement("label");
    selectLabel.className = "owner-select-label";
    selectLabel.hidden = !selectionMode;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "owner-select-checkbox";
    cb.checked = selectedUserIds.has(user.userId);
    cb.setAttribute("aria-label", `${translateText("Выбрать")} @${user.username}`);
    cb.addEventListener("change", () => {
      if (cb.checked) selectedUserIds.add(user.userId);
      else selectedUserIds.delete(user.userId);
      syncBulkControls();
    });
    selectLabel.append(cb, ` ${translateText("Выбрать")}`);
    header.append(selectLabel);
  }

  const heading = document.createElement("h4");
  heading.className = "owner-user-name";
  heading.dataset.userContent = "true";
  const nameId = `owner-user-${user.userId}`;
  heading.id = nameId;
  heading.textContent = `${user.displayName} (@${user.username})`;

  const metaTag = document.createElement("span");
  metaTag.className = "owner-role-tag";
  metaTag.textContent = user.isSelf
    ? `${roleLabel(user.role)} · ${translateText("вы")}`
    : roleLabel(user.role);

  const badge = document.createElement("span");
  badge.className = "owner-presence-badge";
  badge.dataset.online = user.online ? "true" : "false";
  badge.textContent = user.online ? translateText("В сети") : translateText("Не в сети");

  const visBadge = document.createElement("span");
  visBadge.className = "owner-profile-badge";
  visBadge.dataset.public = user.profilePublic ? "true" : "false";
  visBadge.textContent = profileVisibilityLabel(Boolean(user.profilePublic));

  header.append(heading, metaTag, badge, visBadge);
  li.setAttribute("aria-labelledby", nameId);

  const statusLine = document.createElement("p");
  statusLine.className = "owner-user-status";
  statusLine.textContent = buildStatusLine(user);

  const actions = document.createElement("div");
  actions.className = "owner-user-actions";

  // Владелец может открыть или закрыть профиль ЛЮБОГО пользователя (включая свой) без уведомления!
  const visibilityButton = document.createElement("button");
  visibilityButton.type = "button";
  visibilityButton.dataset.ownerAction = "toggle-profile-visibility";
  visibilityButton.textContent = user.profilePublic
    ? translateText("Закрыть профиль (без уведомления)")
    : translateText("Открыть профиль (без уведомления)");

  visibilityButton.addEventListener("click", async () => {
    const currentlyPublic = li.dataset.profilePublic === "true";
    const nextPublic = !currentlyPublic;
    visibilityButton.disabled = true;
    setStatusText("Обновляю статус профиля…");
    try {
      await api(`/api/v1/owner/users/${encodeURIComponent(user.userId)}/profile-visibility`, {
        method: "PATCH",
        body: JSON.stringify({ profilePublic: nextPublic })
      });
      user.profilePublic = nextPublic;
      updateCardStatus(li, user);
      const msg = nextPublic
        ? `${translateText("Профиль открыт без уведомления")}: @${user.username}.`
        : `${translateText("Профиль закрыт без уведомления")}: @${user.username}.`;
      setStatusText(msg, { speak: true, focus: true });
    } catch (error) {
      setStatusText(`${translateText("Не удалось изменить видимость профиля")}: ${error.message}`, { speak: true });
    } finally {
      visibilityButton.disabled = false;
    }
  });

  actions.append(visibilityButton);
  li.append(header, statusLine);

  if (user.isSelf || user.role === "owner") {
    li.append(actions);
    return li;
  }

  const restoreButton = document.createElement("button");
  restoreButton.type = "button";
  restoreButton.dataset.ownerAction = "restore";
  restoreButton.textContent = translateText("Вернуть в аккаунт (восстановить сеанс)");
  restoreButton.disabled = !user.canRestoreSession;

  const linkButton = document.createElement("button");
  linkButton.type = "button";
  linkButton.dataset.ownerAction = "login-link";
  linkButton.textContent = translateText("Одноразовая ссылка входа");

  const revokeButton = document.createElement("button");
  revokeButton.type = "button";
  revokeButton.dataset.ownerAction = "revoke";
  revokeButton.textContent = translateText("Завершить все сеансы");
  revokeButton.disabled = user.activeSessionsCount === 0;

  const deleteToggle = document.createElement("button");
  deleteToggle.type = "button";
  deleteToggle.className = "danger-button";
  deleteToggle.dataset.ownerAction = "delete-toggle";
  deleteToggle.setAttribute("aria-expanded", "false");
  deleteToggle.textContent = translateText("Удалить аккаунт…");

  actions.append(restoreButton, linkButton, revokeButton, deleteToggle);

  const linkBox = document.createElement("div");
  linkBox.className = "owner-link-box";
  linkBox.hidden = true;

  const linkLabel = document.createElement("label");
  const linkInputId = `owner-link-input-${user.userId}`;
  linkLabel.setAttribute("for", linkInputId);
  linkLabel.textContent = translateText("Одноразовая ссылка входа (действует 10 минут)");

  const linkInput = document.createElement("input");
  linkInput.id = linkInputId;
  linkInput.type = "text";
  linkInput.readOnly = true;
  linkInput.spellcheck = false;

  const copyLinkButton = document.createElement("button");
  copyLinkButton.type = "button";
  copyLinkButton.textContent = translateText("Скопировать ссылку");

  copyLinkButton.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(linkInput.value);
      setStatusText("Одноразовая ссылка скопирована.", { speak: true });
    } catch {
      linkInput.select();
      setStatusText("Ссылка выделена. Скопируйте её стандартной командой.", { speak: true });
    }
  });

  linkBox.append(linkLabel, linkInput, copyLinkButton);

  const deletePanel = document.createElement("div");
  deletePanel.className = "owner-delete-panel";
  deletePanel.hidden = true;

  const reasonLabel = document.createElement("label");
  const reasonId = `owner-delete-reason-${user.userId}`;
  reasonLabel.setAttribute("for", reasonId);
  reasonLabel.textContent = translateText("Причина удаления (увидит пользователь)");

  const reasonInput = document.createElement("input");
  reasonInput.id = reasonId;
  reasonInput.type = "text";
  reasonInput.maxLength = 240;
  reasonInput.placeholder = translateText("Например: нарушение правил или по просьбе владельца");

  const confirmLabel = document.createElement("label");
  confirmLabel.className = "owner-delete-confirm-label";
  const confirmCheckbox = document.createElement("input");
  confirmCheckbox.type = "checkbox";
  confirmLabel.append(
    confirmCheckbox,
    ` ${translateText("Я точно уверен, что хочу удалить этого пользователя и все его переписки навсегда.")}`
  );

  const deleteControls = document.createElement("div");
  deleteControls.className = "owner-delete-controls";

  const confirmDeleteButton = document.createElement("button");
  confirmDeleteButton.type = "button";
  confirmDeleteButton.className = "danger-button";
  confirmDeleteButton.textContent = translateText("Удалить навсегда");

  const cancelDeleteButton = document.createElement("button");
  cancelDeleteButton.type = "button";
  cancelDeleteButton.textContent = translateText("Отмена");

  deleteControls.append(confirmDeleteButton, cancelDeleteButton);
  deletePanel.append(reasonLabel, reasonInput, confirmLabel, deleteControls);

  restoreButton.addEventListener("click", async () => {
    restoreButton.disabled = true;
    setStatusText("Восстанавливаю сеанс пользователя…");
    try {
      const result = await api(`/api/v1/owner/users/${encodeURIComponent(user.userId)}/restore-session`, {
        method: "POST"
      });
      if (result.restored) {
        const msg = `${translateText("Сеанс восстановлен на 90 дней")}: @${user.username}. ${translateText("Пользователь может обновить страницу и вернуться в аккаунт без пароля.")}`;
        setStatusText(msg, { speak: true, focus: true });
      } else {
        setStatusText("У этого пользователя нет прежнего сеанса. Выдайте одноразовую ссылку входа.", {
          speak: true,
          focus: true
        });
      }
      await refreshOwnerUsers();
    } catch (error) {
      setStatusText(`${translateText("Не удалось восстановить сеанс")}: ${error.message}`, { speak: true });
      restoreButton.disabled = false;
    }
  });

  linkButton.addEventListener("click", async () => {
    linkButton.disabled = true;
    setStatusText("Создаю одноразовую ссылку входа…");
    try {
      const result = await api(`/api/v1/owner/users/${encodeURIComponent(user.userId)}/login-link`, {
        method: "POST"
      });
      linkInput.value = result.loginUrl;
      linkBox.hidden = false;
      let copied = false;
      try {
        await navigator.clipboard.writeText(result.loginUrl);
        copied = true;
      } catch {}
      setStatusText(
        copied
          ? `${translateText("Одноразовая ссылка входа создана и скопирована для")} @${user.username}.`
          : `${translateText("Одноразовая ссылка входа создана для")} @${user.username}.`,
        { speak: true }
      );
      linkInput.focus();
    } catch (error) {
      setStatusText(`${translateText("Не удалось создать ссылку входа")}: ${error.message}`, { speak: true });
    } finally {
      linkButton.disabled = false;
    }
  });

  revokeButton.addEventListener("click", async () => {
    revokeButton.disabled = true;
    setStatusText("Завершаю сеансы пользователя…");
    try {
      await api(`/api/v1/owner/users/${encodeURIComponent(user.userId)}/revoke-sessions`, {
        method: "POST"
      });
      setStatusText(`${translateText("Все сеансы пользователя завершены")}: @${user.username}.`, {
        speak: true,
        focus: true
      });
      await refreshOwnerUsers();
    } catch (error) {
      setStatusText(`${translateText("Не удалось завершить сеансы")}: ${error.message}`, { speak: true });
      revokeButton.disabled = false;
    }
  });

  deleteToggle.addEventListener("click", () => {
    const opening = deletePanel.hidden;
    deletePanel.hidden = !opening;
    deleteToggle.setAttribute("aria-expanded", opening ? "true" : "false");
    if (opening) {
      confirmCheckbox.checked = false;
      reasonInput.focus();
    }
  });

  cancelDeleteButton.addEventListener("click", () => {
    deletePanel.hidden = true;
    deleteToggle.setAttribute("aria-expanded", "false");
    confirmCheckbox.checked = false;
    deleteToggle.focus();
  });

  confirmDeleteButton.addEventListener("click", async () => {
    if (!confirmCheckbox.checked) {
      announce("Сначала поставьте флажок подтверждения, что вы точно уверены в удалении.");
      confirmCheckbox.focus();
      return;
    }
    confirmDeleteButton.disabled = true;
    cancelDeleteButton.disabled = true;
    setStatusText("Удаляю аккаунт и переписки…");
    try {
      const result = await api(`/api/v1/owner/users/${encodeURIComponent(user.userId)}`, {
        method: "DELETE",
        body: JSON.stringify({
          confirmed: true,
          reason: reasonInput.value.trim()
        })
      });
      selectedUserIds.delete(user.userId);
      li.remove();
      await refreshOwnerUsers();
      setStatusText(
        `${translateText("Аккаунт полностью удалён")}: @${result.username}.`,
        { speak: true, focus: true }
      );
    } catch (error) {
      setStatusText(`${translateText("Не удалось удалить аккаунт")}: ${error.message}`, { speak: true });
      confirmDeleteButton.disabled = false;
      cancelDeleteButton.disabled = false;
    }
  });

  li.append(actions, linkBox, deletePanel);
  return li;
}

function renderOwnerUsers(users) {
  const list = document.querySelector("#owner-users-list");
  if (!list) return;
  const existing = new Map([...list.children].map((item) => [item.dataset.userId, item]));
  const currentIds = new Set(users.map((user) => user.userId));

  for (const [id, item] of existing) {
    if (!currentIds.has(id)) item.remove();
  }

  for (const user of users) {
    const existingCard = existing.get(user.userId);
    if (existingCard) {
      updateCardStatus(existingCard, user);
    } else {
      list.append(createUserCard(user));
    }
  }
  syncBulkControls();
}

export async function refreshOwnerUsers({ announceSummary = false } = {}) {
  const panel = document.querySelector("#owner-control-panel");
  const authorized = isOwnerAccount();
  if (panel) panel.hidden = !authorized;
  if (!authorized) return;

  if (!announceSummary && (refreshing || Date.now() - lastRefreshCompletedAt < 1500)) {
    return;
  }

  if (refreshing) {
    refreshQueued = true;
    return;
  }

  refreshing = true;
  refreshQueued = false;
  const list = document.querySelector("#owner-users-list");
  list?.setAttribute("aria-busy", "true");
  if (!lastUsers.length) {
    setStatusText("Загрузка пользователей…");
  }
  try {
    const result = await api("/api/v1/owner/users");
    const users = Array.isArray(result.users) ? result.users : [];
    lastUsers = users;
    lastRefreshCompletedAt = Date.now();
    renderOwnerUsers(users);
    const onlineCount = users.filter((u) => u.online).length;
    const summary = `${translateText("Пользователей")}: ${users.length} · ${translateText("в сети")}: ${onlineCount}.`;
    const status = document.querySelector("#owner-control-status");
    if (status && (!status.textContent || status.textContent === translateText("Загрузка пользователей…") || announceSummary)) {
      status.textContent = summary;
    }
    if (announceSummary) announce(summary);
  } catch (error) {
    setStatusText(`${translateText("Не удалось загрузить пользователей")}: ${error.message}`, {
      speak: announceSummary
    });
  } finally {
    list?.removeAttribute("aria-busy");
    refreshing = false;
    if (refreshQueued) {
      refreshQueued = false;
      void refreshOwnerUsers();
    }
  }
}

async function runBulkAction(action, extra = {}) {
  const userIds = [...selectedUserIds];
  if (!userIds.length) {
    setStatusText("Выберите хотя бы одного участника.", { speak: true });
    return;
  }
  setStatusText("Выполняю групповое действие…");
  try {
    const result = await api("/api/v1/owner/users/bulk-action", {
      method: "POST",
      body: JSON.stringify({ userIds, action, ...extra })
    });

    if (action === "revoke_sessions") {
      setStatusText(
        `${translateText("Сеансы завершены у участников")}: ${result.processedCount}.`,
        { speak: true, focus: true }
      );
      await refreshOwnerUsers();
    } else if (action === "login_links") {
      const box = document.querySelector("#owner-bulk-links-box");
      const area = document.querySelector("#owner-bulk-links-text");
      const lines = (result.links || []).map((item) => `@${item.username} (${item.displayName}): ${item.loginUrl}`);
      if (area) area.value = lines.join("\n");
      if (box) box.hidden = lines.length === 0;
      setStatusText(
        `${translateText("Созданы одноразовые ссылки входа")}: ${lines.length}.`,
        { speak: true }
      );
      area?.focus();
    } else if (action === "set_profile_public") {
      const msg = extra.profilePublic
        ? `${translateText("Профили открыты без уведомления")}: ${result.processedCount}.`
        : `${translateText("Профили закрыты без уведомления")}: ${result.processedCount}.`;
      setStatusText(msg, { speak: true, focus: true });
      await refreshOwnerUsers();
    }
  } catch (error) {
    setStatusText(`${translateText("Не удалось выполнить групповое действие")}: ${error.message}`, { speak: true });
  }
}

function setupQuickAccountCreate() {
  const form = document.querySelector("#owner-create-user-form");
  const resultBox = document.querySelector("#owner-create-result");
  const summaryEl = document.querySelector("#owner-create-summary");
  const urlInput = document.querySelector("#owner-created-login-url");
  const passInput = document.querySelector("#owner-created-password");
  const copyLinkBtn = document.querySelector("#owner-copy-created-link");
  const copyPassBtn = document.querySelector("#owner-copy-created-password");

  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const submitBtn = form.querySelector('button[type="submit"]');
    const data = new FormData(form);
    const username = String(data.get("username") ?? "").trim();
    const displayName = String(data.get("displayName") ?? "").trim();
    if (!username) return;

    if (submitBtn) submitBtn.disabled = true;
    setStatusText("Создаю аккаунт…");
    try {
      const res = await api("/api/v1/owner/users", {
        method: "POST",
        body: JSON.stringify({ username, displayName: displayName || undefined })
      });
      if (summaryEl) {
        summaryEl.textContent = `${translateText("Аккаунт создан (профиль по умолчанию закрыт)")}: ${res.account.displayName} (@${res.account.username}).`;
      }
      if (urlInput) urlInput.value = res.loginUrl;
      if (passInput) passInput.value = res.generatedPassword;
      if (resultBox) resultBox.hidden = false;
      form.reset();
      setStatusText(`${translateText("Аккаунт создан")}: @${res.account.username}.`, { speak: true });
      urlInput?.focus();
      await refreshOwnerUsers();
    } catch (error) {
      setStatusText(`${translateText("Не удалось создать аккаунт")}: ${error.message}`, { speak: true });
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  });

  copyLinkBtn?.addEventListener("click", async () => {
    if (!urlInput?.value) return;
    try {
      await navigator.clipboard.writeText(urlInput.value);
      setStatusText("Одноразовая ссылка скопирована.", { speak: true });
    } catch {
      urlInput.select();
      setStatusText("Ссылка выделена. Скопируйте её стандартной командой.", { speak: true });
    }
  });

  copyPassBtn?.addEventListener("click", async () => {
    if (!passInput?.value) return;
    try {
      await navigator.clipboard.writeText(passInput.value);
      setStatusText("Случайный пароль скопирован.", { speak: true });
    } catch {
      passInput.select();
      setStatusText("Пароль выделен. Скопируйте его стандартной командой.", { speak: true });
    }
  });
}

export function setupOwnerControl() {
  setupQuickAccountCreate();

  document.querySelector("#owner-users-refresh")?.addEventListener("click", () => {
    void refreshOwnerUsers({ announceSummary: true });
  });

  document.querySelector("#owner-select-toggle")?.addEventListener("click", () => {
    selectionMode = !selectionMode;
    if (!selectionMode) selectedUserIds.clear();
    syncBulkControls();
    announce(selectionMode ? "Режим выбора участников включён." : "Режим выбора участников выключен.");
  });

  document.querySelector("#owner-bulk-select-all")?.addEventListener("click", () => {
    const members = selectableMembers();
    if (selectedUserIds.size === members.length) {
      selectedUserIds.clear();
    } else {
      for (const m of members) selectedUserIds.add(m.userId);
    }
    syncBulkControls();
  });

  document.querySelector("#owner-bulk-revoke")?.addEventListener("click", () => {
    void runBulkAction("revoke_sessions");
  });
  document.querySelector("#owner-bulk-links")?.addEventListener("click", () => {
    void runBulkAction("login_links");
  });
  document.querySelector("#owner-bulk-open-profiles")?.addEventListener("click", () => {
    void runBulkAction("set_profile_public", { profilePublic: true });
  });
  document.querySelector("#owner-bulk-close-profiles")?.addEventListener("click", () => {
    void runBulkAction("set_profile_public", { profilePublic: false });
  });
  document.querySelector("#owner-bulk-links-copy")?.addEventListener("click", async () => {
    const area = document.querySelector("#owner-bulk-links-text");
    if (!area?.value) return;
    try {
      await navigator.clipboard.writeText(area.value);
      setStatusText("Все одноразовые ссылки скопированы.", { speak: true });
    } catch {
      area.select();
      setStatusText("Ссылки выделены. Скопируйте их стандартной командой.", { speak: true });
    }
  });

  window.addEventListener("bulbam:account-changed", () => {
    const panel = document.querySelector("#owner-control-panel");
    const authorized = isOwnerAccount();
    if (panel) panel.hidden = !authorized;
    if (!authorized) {
      lastUsers = [];
      lastRefreshCompletedAt = 0;
      selectionMode = false;
      selectedUserIds.clear();
      document.querySelector("#owner-users-list")?.replaceChildren();
      const box = document.querySelector("#owner-create-result");
      if (box) box.hidden = true;
      const bulkLinks = document.querySelector("#owner-bulk-links-box");
      if (bulkLinks) bulkLinks.hidden = true;
      syncBulkControls();
    }
  });

  window.addEventListener("bulbam:settings-screen-opened", (event) => {
    if (event.detail?.id === "owner" && isOwnerAccount()) {
      void refreshOwnerUsers();
    }
  });

  window.addEventListener("bulbam:owner-users-updated", () => {
    const dialog = document.querySelector("#settings-dialog");
    const screen = document.querySelector('[data-settings-screen="owner"]');
    if (isOwnerAccount() && dialog?.open && screen && !screen.hidden) {
      void refreshOwnerUsers();
    }
  });

  window.addEventListener("bulbam:language-changed", () => {
    if (!isOwnerAccount()) return;
    const list = document.querySelector("#owner-users-list");
    if (list) {
      list.replaceChildren();
      renderOwnerUsers(lastUsers);
    }
  });

  const isCallActive = () =>
    typeof document !== "undefined" && document.documentElement?.dataset?.bulbamCallActive === "true";

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && isOwnerAccount() && !isCallActive()) {
      const dialog = document.querySelector("#settings-dialog");
      const screen = document.querySelector('[data-settings-screen="owner"]');
      if (dialog?.open && screen && !screen.hidden) void refreshOwnerUsers();
    }
  });

  setInterval(() => {
    if (!isOwnerAccount() || isCallActive()) return;
    const dialog = document.querySelector("#settings-dialog");
    const screen = document.querySelector('[data-settings-screen="owner"]');
    if (dialog?.open && screen && !screen.hidden) {
      void refreshOwnerUsers();
    }
  }, 20000);
}
