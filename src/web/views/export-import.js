import { apiGet, apiPost, apiRequest, escapeHtml, formatBytes, formatTime } from "../api.js";
import { t } from "../i18n.js";

let currentInspection = null;

export async function renderExportImportView(container, appState, helpers) {
  const activeTab = appState.exportImportTab || "export";

  container.innerHTML = `
    <div class="tabs">
      <button class="tab-btn ${activeTab === "export" ? "active" : ""}" data-tab="export">${escapeHtml(t("tabExport"))}</button>
      <button class="tab-btn ${activeTab === "import" ? "active" : ""}" data-tab="import">${escapeHtml(t("tabImport"))}</button>
    </div>
    <div id="ei-content"></div>
  `;

  container.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.onclick = () => {
      appState.exportImportTab = btn.dataset.tab;
      renderExportImportView(container, appState, helpers);
    };
  });

  const body = document.getElementById("ei-content");
  if (activeTab === "export") {
    await renderExportTab(body, appState, helpers);
  } else {
    renderImportTab(body, appState, helpers);
  }
}

async function renderExportTab(body, appState, helpers) {
  body.innerHTML = `<div class="empty-state">${escapeHtml(t("scanningMemory"))}</div>`;
  const mem = await apiGet("/api/memory/summary");
  const selectedCount = appState.selectedConversationIds.size;
  const totalConvs = appState.status?.counts?.conversations || 0;

  body.innerHTML = `
    <div class="card">
      <div class="card-header">
        <h3 class="card-title">${escapeHtml(t("expStep1"))}</h3>
        <button class="btn btn-outline btn-sm" id="btn-go-pick">${escapeHtml(t("btnGoPick"))}</button>
      </div>
      <div style="display:flex;gap:18px;flex-wrap:wrap">
        <label class="checkbox-inline" style="color:var(--text);font-size:13px">
          <input type="radio" name="exp-scope" value="selected" ${selectedCount > 0 ? "checked" : ""} />
          <span>${t("expScopeSelected", { count: selectedCount })}</span>
        </label>
        <label class="checkbox-inline" style="color:var(--text);font-size:13px">
          <input type="radio" name="exp-scope" value="all" ${selectedCount === 0 ? "checked" : ""} />
          <span>${t("expScopeAll", { count: totalConvs })}</span>
        </label>
        <label class="checkbox-inline" style="color:var(--text);font-size:13px">
          <input type="radio" name="exp-scope" value="none" />
          <span>${escapeHtml(t("expScopeNone"))}</span>
        </label>
      </div>
    </div>

    <div class="card">
      <div class="card-header">
        <h3 class="card-title">${escapeHtml(t("expStep2"))}</h3>
        <span class="muted">${escapeHtml(t("expExcludeHint"))}</span>
      </div>

      <div style="display:flex;flex-direction:column;gap:12px">
        <label class="card" style="margin:0;cursor:pointer;background:var(--bg)">
          <div style="display:flex;align-items:center;gap:10px">
            <input type="checkbox" id="mod-memory" checked />
            <div>
              <b>${escapeHtml(t("modMemoryTitle"))}</b> <span class="tag tag-new">${escapeHtml(t("tagRecommended"))}</span>
              <div class="muted">
                GEMINI.md: ${mem.memory.geminiMd.exists ? formatBytes(mem.memory.geminiMd.size) : escapeHtml(t("notFound"))} ·
                knowledge/: ${escapeHtml(t("filesUnit", { count: mem.memory.knowledge.files }))} (${formatBytes(mem.memory.knowledge.bytes)})
              </div>
            </div>
          </div>
        </label>

        <label class="card" style="margin:0;cursor:pointer;background:var(--bg)">
          <div style="display:flex;align-items:center;gap:10px">
            <input type="checkbox" id="mod-rules-skills" />
            <div>
              <b>${escapeHtml(t("modRulesTitle"))}</b> <span class="tag tag-info">${escapeHtml(t("tagOptional"))}</span>
              <div class="muted">
                rules/: ${escapeHtml(t("filesUnit", { count: mem.rulesSkills.rules.files }))} ·
                skills/: ${escapeHtml(t("filesUnit", { count: mem.rulesSkills.skills.files }))} (${formatBytes(mem.rulesSkills.totalBytes)})
              </div>
            </div>
          </div>
        </label>

        <details class="card" style="margin:0;background:var(--bg)">
          <summary style="font-weight:600">${escapeHtml(t("modAdvancedSummary"))}</summary>
          <div style="margin-top:10px">
            <label style="display:flex;align-items:center;gap:10px;cursor:pointer">
              <input type="checkbox" id="mod-mcp-settings" />
              <div>
                <b>${escapeHtml(t("modMcpTitle"))}</b>
                <div class="muted">
                  ${escapeHtml(
                    t("modMcpStats", {
                      servers: mem.mcpSettings.mcpConfig.serverCount,
                      keys: mem.mcpSettings.userSettings.keyCount,
                      lines: mem.mcpSettings.browserAllowlist.lineCount,
                    })
                  )}
                </div>
              </div>
            </label>
          </div>
        </details>
      </div>
    </div>

    <div style="display:flex;justify-content:flex-end;gap:10px">
      <button class="btn btn-primary" id="btn-do-export-zip">${escapeHtml(t("btnExportZip"))}</button>
    </div>
  `;

  document.getElementById("btn-go-pick").onclick = () => helpers.switchView("conversations");

  document.getElementById("btn-do-export-zip").onclick = async () => {
    const scope = document.querySelector('input[name="exp-scope"]:checked').value;
    if (scope === "selected" && selectedCount === 0) {
      helpers.showToast(t("warnNoSelectedExport"), "warning");
      return;
    }
    const btn = document.getElementById("btn-do-export-zip");
    btn.disabled = true;
    btn.textContent = t("btnExportingZip");
    try {
      const payload = {
        allConversations: scope === "all",
        conversationIds: scope === "selected" ? [...appState.selectedConversationIds] : [],
        modules: {
          memory: document.getElementById("mod-memory").checked,
          rulesSkills: document.getElementById("mod-rules-skills").checked,
          mcpSettings: document.getElementById("mod-mcp-settings").checked,
        },
      };
      const prep = await apiPost("/api/export/prepare", payload);
      const a = document.createElement("a");
      a.href = `/api/export/download/${encodeURIComponent(prep.downloadId)}`;
      a.download = prep.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      helpers.showToast(
        t("exportDoneToast", { filename: prep.filename, size: formatBytes(prep.sizeBytes) }),
        "success"
      );
    } catch (err) {
      helpers.showToast(t("exportFailedToast", { error: err.message }), "error");
    } finally {
      btn.disabled = false;
      btn.textContent = t("btnExportZip");
    }
  };
}

