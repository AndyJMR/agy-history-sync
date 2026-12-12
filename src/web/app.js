import { apiGet, apiPost, escapeHtml, setProcessBlockedHandler } from "./api.js";
import { applyStaticTranslations, getLang, setLang, t } from "./i18n.js";
import { renderConversationsView, openTranscriptDrawer } from "./views/conversations.js";
import { renderExportImportView } from "./views/export-import.js";
import { renderRemoteSyncView } from "./views/remote-sync.js";
import { renderTrashBackupView } from "./views/trash-backup.js";

export const appState = {
  currentView: "conversations",
  status: null,
  selectedConversationIds: new Set(),
  exportImportTab: "export",
  remoteTab: "host",
  trashBackupTab: "trash",
};

const VIEW_TITLE_KEYS = {
  conversations: "titleConversations",
  "export-import": "titleExportImport",
  "remote-sync": "titleRemoteSync",
  "trash-backup": "titleTrashBackup",
};

export function showToast(message, type = "info") {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

export function openModal({ title, bodyHtml, footerHtml }) {
  document.getElementById("modal-title").textContent = title;
  document.getElementById("modal-body").innerHTML = bodyHtml;
  document.getElementById("modal-footer").innerHTML = footerHtml || "";
  document.getElementById("modal-backdrop").classList.remove("hidden");
}

export function closeModal() {
  document.getElementById("modal-backdrop").classList.add("hidden");
}

export function showProcessBlockedModal(processes = []) {
  const procList = processes.length > 0 ? processes.join(", ") : "Antigravity / language_server";
  openModal({
    title: t("blockedTitle"),
    bodyHtml: `
      <p style="margin-top:0">${escapeHtml(t("blockedDetected"))}</p>
      <div class="code-box" style="margin-bottom:12px;color:var(--warning-text);background:var(--warning-bg);border-color:var(--warning-border)">${escapeHtml(procList)}</div>
      <p class="muted" style="font-size:13px">${escapeHtml(t("blockedDesc"))}</p>
      <p class="muted" style="font-size:12px;margin-bottom:0">${escapeHtml(t("blockedReadonlyHint"))}</p>
    `,
    footerHtml: `
      <button class="btn btn-outline" id="modal-btn-close">${escapeHtml(t("btnGotIt"))}</button>
      <button class="btn btn-primary" id="modal-btn-recheck">${escapeHtml(t("btnRecheckNow"))}</button>
    `,
  });
  document.getElementById("modal-btn-close").onclick = closeModal;
  document.getElementById("modal-btn-recheck").onclick = async () => {
    const st = await refreshStatus();
    if (!st.processStatus.running) {
      closeModal();
      showToast(t("processClosedToast"), "success");
    } else {
      showToast(t("processStillRunningToast", { processes: st.processStatus.processes.join(", ") }), "warning");
    }
  };
}

function openSettingsModal() {
  const p = appState.status?.paths || {};
  openModal({
    title: t("settingsTitle"),
    bodyHtml: `
      <p class="muted" style="margin-top:0">${escapeHtml(t("settingsDesc"))}</p>
      <div style="display:flex;flex-direction:column;gap:10px">
        <label>
          <div class="muted" style="margin-bottom:4px">${escapeHtml(t("settingsAgyDir"))}</div>
          <input type="text" id="set-agy-dir" class="full-width" value="${escapeHtml(p.agyDir || "")}" />
        </label>
        <label>
          <div class="muted" style="margin-bottom:4px">${escapeHtml(t("settingsConfigDir"))}</div>
          <input type="text" id="set-config-dir" class="full-width" value="${escapeHtml(p.configDir || "")}" />
        </label>
      </div>
    `,
    footerHtml: `
      <button class="btn btn-outline" id="set-btn-reset">${escapeHtml(t("btnResetAuto"))}</button>
      <button class="btn btn-primary" id="set-btn-save">${escapeHtml(t("btnSaveRefresh"))}</button>
    `,
  });

  document.getElementById("set-btn-reset").onclick = async () => {
    await apiPost("/api/settings/paths", { reset: true });
    closeModal();
    await refreshStatus();
    await renderCurrentView();
    showToast(t("settingsResetToast"), "success");
  };

  document.getElementById("set-btn-save").onclick = async () => {
    const agyDir = document.getElementById("set-agy-dir").value.trim();
    const configDir = document.getElementById("set-config-dir").value.trim();
    await apiPost("/api/settings/paths", { agyDir, configDir });
    closeModal();
    await refreshStatus();
    await renderCurrentView();
    showToast(t("settingsSavedToast"), "success");
  };
}

function updateSidebarDirUI(status) {
  const dirEl = document.getElementById("sidebar-agy-dir");
  if (!dirEl) return;
  dirEl.textContent = status?.paths?.agyDir || t("loading");
}

function updateProcessIndicatorUI(status) {
  if (!status) return;
  const dot = document.getElementById("process-dot");
  const text = document.getElementById("process-text");
  if (status.processStatus.running) {
    dot.className = "status-dot running";
    text.textContent = t("processRunning");
  } else {
    dot.className = "status-dot safe";
    text.textContent = t("processSafe");
  }
}

export async function refreshStatus() {
  try {
    const status = await apiGet("/api/status");
    appState.status = status;

    document.getElementById("host-pill").textContent = `${status.hostname} (${status.platform})`;
    const verEl = document.getElementById("app-version");
    if (verEl && status.version) {
      verEl.textContent = `v${status.version}`;
    }
    updateSidebarDirUI(status);
    document.getElementById("badge-conversations").textContent = String(status.counts.conversations);
    document.getElementById("badge-trash").textContent = String(status.counts.trash);
    updateProcessIndicatorUI(status);

    try {
      const host = await apiGet("/api/remote/host/status");
      document.getElementById("dot-remote-host").classList.toggle("on", Boolean(host.active));
    } catch {
      // ignore
    }

    return status;
  } catch (err) {
    showToast(t("statusFetchFailed", { error: err.message }), "error");
    return null;
  }
}

export async function switchView(viewName, subTab = null) {
  appState.currentView = viewName;
  if (viewName === "export-import" && subTab) appState.exportImportTab = subTab;
  if (viewName === "remote-sync" && subTab) appState.remoteTab = subTab;
  if (viewName === "trash-backup" && subTab) appState.trashBackupTab = subTab;

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });
  document.getElementById("page-title").textContent = t(VIEW_TITLE_KEYS[viewName] || "titleConversations");
  await renderCurrentView();
}

