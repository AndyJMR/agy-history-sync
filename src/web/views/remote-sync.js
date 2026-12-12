import { apiGet, apiPost, escapeHtml, formatBytes, formatTime } from "../api.js";
import { t } from "../i18n.js";

let remoteConn = null;
let pollTimer = null;

export async function renderRemoteSyncView(container, appState, helpers) {
  const activeTab = appState.remoteTab || "host";

  container.innerHTML = `
    <div class="tabs">
      <button class="tab-btn ${activeTab === "host" ? "active" : ""}" data-tab="host">${escapeHtml(t("tabHost"))}</button>
      <button class="tab-btn ${activeTab === "client" ? "active" : ""}" data-tab="client">${escapeHtml(t("tabClient"))}</button>
    </div>
    <div id="remote-content"></div>
  `;

  container.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.onclick = () => {
      appState.remoteTab = btn.dataset.tab;
      renderRemoteSyncView(container, appState, helpers);
    };
  });

  const body = document.getElementById("remote-content");
  if (activeTab === "host") {
    await renderHostTab(body, helpers);
  } else {
    renderClientTab(body, helpers);
  }
}

function renderLanKindBadge(kind) {
  if (kind === "lan") return `<span class="tag tag-new">${escapeHtml(t("lanKindLan"))}</span>`;
  if (kind === "vpn") return `<span class="tag tag-info">${escapeHtml(t("lanKindVpn"))}</span>`;
  if (kind === "virtual") return `<span class="tag tag-update">${escapeHtml(t("lanKindVirtual"))}</span>`;
  if (kind === "link-local") return `<span class="tag tag-same">${escapeHtml(t("lanKindLinkLocal"))}</span>`;
  return `<span class="tag tag-same">${escapeHtml(t("lanKindOther"))}</span>`;
}

function getLocalizedTunnelInstallGuide(tunnel) {
  const platform = tunnel?.platform;
  if (platform === "win32") return t("tunnelInstallGuideWin");
  if (platform === "darwin") return t("tunnelInstallGuideMac");
  if (platform) return t("tunnelInstallGuideLinux");
  return tunnel?.installGuide || t("tunnelInstallGuideLinux");
}

function formatTunnelError(err) {
  const code = err?.code;
  const meta = err?.meta || {};
  const detailSuffix = meta.detail ? t("tunnelErrDetailSuffix", { detail: meta.detail }) : "";

  if (code === "REMOTE_HOST_NOT_ACTIVE") {
    return t("tunnelErrHostNotActive");
  }
  if (code === "CLOUDFLARED_NOT_FOUND") {
    return getLocalizedTunnelInstallGuide({ platform: meta.platform });
  }
  if (code === "CLOUDFLARED_TIMEOUT") {
    return t("tunnelErrTimeout", { seconds: meta.seconds || 25 });
  }
  if (code === "CLOUDFLARED_RATE_LIMITED") {
    return `${t("tunnelErrRateLimited")}${detailSuffix}`;
  }
  if (code === "CLOUDFLARED_NETWORK_ERROR") {
    return `${t("tunnelErrNetwork")}${detailSuffix}`;
  }
  if (code === "CLOUDFLARED_EXITED") {
    return `${t("tunnelErrExited", { exitCode: meta.exitCode ?? "?" })}${detailSuffix}`;
  }
  return err?.message || String(err);
}

