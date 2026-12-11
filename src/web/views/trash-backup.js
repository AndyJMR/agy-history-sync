import { apiDelete, apiGet, apiPost, escapeHtml, formatBytes, formatTime } from "../api.js";
import { t } from "../i18n.js";

export async function renderTrashBackupView(container, appState, helpers) {
  const activeTab = appState.trashBackupTab || "trash";

  container.innerHTML = `
    <div class="tabs">
      <button class="tab-btn ${activeTab === "trash" ? "active" : ""}" data-tab="trash">${escapeHtml(t("tabTrash"))}</button>
      <button class="tab-btn ${activeTab === "backups" ? "active" : ""}" data-tab="backups">${escapeHtml(t("tabBackups"))}</button>
    </div>
    <div id="tb-content"></div>
  `;

  container.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.onclick = () => {
      appState.trashBackupTab = btn.dataset.tab;
      renderTrashBackupView(container, appState, helpers);
    };
  });

  const body = document.getElementById("tb-content");
  if (activeTab === "trash") {
    await renderTrashTab(body, helpers);
  } else {
    await renderBackupsTab(body, helpers);
  }
}

async function renderTrashTab(body, helpers) {
  const { items } = await apiGet("/api/trash");
  const totalBytes = items.reduce((sum, i) => sum + (i.totalBytes || 0), 0);

  body.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">${escapeHtml(t("trashHeader", { count: items.length, size: formatBytes(totalBytes) }))}</h3>
          <div class="muted">${escapeHtml(t("trashDesc"))}</div>
        </div>
        <button class="btn btn-danger btn-sm" id="btn-empty-trash" ${items.length === 0 ? "disabled" : ""}>${escapeHtml(t("btnEmptyTrash"))}</button>
      </div>

      ${
        items.length === 0
          ? `<div class="empty-state">${escapeHtml(t("trashEmpty"))}</div>`
          : `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>${escapeHtml(t("colIncludedConvs"))}</th>
                <th style="width:90px">${escapeHtml(t("colCount"))}</th>
                <th style="width:95px">${escapeHtml(t("colSize"))}</th>
                <th style="width:145px">${escapeHtml(t("colDeletedAt"))}</th>
                <th style="width:190px">${escapeHtml(t("colActions"))}</th>
              </tr>
            </thead>
            <tbody>
              ${items
                .map((item) => {
                  const titles = (item.items || []).map((x) => x.title).slice(0, 3).join(" / ");
                  return `
                    <tr>
                      <td>
                        <div><b>${escapeHtml(titles || item.trashId)}</b></div>
                        <div class="muted">${escapeHtml(item.trashId)}</div>
                      </td>
                      <td>${escapeHtml(t("countUnit", { count: item.count }))}</td>
                      <td>${formatBytes(item.totalBytes)}</td>
                      <td class="muted">${formatTime(item.deletedAt)}</td>
                      <td>
                        <div style="display:flex;gap:6px">
                          <button class="btn btn-primary btn-sm btn-restore-trash" data-id="${escapeHtml(item.trashId)}">${escapeHtml(t("btnRestore"))}</button>
                          <button class="btn btn-danger btn-sm btn-purge-trash" data-id="${escapeHtml(item.trashId)}">${escapeHtml(t("btnPurge"))}</button>
                        </div>
                      </td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        </div>`
      }
    </div>
  `;

  const emptyBtn = document.getElementById("btn-empty-trash");
  if (emptyBtn) {
    emptyBtn.onclick = async () => {
      if (!confirm(t("confirmEmptyTrash"))) return;
      const res = await apiPost("/api/trash/empty");
      helpers.showToast(t("emptiedTrashToast", { size: formatBytes(res.result.freedBytes) }), "success");
      await helpers.refreshStatus();
      await renderTrashTab(body, helpers);
    };
  }

  body.querySelectorAll(".btn-restore-trash").forEach((btn) => {
    btn.onclick = async () => {
      try {
        const res = await apiPost(`/api/trash/${encodeURIComponent(btn.dataset.id)}/restore`);
        helpers.showToast(t("restoredTrashToast", { count: res.result.restoredCount }), "success");
        await helpers.refreshStatus();
        await renderTrashTab(body, helpers);
      } catch (err) {
        if (err.code !== "ANTIGRAVITY_RUNNING") {
          helpers.showToast(t("restoreFailedToast", { error: err.message }), "error");
        }
      }
    };
  });

  body.querySelectorAll(".btn-purge-trash").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(t("confirmPurgeTrash"))) return;
      const res = await apiDelete(`/api/trash/${encodeURIComponent(btn.dataset.id)}`);
      helpers.showToast(t("purgedTrashToast", { size: formatBytes(res.result.freedBytes) }), "success");
      await helpers.refreshStatus();
      await renderTrashTab(body, helpers);
    };
  });
}