export async function renderCurrentView() {
  const container = document.getElementById("view-container");
  if (appState.currentView === "conversations") {
    await renderConversationsView(container, appState, {
      refreshStatus,
      showToast,
      switchView,
      openTranscriptDrawer,
    });
  } else if (appState.currentView === "export-import") {
    await renderExportImportView(container, appState, {
      refreshStatus,
      showToast,
      switchView,
    });
  } else if (appState.currentView === "remote-sync") {
    await renderRemoteSyncView(container, appState, {
      refreshStatus,
      showToast,
      showProcessBlockedModal,
    });
  } else if (appState.currentView === "trash-backup") {
    await renderTrashBackupView(container, appState, {
      refreshStatus,
      showToast,
    });
  }
}

// Theme switcher (light default / dark)
const THEME_KEY = "agy_sync_theme";
const SVG_MOON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>`;
const SVG_SUN = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>`;

function renderThemeButton() {
  const mode = document.documentElement.getAttribute("data-theme") || "light";
  const btn = document.getElementById("btn-toggle-theme");
  if (btn) {
    btn.innerHTML = mode === "dark" ? `${SVG_SUN}<span>${t("themeLight")}</span>` : `${SVG_MOON}<span>${t("themeDark")}</span>`;
    btn.title = mode === "dark" ? t("themeToLight") : t("themeToDark");
  }
}

function applyTheme(theme) {
  const mode = theme === "dark" ? "dark" : "light";
  document.documentElement.setAttribute("data-theme", mode);
  try {
    localStorage.setItem(THEME_KEY, mode);
  } catch {
    // ignore
  }
  renderThemeButton();
}

applyStaticTranslations();
updateSidebarDirUI(appState.status);
applyTheme(localStorage.getItem(THEME_KEY) || "light");

document.getElementById("btn-toggle-theme").onclick = () => {
  const current = document.documentElement.getAttribute("data-theme") || "light";
  applyTheme(current === "dark" ? "light" : "dark");
};

document.getElementById("btn-toggle-lang").onclick = async () => {
  setLang(getLang() === "en" ? "zh" : "en");
  applyStaticTranslations();
  renderThemeButton();
  document.getElementById("page-title").textContent = t(
    VIEW_TITLE_KEYS[appState.currentView] || "titleConversations"
  );
  updateSidebarDirUI(appState.status);
  updateProcessIndicatorUI(appState.status);
  await renderCurrentView();
};

// Event bindings
setProcessBlockedHandler((processes) => showProcessBlockedModal(processes));

document.getElementById("nav-list").addEventListener("click", (e) => {
  const btn = e.target.closest(".nav-item");
  if (btn && btn.dataset.view) {
    switchView(btn.dataset.view);
  }
});

document.getElementById("btn-recheck-process").onclick = async () => {
  const st = await refreshStatus();
  if (st) {
    showToast(
      st.processStatus.running
        ? t("processDetectedRunningToast", { processes: st.processStatus.processes.join(", ") })
        : t("processClosedToast"),
      st.processStatus.running ? "warning" : "success"
    );
  }
};

document.getElementById("btn-open-settings").onclick = openSettingsModal;
document.getElementById("sidebar-dir-info").onclick = openSettingsModal;
document.getElementById("btn-close-modal").onclick = closeModal;
document.getElementById("modal-backdrop").addEventListener("click", (e) => {
  if (e.target.id === "modal-backdrop") closeModal();
});

// Initial boot
(async () => {
  await refreshStatus();
  await renderCurrentView();
})();