function renderImportTab(body, appState, helpers) {
  body.innerHTML = `
    <div class="grid-2">
      <div class="card">
        <h3 class="card-title" style="margin-bottom:10px">${escapeHtml(t("impMethod1"))}</h3>
        <div class="dropzone" id="zip-dropzone">
          <div>${t("impDropTitle")}</div>
          <div class="muted" style="margin-top:4px">${escapeHtml(t("impDropSub"))}</div>
          <input type="file" id="zip-file-input" accept=".zip" class="hidden" />
        </div>
      </div>

      <div class="card">
        <h3 class="card-title" style="margin-bottom:10px">${escapeHtml(t("impMethod2"))}</h3>
        <p class="muted" style="margin-top:0">${t("impMethod2Sub")}</p>
        <div style="display:flex;gap:8px">
          <input type="text" id="local-import-path" class="full-width" placeholder="${escapeHtml(t("impLocalPlaceholder"))}" />
          <button class="btn btn-primary" id="btn-load-local-dir">${escapeHtml(t("btnParse"))}</button>
        </div>
      </div>
    </div>

    <div id="import-preview-area"></div>
  `;

  const dropzone = document.getElementById("zip-dropzone");
  const fileInput = document.getElementById("zip-file-input");

  const uploadZipFile = async (file) => {
    if (!file) return;
    helpers.showToast(t("parsingZipToast", { name: file.name }), "info");
    try {
      const { data } = await apiRequest("/api/import/upload", {
        method: "POST",
        headers: { "Content-Type": "application/zip" },
        body: file,
      });
      currentInspection = data;
      renderInspectionResult(document.getElementById("import-preview-area"), helpers);
      helpers.showToast(t("parsedZipToast"), "success");
    } catch (err) {
      helpers.showToast(t("parseFailedToast", { error: err.message }), "error");
    }
  };

  dropzone.onclick = () => fileInput.click();
  fileInput.onchange = () => uploadZipFile(fileInput.files[0]);
  dropzone.ondragover = (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  };
  dropzone.ondragleave = () => dropzone.classList.remove("dragover");
  dropzone.ondrop = (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    uploadZipFile(e.dataTransfer.files[0]);
  };

  document.getElementById("btn-load-local-dir").onclick = async () => {
    const p = document.getElementById("local-import-path").value.trim();
    if (!p) return;
    try {
      const data = await apiPost("/api/import/local-dir", { path: p });
      currentInspection = data;
      renderInspectionResult(document.getElementById("import-preview-area"), helpers);
      helpers.showToast(t("parsedLocalToast"), "success");
    } catch (err) {
      helpers.showToast(t("parseFailedToast", { error: err.message }), "error");
    }
  };

  if (currentInspection) {
    renderInspectionResult(document.getElementById("import-preview-area"), helpers);
  }
}