async function renderBackupsTab(body, helpers) {
  const { items } = await apiGet("/api/backups");

  body.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">${escapeHtml(t("backupsHeader", { count: items.length }))}</h3>
          <div class="muted">${escapeHtml(t("backupsDesc"))}</div>
        </div>
      </div>

      ${
        items.length === 0
          ? `<div class="empty-state">${escapeHtml(t("backupsEmpty"))}</div>`
          : `
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>${escapeHtml(t("colBackupId"))}</th>
                <th>${escapeHtml(t("colMergeSummary"))}</th>
                <th style="width:95px">${escapeHtml(t("colSize"))}</th>
                <th style="width:145px">${escapeHtml(t("colCreatedAt"))}</th>
                <th style="width:180px">${escapeHtml(t("colActions"))}</th>
              </tr>
            </thead>
            <tbody>
              ${items
                .map((b) => {
                  const r = b.report;
                  const summaryText = r
                    ? t("backupSummaryText", {
                        added: r.summaryInserted || 0,
                        updated: r.summaryUpdated || 0,
                        remapped: r.remappedRows || 0,
                      })
                    : t("backupDefaultSummary");
                  return `
                    <tr>
                      <td><code>${escapeHtml(b.backupId)}</code></td>
                      <td class="muted">${escapeHtml(summaryText)}</td>
                      <td>${formatBytes(b.totalBytes)}</td>
                      <td class="muted">${formatTime(b.createdAt)}</td>
                      <td>
                        <div style="display:flex;gap:6px">
                          <button class="btn btn-primary btn-sm btn-rollback-bk" data-id="${escapeHtml(b.backupId)}">${escapeHtml(t("btnRollback"))}</button>
                          <button class="btn btn-danger btn-sm btn-del-bk" data-id="${escapeHtml(b.backupId)}">${escapeHtml(t("btnDelete"))}</button>
                        </div>
                      </td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        </div>`
      }
    </div>
  `;

  body.querySelectorAll(".btn-rollback-bk").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(t("confirmRollback", { id: btn.dataset.id }))) {
        return;
      }
      try {
        await apiPost(`/api/backups/${encodeURIComponent(btn.dataset.id)}/rollback`);
        helpers.showToast(t("rollbackDoneToast"), "success");
        await helpers.refreshStatus();
      } catch (err) {
        if (err.code !== "ANTIGRAVITY_RUNNING") {
          helpers.showToast(t("rollbackFailedToast", { error: err.message }), "error");
        }
      }
    };
  });

  body.querySelectorAll(".btn-del-bk").forEach((btn) => {
    btn.onclick = async () => {
      if (!confirm(t("confirmDeleteBackup", { id: btn.dataset.id }))) return;
      const res = await apiDelete(`/api/backups/${encodeURIComponent(btn.dataset.id)}`);
      helpers.showToast(t("deletedBackupToast", { size: formatBytes(res.result.freedBytes) }), "success");
      await helpers.refreshStatus();
      await renderBackupsTab(body, helpers);
    };
  });
}
