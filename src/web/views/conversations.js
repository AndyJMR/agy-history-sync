import { apiGet, apiPost, escapeHtml, formatBytes, formatTime } from "../api.js";
import { t } from "../i18n.js";

const filterState = {
  search: "",
  workspace: "",
  dateFrom: "",
  dateTo: "",
  sortBy: "last_modified_time",
  sortDir: "desc",
  expandedParents: new Set(),
};

let currentDrawerConv = null;

export async function openTranscriptDrawer(conv) {
  currentDrawerConv = conv;
  const backdrop = document.getElementById("drawer-backdrop");
  const drawer = document.getElementById("transcript-drawer");
  const titleEl = document.getElementById("drawer-title");
  titleEl.removeAttribute("data-i18n");
  titleEl.textContent = conv.title || conv.conversation_id;
  document.getElementById("drawer-meta").textContent = t("drawerMeta", {
    project: conv.projectName || "",
    steps: conv.step_count,
    time: formatTime(conv.last_modified_time),
  });
  backdrop.classList.remove("hidden");
  drawer.classList.remove("hidden");
  await loadTranscriptMessages(0, false);
}

function closeDrawer() {
  document.getElementById("drawer-backdrop").classList.add("hidden");
  document.getElementById("transcript-drawer").classList.add("hidden");
  const titleEl = document.getElementById("drawer-title");
  titleEl.setAttribute("data-i18n", "drawerDefaultTitle");
  titleEl.textContent = t("drawerDefaultTitle");
  currentDrawerConv = null;
}

document.getElementById("btn-close-drawer").onclick = closeDrawer;
document.getElementById("drawer-backdrop").onclick = closeDrawer;
document.getElementById("drawer-show-tools").onchange = () => {
  if (currentDrawerConv) loadTranscriptMessages(0, false);
};

async function loadTranscriptMessages(offset = 0, append = false) {
  if (!currentDrawerConv) return;
  const body = document.getElementById("drawer-body");
  if (!append) {
    body.innerHTML = `<div class="empty-state">${escapeHtml(t("drawerLoading"))}</div>`;
  }
  const showTools = document.getElementById("drawer-show-tools").checked ? "1" : "0";
  try {
    const data = await apiGet(
      `/api/conversations/${encodeURIComponent(currentDrawerConv.conversation_id)}/transcript?offset=${offset}&limit=80&includeTools=${showTools}`
    );
    if (!data.exists) {
      body.innerHTML = `<div class="empty-state">${escapeHtml(t("drawerNoFile"))}</div>`;
      return;
    }
    if (data.messages.length === 0 && !append) {
      body.innerHTML = `<div class="empty-state">${escapeHtml(t("drawerNoMessages"))}</div>`;
      return;
    }

    const html = data.messages
      .map((m) => {
        const cls =
          m.role === "user"
            ? "msg-user"
            : m.role === "assistant"
              ? "msg-assistant"
              : m.role === "error"
                ? "msg-error"
                : "msg-tool";
        const roleLabel =
          m.role === "user"
            ? escapeHtml(t("drawerRoleUser"))
            : m.role === "assistant"
              ? `${escapeHtml(t("drawerRoleAssistant"))} ${m.model ? `(${escapeHtml(m.model)})` : ""}`
              : m.role === "error"
                ? escapeHtml(t("drawerRoleError"))
                : escapeHtml(m.toolName || m.type);
        const toolCallsHtml =
          m.toolCalls && m.toolCalls.length > 0
            ? `<details style="margin-top:6px"><summary class="muted">${escapeHtml(t("drawerToolsCalled", { count: m.toolCalls.length }))}</summary>${m.toolCalls
                .map(
                  (tc) =>
                    `<div class="code-box" style="margin-top:4px"><b>${escapeHtml(tc.name)}</b>: ${escapeHtml(tc.summary)}</div>`
                )
                .join("")}</details>`
            : "";
        return `
          <div class="msg-bubble ${cls}">
            <div class="msg-role">${roleLabel} ${m.timestamp ? `· ${formatTime(m.timestamp)}` : ""}</div>
            <div>${escapeHtml(m.content || (m.thinking ? t("drawerThinkingOnly") : ""))}</div>
            ${toolCallsHtml}
          </div>
        `;
      })
      .join("");

    if (!append) body.innerHTML = "";
    const oldMore = body.querySelector(".load-more-wrap");
    if (oldMore) oldMore.remove();
    body.insertAdjacentHTML("beforeend", html);

    if (data.hasMore) {
      const wrap = document.createElement("div");
      wrap.className = "load-more-wrap";
      wrap.style.textAlign = "center";
      wrap.innerHTML = `<button class="btn btn-outline btn-sm">${escapeHtml(
        t("drawerLoadMore", { loaded: offset + data.messages.length, total: data.totalMessages })
      )}</button>`;
      wrap.querySelector("button").onclick = () =>
        loadTranscriptMessages(offset + data.messages.length, true);
      body.appendChild(wrap);
    }
  } catch (err) {
    body.innerHTML = `<div class="empty-state">${escapeHtml(t("drawerLoadFailed", { error: err.message }))}</div>`;
  }
}