function renderInspectionResult(target, helpers) {
  const insp = currentInspection;
  if (!insp) {
    target.innerHTML = "";
    return;
  }

  const { summary } = insp.diff;
  const rows = [
    ...insp.diff.onlySource.map((x) => ({
      ...x,
      defaultChecked: true,
      badge: `<span class="tag tag-new">${escapeHtml(t("tagNew"))}</span>`,
    })),
    ...insp.diff.sourceNewer.map((x) => ({
      ...x,
      defaultChecked: false,
      badge: `<span class="tag tag-update">${escapeHtml(t("tagSourceNewer"))}</span>`,
    })),
    ...insp.diff.localNewer.map((x) => ({
      ...x,
      defaultChecked: false,
      badge: `<span class="tag tag-same">${escapeHtml(t("tagLocalNewer"))}</span>`,
    })),
    ...insp.diff.identical.map((x) => ({
      ...x,
      defaultChecked: false,
      badge: `<span class="tag tag-same">${escapeHtml(t("tagIdentical"))}</span>`,
    })),
  ];

  const mappingHtml =
    insp.workspaceMappings && insp.workspaceMappings.length > 0
      ? `
      <div class="card">
        <h3 class="card-title" style="margin-bottom:8px">${escapeHtml(t("wsMappingTitle"))}</h3>
        <div style="display:flex;flex-direction:column;gap:8px">
          ${insp.workspaceMappings
            .map((m, idx) => {
              const optionsHtml =
                `<option value="">${escapeHtml(t("wsKeepOriginal", { path: m.displayPath || m.workspace_uris }))}</option>` +
                insp.dstWorkspaces
                  .map((dw) => {
                    const selected =
                      m.recommendedTarget &&
                      m.recommendedTarget.workspace_uris === dw.workspace_uris &&
                      m.recommendedTarget.project_id === dw.project_id
                        ? "selected"
                        : "";
                    return `<option value="${escapeHtml(dw.key)}" ${selected}>${escapeHtml(t("wsMapToLocal", { name: dw.projectName, path: dw.displayPath }))}</option>`;
                  })
                  .join("");
              const tag =
                m.matchType === "exact"
                  ? `<span class="tag tag-new">${escapeHtml(t("wsMatchExact"))}</span>`
                  : m.matchType === "recommended"
                    ? `<span class="tag tag-info">${escapeHtml(t("wsMatchRecommended"))}</span>`
                    : `<span class="tag tag-update">${escapeHtml(t("wsMatchUnmatched"))}</span>`;
              return `
                <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
                  <div style="min-width:240px;flex:1">
                    <b>${escapeHtml(m.folderName || m.displayPath)}</b> ${tag}
                    <div class="muted">${escapeHtml(m.displayPath)} (${escapeHtml(t("itemsCount", { count: m.count }))})</div>
                  </div>
                  <select class="ws-remap-sel" data-idx="${idx}" style="min-width:280px">${optionsHtml}</select>
                </div>
              `;
            })
            .join("")}
        </div>
      </div>`
      : "";

  const extras = insp.extrasDiff;
  const extrasHtml =
    extras && extras.hasExtras
      ? `
      <div class="card">
        <h3 class="card-title" style="margin-bottom:10px">${escapeHtml(t("extrasMergeTitle"))}</h3>
        ${
          extras.geminiMd
            ? `
            <div style="margin-bottom:12px">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap">
                <div><b>GEMINI.md</b> (${extras.geminiMd.status === "modified" ? escapeHtml(t("geminiModified")) : escapeHtml(extras.geminiMd.status)})</div>
                <select id="imp-gemini-strategy">
                  <option value="keep_local">${escapeHtml(t("stratKeepLocal"))}</option>
                  <option value="append">${escapeHtml(t("stratAppend"))}</option>
                  <option value="overwrite">${escapeHtml(t("stratOverwrite"))}</option>
                  <option value="skip">${escapeHtml(t("stratSkip"))}</option>
                </select>
              </div>
            </div>`
            : ""
        }
        <div style="display:flex;gap:16px;flex-wrap:wrap">
          ${extras.knowledge.length > 0 ? `<label class="checkbox-inline" style="color:var(--text)"><input type="checkbox" id="imp-inc-knowledge" checked /> ${escapeHtml(t("incKnowledge", { count: extras.knowledge.length }))}</label>` : ""}
          ${extras.rules.length > 0 ? `<label class="checkbox-inline" style="color:var(--text)"><input type="checkbox" id="imp-inc-rules" checked /> ${escapeHtml(t("incRules", { count: extras.rules.length }))}</label>` : ""}
          ${extras.skills.length > 0 ? `<label class="checkbox-inline" style="color:var(--text)"><input type="checkbox" id="imp-inc-skills" checked /> ${escapeHtml(t("incSkills", { count: extras.skills.length }))}</label>` : ""}
          ${extras.mcpConfig ? `<label class="checkbox-inline" style="color:var(--text)"><input type="checkbox" id="imp-inc-mcp" checked /> ${escapeHtml(t("incMcp", { count: extras.mcpConfig.items.length }))}</label>` : ""}
          ${extras.userSettings ? `<label class="checkbox-inline" style="color:var(--text)"><input type="checkbox" id="imp-inc-settings" /> ${escapeHtml(t("incSettings", { count: extras.userSettings.items.length }))}</label>` : ""}
          ${extras.browserAllowlist ? `<label class="checkbox-inline" style="color:var(--text)"><input type="checkbox" id="imp-inc-allowlist" checked /> ${escapeHtml(t("incAllowlist", { count: extras.browserAllowlist.newLines.length }))}</label>` : ""}
        </div>
      </div>`
      : "";

  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <h3 class="card-title">${escapeHtml(t("diffTitle"))}</h3>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          <span class="tag tag-new">${escapeHtml(t("summaryNew", { count: summary.onlySourceCount }))}</span>
          <span class="tag tag-update">${escapeHtml(t("summaryUpdated", { count: summary.sourceNewerCount }))}</span>
          <span class="tag tag-same">${escapeHtml(t("summarySame", { count: summary.localNewerCount + summary.identicalCount }))}</span>
        </div>
      </div>
      ${
        rows.length > 0
          ? `
        <div class="table-wrap" style="max-height:320px;overflow-y:auto">
          <table>
            <thead>
              <tr>
                <th style="width:40px">${escapeHtml(t("colPick"))}</th>
                <th>${escapeHtml(t("colTitle"))}</th>
                <th style="width:170px">${escapeHtml(t("colStatus"))}</th>
                <th style="width:115px">${escapeHtml(t("colStepsCompare"))}</th>
                <th style="width:140px">${escapeHtml(t("colSourceUpdated"))}</th>
              </tr>
            </thead>
            <tbody>
              ${rows
                .map((r) => {
                  const isUpdate = r.status !== "only_source";
                  return `
                    <tr>
                      <td><input type="checkbox" class="imp-conv-chk" data-id="${escapeHtml(r.source.conversation_id)}" data-kind="${isUpdate ? "update" : "new"}" ${r.defaultChecked ? "checked" : ""} /></td>
                      <td>${escapeHtml(r.source.title)}</td>
                      <td>${r.badge}</td>
                      <td>${r.source.step_count} / ${r.local ? r.local.step_count : "-"}</td>
                      <td class="muted">${formatTime(r.source.last_modified_time)}</td>
                    </tr>
                  `;
                })
                .join("")}
            </tbody>
          </table>
        </div>`
          : `<div class="muted">${escapeHtml(t("noConvsInBundle"))}</div>`
      }
    </div>

    ${mappingHtml}
    ${extrasHtml}

    <div id="dry-run-result-box"></div>

    <div style="display:flex;justify-content:flex-end;gap:10px;margin-top:12px">
      <button class="btn btn-outline" id="btn-imp-dryrun">${escapeHtml(t("btnDryRun"))}</button>
      <button class="btn btn-success" id="btn-imp-apply">${escapeHtml(t("btnApplyMerge"))}</button>
    </div>
  `;

  const collectPlan = () => {
    const selectedNewIds = [];
    const selectedUpdateIds = [];
    target.querySelectorAll(".imp-conv-chk:checked").forEach((chk) => {
      if (chk.dataset.kind === "update") selectedUpdateIds.push(chk.dataset.id);
      else selectedNewIds.push(chk.dataset.id);
    });

    const workspaceRemap = {};
    target.querySelectorAll(".ws-remap-sel").forEach((sel) => {
      const m = insp.workspaceMappings[Number(sel.dataset.idx)];
      if (sel.value && m) {
        const dst = insp.dstWorkspaces.find((w) => w.key === sel.value);
        if (dst) {
          workspaceRemap[m.sourceKey] = {
            workspace_uris: dst.workspace_uris,
            project_id: dst.project_id,
          };
        }
      }
    });

    const extrasPlan = {
      geminiMdStrategy: document.getElementById("imp-gemini-strategy")?.value || "keep_local",
      includeKnowledge: Boolean(document.getElementById("imp-inc-knowledge")?.checked),
      includeRules: Boolean(document.getElementById("imp-inc-rules")?.checked),
      includeSkills: Boolean(document.getElementById("imp-inc-skills")?.checked),
      includeMcp: Boolean(document.getElementById("imp-inc-mcp")?.checked),
      includeUserSettings: Boolean(document.getElementById("imp-inc-settings")?.checked),
      includeBrowserAllowlist: Boolean(document.getElementById("imp-inc-allowlist")?.checked),
    };

    return {
      sessionId: insp.sessionId,
      selectedNewIds,
      selectedUpdateIds,
      workspaceRemap,
      extrasPlan,
    };
  };

  document.getElementById("btn-imp-dryrun").onclick = async () => {
    try {
      const payload = { ...collectPlan(), dryRun: true };
      const { result } = await apiPost("/api/import/apply", payload);
      document.getElementById("dry-run-result-box").innerHTML = `
        <div class="card" style="border-color:var(--info)">
          <b>${escapeHtml(t("dryRunHeader"))}</b>
          <div class="muted" style="margin-top:6px">
            ${t("dryRunStats", {
              newCount: result.dbResult.newIds.length,
              updCount: result.dbResult.updateIds.length,
              bytes: formatBytes(
                result.newFileStats.conversations.bytes +
                  result.newFileStats.brain.bytes +
                  result.newFileStats.annotations.bytes
              ),
              gemini: escapeHtml(result.extrasReport.geminiMd),
            })}
          </div>
        </div>
      `;
    } catch (err) {
      helpers.showToast(t("dryRunFailed", { error: err.message }), "error");
    }
  };

  document.getElementById("btn-imp-apply").onclick = async () => {
    try {
      const payload = { ...collectPlan(), dryRun: false };
      const { result } = await apiPost("/api/import/apply", payload);
      currentInspection = null;
      await helpers.refreshStatus();
      helpers.showToast(
        t("mergeSuccessToast", {
          added: result.dbResult.sumInserted,
          updated: result.dbResult.sumUpdated,
          backupId: result.backupId,
        }),
        "success"
      );
      target.innerHTML = `
        <div class="card" style="border-color:var(--success)">
          <h3 class="card-title">${escapeHtml(t("mergeSuccessTitle"))}</h3>
          <p class="muted">
            ${t("mergeSuccessBody", {
              added: result.dbResult.sumInserted,
              updated: result.dbResult.sumUpdated,
              remapped: result.dbResult.remappedRows,
              backupId: escapeHtml(result.backupId),
            })}
          </p>
        </div>
      `;
    } catch (err) {
      if (err.code !== "ANTIGRAVITY_RUNNING") {
        helpers.showToast(t("mergeFailedToast", { error: err.message }), "error");
      }
    }
  };
}