async function renderHostTab(body, helpers) {
  const status = await apiGet("/api/remote/host/status");
  const lanAddresses =
    Array.isArray(status.lanAddresses) && status.lanAddresses.length > 0
      ? status.lanAddresses
      : (status.lanUrls || []).map((url) => ({ url, interfaceName: "", kind: "other" }));
  const primaryIsVirtual =
    !status.tunnel?.publicUrl &&
    lanAddresses.length > 0 &&
    (lanAddresses[0].kind === "virtual" || lanAddresses[0].kind === "link-local");

  body.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">${escapeHtml(t("hostTitle"))}</h3>
          <div class="muted">${t("hostDesc")}</div>
        </div>
        <div style="display:flex;gap:8px;align-items:center">
          ${
            status.active
              ? `<button class="btn btn-outline btn-sm" id="btn-refresh-token">${escapeHtml(t("btnRefreshToken"))}</button>
                 <button class="btn btn-danger" id="btn-stop-host">${escapeHtml(t("btnStopHost"))}</button>`
              : `<select id="host-ttl">
                   <option value="30">${escapeHtml(t("ttl30"))}</option>
                   <option value="60" selected>${escapeHtml(t("ttl60"))}</option>
                   <option value="180">${escapeHtml(t("ttl180"))}</option>
                 </select>
                 <button class="btn btn-primary" id="btn-start-host">${escapeHtml(t("btnStartHost"))}</button>`
          }
        </div>
      </div>

      ${
        status.active
          ? `
        <div class="grid-2" style="margin-top:12px">
          <div class="card" style="margin:0;background:var(--bg)">
            <div class="muted">${escapeHtml(t("credLabel"))}</div>
            <div class="code-box" style="margin:8px 0;color:var(--success-text);background:var(--success-bg);border-color:var(--success-border)">${escapeHtml(status.connectionString || "")}</div>
            <button class="btn btn-primary btn-sm" id="btn-copy-cred">${escapeHtml(t("btnCopyCred"))}</button>
            <div class="muted" style="margin-top:8px">
              ${t("hostMeta", { time: formatTime(status.expiresAt), port: status.remotePort })}
            </div>
            ${
              primaryIsVirtual
                ? `<div class="muted" style="margin-top:8px;color:var(--warning-text)">${escapeHtml(t("lanVirtualOnlyWarn"))}</div>`
                : ""
            }
          </div>

          <div class="card" style="margin:0;background:var(--bg)">
            <div class="muted">${escapeHtml(t("lanLabel"))}</div>
            <div style="margin:8px 0;display:flex;flex-direction:column;gap:6px">
              ${
                lanAddresses.length > 0
                  ? lanAddresses
                      .map(
                        (addr) => `
                    <div class="code-box" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0">
                        <span>${escapeHtml(addr.url)}</span>
                        ${renderLanKindBadge(addr.kind)}
                        ${addr.interfaceName ? `<span class="muted">${escapeHtml(addr.interfaceName)}</span>` : ""}
                      </div>
                      <button class="btn btn-outline btn-sm btn-copy-lan-cred" data-url="${escapeHtml(addr.url)}">${escapeHtml(t("btnCopyAddrCred"))}</button>
                    </div>`
                      )
                      .join("")
                  : `<div class="code-box">${escapeHtml(status.localUrl || "")}</div>`
              }
            </div>
            <div class="muted">${t("lanHint", { port: status.remotePort })}</div>
          </div>
        </div>

        <div class="card" style="margin-top:14px;margin-bottom:0;background:var(--bg)">
          <div class="card-header" style="margin-bottom:6px">
            <div>
              <b>${escapeHtml(t("tunnelTitle"))}</b>
              <div class="muted">${escapeHtml(t("tunnelSub"))}</div>
            </div>
            <div>
              ${
                status.tunnel.running
                  ? `<button class="btn btn-danger btn-sm" id="btn-stop-tunnel">${escapeHtml(t("btnStopTunnel"))}</button>`
                  : `<button class="btn btn-primary btn-sm" id="btn-start-tunnel" ${status.tunnel.available ? "" : "disabled"}>${escapeHtml(t("btnStartTunnel"))}</button>`
              }
            </div>
          </div>
          ${
            status.tunnel.running && status.tunnel.publicUrl
              ? `<div class="code-box" style="color:var(--info-text);background:var(--info-bg);border-color:var(--info-border)">${escapeHtml(status.tunnel.publicUrl)}</div>`
              : !status.tunnel.available
                ? `<div class="muted" style="color:var(--warning-text)">${escapeHtml(getLocalizedTunnelInstallGuide(status.tunnel))}</div>`
                : `<div class="muted">${t("tunnelDetected", { path: escapeHtml(status.tunnel.binaryPath) })}</div>`
          }
        </div>
      `
          : `<div class="empty-state" style="padding:20px">${escapeHtml(t("hostOffEmpty"))}</div>`
      }
    </div>
  `;

  const startBtn = document.getElementById("btn-start-host");
  if (startBtn) {
    startBtn.onclick = async () => {
      const ttlMinutes = Number(document.getElementById("host-ttl").value || 60);
      await apiPost("/api/remote/host/start", { ttlMinutes, lanEnabled: true });
      await helpers.refreshStatus();
      await renderHostTab(body, helpers);
      helpers.showToast(t("hostStartedToast"), "success");
    };
  }

  const stopBtn = document.getElementById("btn-stop-host");
  if (stopBtn) {
    stopBtn.onclick = async () => {
      await apiPost("/api/remote/host/stop");
      await helpers.refreshStatus();
      await renderHostTab(body, helpers);
      helpers.showToast(t("hostStoppedToast"), "info");
    };
  }

  const refreshBtn = document.getElementById("btn-refresh-token");
  if (refreshBtn) {
    refreshBtn.onclick = async () => {
      await apiPost("/api/remote/host/refresh-token", { ttlMinutes: 60 });
      await renderHostTab(body, helpers);
      helpers.showToast(t("tokenRefreshedToast"), "success");
    };
  }

  const copyBtn = document.getElementById("btn-copy-cred");
  if (copyBtn) {
    copyBtn.onclick = async () => {
      await navigator.clipboard.writeText(status.connectionString || "");
      helpers.showToast(t("credCopiedToast"), "success");
    };
  }

  body.querySelectorAll(".btn-copy-lan-cred").forEach((btn) => {
    btn.onclick = async () => {
      const addrUrl = btn.dataset.url;
      if (!addrUrl || !status.token) return;
      await navigator.clipboard.writeText(`${addrUrl}|${status.token}`);
      helpers.showToast(t("credCopiedToast"), "success");
    };
  });

  const startTunnelBtn = document.getElementById("btn-start-tunnel");
  if (startTunnelBtn) {
    startTunnelBtn.onclick = async () => {
      startTunnelBtn.disabled = true;
      startTunnelBtn.textContent = t("btnStartingTunnel");
      try {
        await apiPost("/api/remote/host/tunnel/start");
        await renderHostTab(body, helpers);
        helpers.showToast(t("tunnelStartedToast"), "success");
      } catch (err) {
        helpers.showToast(t("tunnelFailedToast", { error: formatTunnelError(err) }), "error");
        await renderHostTab(body, helpers);
      }
    };
  }

  const stopTunnelBtn = document.getElementById("btn-stop-tunnel");
  if (stopTunnelBtn) {
    stopTunnelBtn.onclick = async () => {
      await apiPost("/api/remote/host/tunnel/stop");
      await renderHostTab(body, helpers);
      helpers.showToast(t("tunnelStoppedToast"), "info");
    };
  }
}

function renderClientTab(body, helpers) {
  body.innerHTML = `
    <div class="card">
      <h3 class="card-title" style="margin-bottom:10px">${escapeHtml(t("clientTitle"))}</h3>
      <div style="display:flex;flex-direction:column;gap:10px">
        <input type="text" id="rem-cred-paste" placeholder="${escapeHtml(t("clientPastePlaceholder"))}" />
        <div class="grid-2" style="gap:10px">
          <input type="text" id="rem-url" placeholder="${escapeHtml(t("clientUrlPlaceholder"))}" value="${escapeHtml(remoteConn?.url || "")}" />
          <input type="text" id="rem-token" placeholder="${escapeHtml(t("clientTokenPlaceholder"))}" value="${escapeHtml(remoteConn?.token || "")}" />
        </div>
        <div style="display:flex;justify-content:flex-end">
          <button class="btn btn-primary" id="btn-rem-connect">${escapeHtml(t("btnConnectDiff"))}</button>
        </div>
        <div id="rem-connect-error"></div>
      </div>
    </div>

    <div id="rem-job-area"></div>
    <div id="rem-diff-area"></div>
  `;

  const applySplitCredential = (rawVal) => {
    const val = String(rawVal || "").trim();
    const sep = val.indexOf("|");
    if (sep > 0) {
      document.getElementById("rem-url").value = val.slice(0, sep).trim();
      document.getElementById("rem-token").value = val.slice(sep + 1).trim();
      return true;
    }
    return false;
  };

  document.getElementById("rem-cred-paste").addEventListener("input", (e) => {
    applySplitCredential(e.target.value);
  });

  document.getElementById("rem-url").addEventListener("input", (e) => {
    applySplitCredential(e.target.value);
  });

  document.getElementById("btn-rem-connect").onclick = async () => {
    const rawUrlInput = document.getElementById("rem-url").value.trim();
    applySplitCredential(rawUrlInput);
    const url = document.getElementById("rem-url").value.trim();
    const token = document.getElementById("rem-token").value.trim();
    const errBox = document.getElementById("rem-connect-error");
    errBox.innerHTML = "";
    if (!url || !token) {
      helpers.showToast(t("warnMissingConn"), "warning");
      return;
    }
    const btn = document.getElementById("btn-rem-connect");
    btn.disabled = true;
    btn.textContent = t("btnConnecting");
    try {
      const data = await apiPost("/api/remote/client/connect", { url, token });
      remoteConn = { url: data.remote?.url || url, token, data };
      renderRemoteDiff(document.getElementById("rem-diff-area"), helpers);
      helpers.showToast(t("connectedToast", { host: data.remote.hostname }), "success");
    } catch (err) {
      errBox.innerHTML = `
        <div class="code-box" style="color:var(--danger-text);background:var(--danger-bg);border-color:var(--danger-border);font-family:inherit">
          <b>${escapeHtml(t("connectErrorTitle"))}：</b>${escapeHtml(err.message)}
        </div>
      `;
      helpers.showToast(t("connectFailedToast", { error: err.message }), "error");
    } finally {
      btn.disabled = false;
      btn.textContent = t("btnConnectDiff");
    }
  };

  if (remoteConn) {
    renderRemoteDiff(document.getElementById("rem-diff-area"), helpers);
  }
}

export function bindSelectionControls({ checkboxes, masterCheckbox, actionBtn }) {
  const list = Array.from(checkboxes || []);

  const syncState = () => {
    const total = list.length;
    let selected = 0;
    for (const chk of list) {
      if (chk.checked) selected += 1;
    }
    const allSelected = total > 0 && selected === total;
    const someSelected = selected > 0 && selected < total;

    if (masterCheckbox) {
      masterCheckbox.disabled = total === 0;
      masterCheckbox.checked = allSelected;
      masterCheckbox.indeterminate = someSelected;
    }
    if (actionBtn) {
      actionBtn.disabled = selected === 0;
    }
    return { selected, total, allSelected, someSelected };
  };

  if (masterCheckbox) {
    masterCheckbox.onchange = () => {
      const next = Boolean(masterCheckbox.checked);
      for (const chk of list) {
        chk.checked = next;
      }
      syncState();
    };
  }

  for (const chk of list) {
    chk.onchange = () => {
      syncState();
    };
  }

  syncState();
  return { syncState };
}

function renderRemoteDiff(target, helpers) {
  if (!remoteConn) return;
  const { data } = remoteConn;
  const { diff, remote } = data;
  const s = diff.summary;

  const pullCandidates = [
    ...diff.onlySource.map((x) => ({
      ...x,
      defaultChecked: false,
      badge: `<span class="tag tag-new">${escapeHtml(t("tagOnlyRemote"))}</span>`,
    })),
    ...diff.sourceNewer.map((x) => ({
      ...x,
      defaultChecked: false,
      badge: `<span class="tag tag-update">${escapeHtml(t("tagRemoteNewer"))}</span>`,
    })),
  ];
  const pushCandidates = [
    ...diff.onlyLocal.map((x) => ({
      ...x,
      defaultChecked: false,
      badge: `<span class="tag tag-info">${escapeHtml(t("tagOnlyLocal"))}</span>`,
    })),
    ...diff.localNewer.map((x) => ({
      ...x,
      defaultChecked: false,
      badge: `<span class="tag tag-update">${escapeHtml(t("tagLocalNewerShort"))}</span>`,
    })),
  ];

  target.innerHTML = `
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">${escapeHtml(t("connectedHostTitle", { host: remote.hostname, platform: remote.platform }))}</h3>
          <div class="muted">
            ${escapeHtml(t("remoteProcLabel"))}${
              remote.processStatus?.running
                ? `<span style="color:var(--warning-text);font-weight:500">${escapeHtml(t("remoteProcRunning"))}</span>`
                : `<span style="color:var(--success-text);font-weight:500">${escapeHtml(t("remoteProcSafe"))}</span>`
            }
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap">
          <span class="tag tag-new">${escapeHtml(t("badgeOnlyRemote", { count: s.onlySourceCount }))}</span>
          <span class="tag tag-update">${escapeHtml(t("badgeRemoteNewer", { count: s.sourceNewerCount }))}</span>
          <span class="tag tag-info">${escapeHtml(t("badgeOnlyLocal", { count: s.onlyLocalCount }))}</span>
          <span class="tag tag-same">${escapeHtml(t("badgeIdentical", { count: s.identicalCount }))}</span>
        </div>
      </div>

      <div class="grid-2">
        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <b>${escapeHtml(t("pullSectionTitle"))}</b>
            <button class="btn btn-primary btn-sm" id="btn-do-pull" disabled>${escapeHtml(t("btnPullSelected"))}</button>
          </div>
          <div class="table-wrap" style="max-height:280px;overflow-y:auto">
            <table>
              <thead>
                <tr>
                  <th style="width:36px">
                    <input
                      type="checkbox"
                      id="rem-pull-chk-all"
                      title="${escapeHtml(t("chkAllTitle"))}"
                      aria-label="${escapeHtml(t("chkAllTitle"))}"
                      ${pullCandidates.length === 0 ? "disabled" : ""}
                    />
                  </th>
                  <th>${escapeHtml(t("colConv"))}</th>
                  <th style="width:95px">${escapeHtml(t("colStatus"))}</th>
                  <th style="width:75px">${escapeHtml(t("colSize"))}</th>
                </tr>
              </thead>
              <tbody>
                ${
                  pullCandidates.length > 0
                    ? pullCandidates
                        .map(
                          (r) => `
                        <tr>
                          <td><input type="checkbox" class="rem-pull-chk" data-id="${escapeHtml(r.source.conversation_id)}" data-kind="${r.status === "only_source" ? "new" : "update"}" ${r.defaultChecked ? "checked" : ""} /></td>
                          <td>${escapeHtml(r.source.title)}</td>
                          <td>${r.badge}</td>
                          <td class="muted">${formatBytes(r.source.size_bytes)}</td>
                        </tr>`
                        )
                        .join("")
                    : `<tr><td colspan="4" class="empty-state">${escapeHtml(t("emptyPull"))}</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </div>

        <div>
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
            <b>${escapeHtml(t("pushSectionTitle"))}</b>
            <button class="btn btn-success btn-sm" id="btn-do-push" disabled>${escapeHtml(t("btnPushSelected"))}</button>
          </div>
          <div class="table-wrap" style="max-height:280px;overflow-y:auto">
            <table>
              <thead>
                <tr>
                  <th style="width:36px">
                    <input
                      type="checkbox"
                      id="rem-push-chk-all"
                      title="${escapeHtml(t("chkAllTitle"))}"
                      aria-label="${escapeHtml(t("chkAllTitle"))}"
                      ${pushCandidates.length === 0 ? "disabled" : ""}
                    />
                  </th>
                  <th>${escapeHtml(t("colConv"))}</th>
                  <th style="width:95px">${escapeHtml(t("colStatus"))}</th>
                  <th style="width:75px">${escapeHtml(t("colSize"))}</th>
                </tr>
              </thead>
              <tbody>
                ${
                  pushCandidates.length > 0
                    ? pushCandidates
                        .map(
                          (r) => `
                        <tr>
                          <td><input type="checkbox" class="rem-push-chk" data-id="${escapeHtml(r.local.conversation_id)}" data-kind="${r.status === "only_local" ? "new" : "update"}" ${r.defaultChecked ? "checked" : ""} /></td>
                          <td>${escapeHtml(r.local.title)}</td>
                          <td>${r.badge}</td>
                          <td class="muted">${formatBytes(r.local.size_bytes)}</td>
                        </tr>`
                        )
                        .join("")
                    : `<tr><td colspan="4" class="empty-state">${escapeHtml(t("emptyPush"))}</td></tr>`
                }
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <div style="margin-top:12px;display:flex;gap:16px;flex-wrap:wrap;align-items:center">
        <label class="checkbox-inline" style="color:var(--text)"><input type="checkbox" id="rem-mod-memory" checked /> ${escapeHtml(t("syncMemoryChk"))}</label>
        <label class="checkbox-inline" style="color:var(--text)"><input type="checkbox" id="rem-mod-rules" /> ${escapeHtml(t("syncRulesChk"))}</label>
      </div>
    </div>
  `;

  bindSelectionControls({
    checkboxes: target.querySelectorAll(".rem-pull-chk"),
    masterCheckbox: target.querySelector("#rem-pull-chk-all"),
    actionBtn: target.querySelector("#btn-do-pull"),
  });

  bindSelectionControls({
    checkboxes: target.querySelectorAll(".rem-push-chk"),
    masterCheckbox: target.querySelector("#rem-push-chk-all"),
    actionBtn: target.querySelector("#btn-do-push"),
  });

  const startSync = async (direction) => {
    const selClass = direction === "pull" ? ".rem-pull-chk:checked" : ".rem-push-chk:checked";
    const selectedNewIds = [];
    const selectedUpdateIds = [];
    target.querySelectorAll(selClass).forEach((chk) => {
      if (chk.dataset.kind === "update") selectedUpdateIds.push(chk.dataset.id);
      else selectedNewIds.push(chk.dataset.id);
    });

    const modules = {
      memory: document.getElementById("rem-mod-memory").checked,
      rulesSkills: document.getElementById("rem-mod-rules").checked,
      mcpSettings: false,
    };

    const mappings = direction === "pull" ? data.pullWorkspaceMappings : data.pushWorkspaceMappings;
    const workspaceRemap = {};
    for (const m of mappings || []) {
      if (m.recommendedTarget) {
        workspaceRemap[m.sourceKey] = {
          workspace_uris: m.recommendedTarget.workspace_uris,
          project_id: m.recommendedTarget.project_id,
        };
      }
    }

    const res = await apiPost("/api/remote/client/sync", {
      url: remoteConn.url,
      token: remoteConn.token,
      direction,
      selectedNewIds,
      selectedUpdateIds,
      remoteConversations: remote.conversations,
      workspaceRemap,
      modules,
      extrasPlan: {
        geminiMdStrategy: "keep_local",
        includeKnowledge: modules.memory,
        includeRules: modules.rulesSkills,
        includeSkills: modules.rulesSkills,
      },
    });
    pollSyncJob(res.jobId, helpers);
  };

  const pullBtn = document.getElementById("btn-do-pull");
  if (pullBtn) pullBtn.onclick = () => startSync("pull");
  const pushBtn = document.getElementById("btn-do-push");
  if (pushBtn) pushBtn.onclick = () => startSync("push");
}

function pollSyncJob(jobId, helpers) {
  if (pollTimer) clearInterval(pollTimer);
  const jobArea = document.getElementById("rem-job-area");

  const update = async () => {
    try {
      const job = await apiGet(`/api/remote/jobs/${encodeURIComponent(jobId)}`);
      const pct =
        job.totalBatches > 0
          ? Math.min(100, Math.round((job.completedBatches / job.totalBatches) * 100))
          : 0;
      jobArea.innerHTML = `
        <div class="card" style="border-color:${job.status === "failed" ? "var(--danger)" : job.status === "completed" ? "var(--success)" : "var(--primary)"}">
          <div class="card-header" style="margin-bottom:8px">
            <b>${escapeHtml(job.direction === "pull" ? t("jobPulling") : t("jobPushing"))}: ${escapeHtml(job.stage)}</b>
            ${
              job.status === "running"
                ? `<button class="btn btn-danger btn-sm" id="btn-cancel-job">${escapeHtml(t("btnCancel"))}</button>`
                : `<span class="tag ${job.status === "completed" ? "tag-new" : "tag-danger"}">${escapeHtml(job.status)}</span>`
            }
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${job.status === "completed" ? 100 : pct}%"></div></div>
          <div class="muted" style="margin-top:6px">
            ${escapeHtml(
              t("jobStats", {
                doneB: job.completedBatches,
                totalB: job.totalBatches,
                doneI: job.completedItems,
                totalI: job.totalItems,
                bytes: formatBytes(job.bytesTransferred),
              })
            )}
          </div>
          ${job.error ? `<div style="color:var(--danger-text);margin-top:6px">${escapeHtml(job.error)}</div>` : ""}
        </div>
      `;

      const cancelBtn = document.getElementById("btn-cancel-job");
      if (cancelBtn) {
        cancelBtn.onclick = () => apiPost(`/api/remote/jobs/${encodeURIComponent(jobId)}/cancel`);
      }

      if (job.status !== "running") {
        clearInterval(pollTimer);
        pollTimer = null;
        if (job.status === "completed") {
          helpers.showToast(t("syncDoneToast"), "success");
          await helpers.refreshStatus();
        } else if (job.errorCode === "ANTIGRAVITY_RUNNING") {
          helpers.showProcessBlockedModal(job.processes || []);
        } else if (job.error) {
          helpers.showToast(t("syncFailedToast", { error: job.error }), "error");
        }
      }
    } catch {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  update();
  pollTimer = setInterval(update, 400);
}