export async function renderConversationsView(container, appState, helpers) {
  container.innerHTML = `
    <div class="toolbar">
      <input type="search" id="conv-search" class="grow" placeholder="${escapeHtml(t("searchPlaceholder"))}" value="${escapeHtml(filterState.search)}" />
      <select id="conv-workspace">
        <option value="">${escapeHtml(t("allWorkspaces"))}</option>
      </select>
      <input type="date" id="conv-date-from" value="${escapeHtml(filterState.dateFrom)}" title="${escapeHtml(t("dateFromTitle"))}" />
      <input type="date" id="conv-date-to" value="${escapeHtml(filterState.dateTo)}" title="${escapeHtml(t("dateToTitle"))}" />
      <select id="conv-sort">
        <option value="last_modified_time:desc">${escapeHtml(t("sortModifiedDesc"))}</option>
        <option value="last_modified_time:asc">${escapeHtml(t("sortModifiedAsc"))}</option>
        <option value="step_count:desc">${escapeHtml(t("sortStepsDesc"))}</option>
        <option value="size:desc">${escapeHtml(t("sortSizeDesc"))}</option>
      </select>
      <button class="btn btn-primary" id="btn-conv-search">${escapeHtml(t("btnSearch"))}</button>
    </div>

    <div class="bulk-bar hidden" id="conv-bulk-bar">
      <div id="conv-selected-label"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn btn-outline btn-sm" id="btn-select-filtered">${escapeHtml(t("btnSelectFiltered"))}</button>
        <button class="btn btn-outline btn-sm" id="btn-clear-selection">${escapeHtml(t("btnClearSelection"))}</button>
        <button class="btn btn-primary btn-sm" id="btn-bulk-export">${escapeHtml(t("btnBulkExport"))}</button>
        <button class="btn btn-danger btn-sm" id="btn-bulk-delete">${escapeHtml(t("btnBulkDelete"))}</button>
      </div>
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th style="width:38px"><input type="checkbox" id="chk-all-conv" /></th>
            <th>${escapeHtml(t("colTitlePreview"))}</th>
            <th style="width:170px">${escapeHtml(t("colWorkspace"))}</th>
            <th style="width:80px">${escapeHtml(t("colSteps"))}</th>
            <th style="width:95px">${escapeHtml(t("colSize"))}</th>
            <th style="width:140px">${escapeHtml(t("colUpdated"))}</th>
            <th style="width:82px">${escapeHtml(t("colActions"))}</th>
          </tr>
        </thead>
        <tbody id="conv-tbody">
          <tr><td colspan="7" class="empty-state">${escapeHtml(t("loadingConversations"))}</td></tr>
        </tbody>
      </table>
    </div>
  `;

  document.getElementById("conv-sort").value = `${filterState.sortBy}:${filterState.sortDir}`;

  let lastData = null;

  async function loadAndRender() {
    const params = new URLSearchParams({
      search: filterState.search,
      workspace: filterState.workspace,
      dateFrom: filterState.dateFrom,
      dateTo: filterState.dateTo,
      sortBy: filterState.sortBy,
      sortDir: filterState.sortDir,
    });
    const data = await apiGet(`/api/conversations?${params.toString()}`);
    lastData = data;

    const wsSel = document.getElementById("conv-workspace");
    const prevVal = filterState.workspace;
    wsSel.innerHTML =
      `<option value="">${escapeHtml(t("allWorkspacesCount", { count: data.total }))}</option>` +
      data.workspaces
        .map(
          (w) =>
            `<option value="${escapeHtml(w.key)}">${escapeHtml(w.projectName)} (${w.count})</option>`
        )
        .join("");
    wsSel.value = prevVal;

    renderTableRows(data.items);
    updateBulkBar();
  }

  function updateBulkBar() {
    const count = appState.selectedConversationIds.size;
    const bar = document.getElementById("conv-bulk-bar");
    document.getElementById("conv-selected-label").innerHTML = t("selectedCountText", { count });
    bar.classList.toggle("hidden", count === 0);
  }

  function renderTableRows(items) {
    const tbody = document.getElementById("conv-tbody");
    if (!items || items.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">${escapeHtml(t("noConversations"))}</td></tr>`;
      return;
    }

    const byId = new Map(items.map((i) => [i.conversation_id, i]));
    const childrenMap = new Map();
    const topLevel = [];

    for (const item of items) {
      if (item.parent_id && byId.has(item.parent_id)) {
        if (!childrenMap.has(item.parent_id)) childrenMap.set(item.parent_id, []);
        childrenMap.get(item.parent_id).push(item);
      } else {
        topLevel.push(item);
      }
    }

    const rowsHtml = [];
    const renderRow = (item, isChild) => {
      const checked = appState.selectedConversationIds.has(item.conversation_id) ? "checked" : "";
      const kids = childrenMap.get(item.conversation_id) || [];
      const expanded = filterState.expandedParents.has(item.conversation_id);
      const toggleBtn =
        kids.length > 0
          ? `<button class="btn btn-ghost btn-sm btn-toggle-kids" data-id="${escapeHtml(item.conversation_id)}" style="padding:1px 6px;margin-right:4px">${expanded ? "▾" : "▸"} ${escapeHtml(t("childToggle", { count: kids.length }))}</button>`
          : "";

      rowsHtml.push(`
        <tr class="${isChild ? "row-child" : ""}">
          <td><input type="checkbox" class="chk-conv" data-id="${escapeHtml(item.conversation_id)}" ${checked} /></td>
          <td>
            <div style="display:flex;align-items:center;gap:4px">
              ${isChild ? '<span class="muted">↳</span>' : ""}
              ${toggleBtn}
              <span class="conv-title" data-preview-id="${escapeHtml(item.conversation_id)}">${escapeHtml(item.title)}</span>
            </div>
            <div class="conv-preview">${escapeHtml(item.preview || item.conversation_id)}</div>
          </td>
          <td>
            <div>${escapeHtml(item.projectName)}</div>
            <div class="muted" style="font-size:11px;max-width:165px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(item.displayPath)}">${escapeHtml(item.displayPath || "-")}</div>
          </td>
          <td>${item.step_count}</td>
          <td>${formatBytes(item.size_bytes)}</td>
          <td class="muted">${formatTime(item.last_modified_time)}</td>
          <td>
            <button class="btn btn-outline btn-sm btn-preview" data-id="${escapeHtml(item.conversation_id)}">${escapeHtml(t("btnPreview"))}</button>
          </td>
        </tr>
      `);

      if (kids.length > 0 && expanded) {
        for (const kid of kids) {
          renderRow(kid, true);
        }
      }
    };

    for (const item of topLevel) {
      renderRow(item, false);
    }

    tbody.innerHTML = rowsHtml.join("");

    tbody.querySelectorAll(".chk-conv").forEach((chk) => {
      chk.onchange = () => {
        const id = chk.dataset.id;
        const item = byId.get(id);
        if (chk.checked) {
          appState.selectedConversationIds.add(id);
          if (item?.children_ids) {
            item.children_ids.forEach((cid) => appState.selectedConversationIds.add(cid));
          }
        } else {
          appState.selectedConversationIds.delete(id);
          if (item?.children_ids) {
            item.children_ids.forEach((cid) => appState.selectedConversationIds.delete(cid));
          }
        }
        renderTableRows(items);
        updateBulkBar();
      };
    });

    tbody.querySelectorAll(".btn-toggle-kids").forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.id;
        if (filterState.expandedParents.has(id)) filterState.expandedParents.delete(id);
        else filterState.expandedParents.add(id);
        renderTableRows(items);
      };
    });

    const openById = (id) => {
      const item = byId.get(id);
      if (item) helpers.openTranscriptDrawer(item);
    };
    tbody.querySelectorAll(".btn-preview").forEach((btn) => {
      btn.onclick = () => openById(btn.dataset.id);
    });
    tbody.querySelectorAll(".conv-title").forEach((el) => {
      el.onclick = () => openById(el.dataset.previewId);
    });
  }

  const triggerSearch = () => {
    filterState.search = document.getElementById("conv-search").value.trim();
    filterState.workspace = document.getElementById("conv-workspace").value;
    filterState.dateFrom = document.getElementById("conv-date-from").value;
    filterState.dateTo = document.getElementById("conv-date-to").value;
    const [sb, sd] = document.getElementById("conv-sort").value.split(":");
    filterState.sortBy = sb;
    filterState.sortDir = sd;
    loadAndRender();
  };

  document.getElementById("btn-conv-search").onclick = triggerSearch;
  document.getElementById("conv-workspace").onchange = triggerSearch;
  document.getElementById("conv-sort").onchange = triggerSearch;
  document.getElementById("conv-search").addEventListener("keydown", (e) => {
    if (e.key === "Enter") triggerSearch();
  });

  document.getElementById("chk-all-conv").onchange = (e) => {
    if (!lastData) return;
    if (e.target.checked) {
      lastData.items.forEach((i) => appState.selectedConversationIds.add(i.conversation_id));
    } else {
      lastData.items.forEach((i) => appState.selectedConversationIds.delete(i.conversation_id));
    }
    renderTableRows(lastData.items);
    updateBulkBar();
  };

  document.getElementById("btn-select-filtered").onclick = () => {
    if (!lastData) return;
    lastData.items.forEach((i) => appState.selectedConversationIds.add(i.conversation_id));
    renderTableRows(lastData.items);
    updateBulkBar();
  };

  document.getElementById("btn-clear-selection").onclick = () => {
    appState.selectedConversationIds.clear();
    if (lastData) renderTableRows(lastData.items);
    updateBulkBar();
  };

  document.getElementById("btn-bulk-export").onclick = () => {
    helpers.switchView("export-import", "export");
  };

  document.getElementById("btn-bulk-delete").onclick = async () => {
    const ids = [...appState.selectedConversationIds];
    if (ids.length === 0) return;
    if (!confirm(t("confirmDeleteTrash", { count: ids.length }))) {
      return;
    }
    try {
      const res = await apiPost("/api/conversations/delete", { ids });
      appState.selectedConversationIds.clear();
      helpers.showToast(t("movedToTrashToast", { count: res.trash.count }), "success");
      await helpers.refreshStatus();
      await loadAndRender();
    } catch (err) {
      if (err.code !== "ANTIGRAVITY_RUNNING") {
        helpers.showToast(t("deleteFailedToast", { error: err.message }), "error");
      }
    }
  };

  await loadAndRender();
}
