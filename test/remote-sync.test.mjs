import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSandboxEnv, seedConversation } from "./helpers/sandbox.mjs";
import { createAppServer } from "../src/server/index.mjs";
import {
  createRemoteController,
  formatRemoteFetchError,
  rankLanIpv4Interfaces,
} from "../src/server/routes-remote.mjs";
import {
  diagnoseCloudflaredExit,
  findCloudflaredBinary,
  formatCloudflaredExitError,
} from "../src/server/tunnel.mjs";
import { MESSAGES } from "../src/web/i18n.js";
import { bindSelectionControls } from "../src/web/views/remote-sync.js";
import { listConversations } from "../src/core/db.mjs";

async function jsonReq(baseUrl, endpoint, method = "GET", body = null) {
  const resp = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json();
  return { status: resp.status, data };
}

async function waitForJob(baseUrl, jobId, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { data } = await jsonReq(baseUrl, `/api/remote/jobs/${jobId}`);
    if (data.status === "completed" || data.status === "failed" || data.status === "cancelled") {
      return data;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error("等待同步任务超时");
}

test("局域网网卡排序：过滤优先物理 LAN 与 VPN，将 Docker/WSL/代理虚拟网卡排到末尾", () => {
  const ranked = rankLanIpv4Interfaces({
    "br-9f8e7d6c": [{ family: "IPv4", internal: false, address: "172.18.0.1" }],
    docker0: [{ family: "IPv4", internal: false, address: "172.17.0.1" }],
    "vEthernet (WSL)": [{ family: "IPv4", internal: false, address: "172.24.112.1" }],
    utun4: [{ family: "IPv4", internal: false, address: "198.18.0.1" }],
    en3: [{ family: "IPv4", internal: false, address: "169.254.12.34" }],
    tailscale0: [{ family: "IPv4", internal: false, address: "100.88.12.34" }],
    "Wi-Fi": [{ family: "IPv4", internal: false, address: "192.168.1.88" }],
    lo0: [{ family: "IPv4", internal: true, address: "127.0.0.1" }],
  });

  assert.equal(ranked[0].ip, "192.168.1.88");
  assert.equal(ranked[0].kind, "lan");
  assert.equal(ranked[0].recommended, true);
  assert.equal(ranked[1].ip, "100.88.12.34");
  assert.equal(ranked[1].kind, "vpn");

  const dockerEntry = ranked.find((x) => x.ip === "172.18.0.1");
  assert.equal(dockerEntry.kind, "virtual");
  assert.equal(dockerEntry.recommended, false);

  const proxyEntry = ranked.find((x) => x.ip === "198.18.0.1");
  assert.equal(proxyEntry.kind, "virtual");

  assert.equal(ranked[ranked.length - 1].ip, "169.254.12.34");
  assert.equal(ranked[ranked.length - 1].kind, "link-local");
});

test("远端网络错误诊断：展开 fetch failed 底层 cause 并提示 172.18.0.1 等虚拟网卡 IP", () => {
  const cause = Object.assign(new Error("connect ETIMEDOUT 172.18.0.1:37521"), {
    code: "ETIMEDOUT",
  });
  const fetchErr = new TypeError("fetch failed", { cause });

  const formatted = formatRemoteFetchError(fetchErr, "http://172.18.0.1:37521");
  assert.equal(formatted.statusCode, 502);
  assert.equal(formatted.code, "ETIMEDOUT");
  assert.match(formatted.message, /ETIMEDOUT/);
  assert.match(formatted.message, /172\.18\.0\.1/);
  assert.match(formatted.message, /Docker|WSL|虚拟网卡/);
});

test("cloudflared 二进制探测：支持官方 Release 命名（如 cloudflared-windows-amd64.exe）并排除归档文件", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy_cf_test_"));
  try {
    const winRelease = path.join(tmpDir, "cloudflared-windows-amd64.exe");
    fs.writeFileSync(winRelease, "stub");
    assert.equal(
      findCloudflaredBinary({ searchDirs: [tmpDir], platform: "win32", arch: "x64", skipPathLookup: true }),
      winRelease
    );

    const winExact = path.join(tmpDir, "cloudflared.exe");
    fs.writeFileSync(winExact, "stub");
    assert.equal(
      findCloudflaredBinary({ searchDirs: [tmpDir], platform: "win32", arch: "x64", skipPathLookup: true }),
      winExact
    );

    fs.writeFileSync(path.join(tmpDir, "cloudflared-darwin-arm64.tgz"), "archive");
    assert.equal(
      findCloudflaredBinary({ searchDirs: [tmpDir], platform: "darwin", arch: "arm64", skipPathLookup: true }),
      null
    );

    const macRelease = path.join(tmpDir, "cloudflared-darwin-arm64");
    fs.writeFileSync(macRelease, "stub");
    assert.equal(
      findCloudflaredBinary({ searchDirs: [tmpDir], platform: "darwin", arch: "arm64", skipPathLookup: true }),
      macRelease
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cloudflared 退出错误诊断：识别 HTTP 429 限流与网络错误，返回结构化错误码并覆盖中英多语言词条", () => {
  const rateLimitRaw =
    "2026-12-12T07:17:50Z INF Requesting new quick Tunnel on trycloudflare.com...\n" +
    "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed\n";
  const rateLimitDiag = diagnoseCloudflaredExit(1, rateLimitRaw);
  assert.equal(rateLimitDiag.code, "CLOUDFLARED_RATE_LIMITED");
  assert.equal(rateLimitDiag.meta.exitCode, 1);
  assert.match(rateLimitDiag.meta.detail, /Tunnelstore request failed/);

  const rateLimitMsg = formatCloudflaredExitError(1, rateLimitRaw);
  assert.match(rateLimitMsg, /429/);
  assert.match(rateLimitMsg, /限流/);
  assert.match(rateLimitMsg, /Tunnelstore request failed/);

  const netErrRaw =
    "failed to request quick Tunnel: Post https://api.trycloudflare.com/tunnel: dial tcp: lookup api.trycloudflare.com: no such host";
  const netErrDiag = diagnoseCloudflaredExit(1, netErrRaw);
  assert.equal(netErrDiag.code, "CLOUDFLARED_NETWORK_ERROR");
  assert.match(netErrDiag.meta.detail, /no such host/);
  assert.match(netErrDiag.message, /无法连接 Cloudflare/);

  const genericDiag = diagnoseCloudflaredExit(2, "unexpected failure");
  assert.equal(genericDiag.code, "CLOUDFLARED_EXITED");
  assert.equal(genericDiag.meta.exitCode, 2);
  assert.equal(genericDiag.meta.detail, "unexpected failure");

  const requiredKeys = [
    "tunnelInstallGuideWin",
    "tunnelInstallGuideMac",
    "tunnelInstallGuideLinux",
    "tunnelErrHostNotActive",
    "tunnelErrTimeout",
    "tunnelErrRateLimited",
    "tunnelErrNetwork",
    "tunnelErrExited",
    "tunnelErrDetailSuffix",
  ];
  for (const key of requiredKeys) {
    assert.ok(MESSAGES.en[key], `missing en i18n key: ${key}`);
    assert.ok(MESSAGES.zh[key], `missing zh i18n key: ${key}`);
  }
});

test("远程同步：双端口隔离、无效 Token 拦截、多批次拉取（含大单会话按文件分片）与推送合并", async () => {
  const hostEnv = createSandboxEnv("agy_rem_host_");
  const clientEnv = createSandboxEnv("agy_rem_client_");

  // Prepare 3 conversations on host; large1 has two files to trigger per-file chunking
  seedConversation(hostEnv.paths, {
    id: "h1",
    title: "主机普通会话 1",
    workspaceUris: '["file:///d%3A/HostWork/app"]',
    projectId: "host-app",
    convDbContent: "A".repeat(2000),
  });
  seedConversation(hostEnv.paths, {
    id: "h2",
    title: "主机普通会话 2",
    workspaceUris: '["file:///d%3A/HostWork/app"]',
    projectId: "host-app",
    convDbContent: "B".repeat(2000),
  });
  seedConversation(hostEnv.paths, {
    id: "large1",
    title: "主机超大单条会话",
    workspaceUris: '["file:///d%3A/HostWork/app"]',
    projectId: "host-app",
    convDbContent: "C".repeat(4000),
  });
  fs.writeFileSync(path.join(hostEnv.paths.brainDir, "large1", "big_asset.txt"), "D".repeat(4000), "utf8");

  // Prepare 1 local-only conversation on client (to be pushed to host later)
  seedConversation(clientEnv.paths, {
    id: "c_only",
    title: "客户端独有会话",
    workspaceUris: '["file:///e%3A/ClientWork/app"]',
    projectId: "client-app",
    convDbContent: "E".repeat(2000),
  });

  const hostApp = await createAppServer({
    port: 0,
    overrides: { geminiDir: hostEnv.paths.geminiDir },
    skipProcessCheck: true,
    remoteRouterFactory: (ctx) => createRemoteController(ctx),
  });
  const clientApp = await createAppServer({
    port: 0,
    overrides: { geminiDir: clientEnv.paths.geminiDir },
    skipProcessCheck: true,
    remoteRouterFactory: (ctx) => createRemoteController(ctx),
  });

  try {
    // 1) Host starts remote sync (isolated remote port)
    const startRes = await jsonReq(hostApp.url, "/api/remote/host/start", "POST", {
      ttlMinutes: 30,
      lanEnabled: false,
      remotePort: 0,
    });
    assert.equal(startRes.status, 200);
    assert.equal(startRes.data.active, true);
    assert.ok(startRes.data.token);
    assert.notEqual(startRes.data.remotePort, hostApp.port); // Dual-port isolation

    const remoteUrl = startRes.data.localUrl;
    const validToken = startRes.data.token;

    // 2) Invalid token is rejected (401)
    const badResp = await fetch(`${remoteUrl}/api/remote/peer/manifest`, {
      headers: { "X-Agy-Token": "wrong-token" },
    });
    assert.equal(badResp.status, 401);

    // 3) Isolated remote port never exposes local management APIs (404)
    const leakResp = await fetch(`${remoteUrl}/api/conversations`, {
      headers: { "X-Agy-Token": validToken },
    });
    assert.equal(leakResp.status, 404);

    // 4) Client connects to host and gets diff + automatic workspace recommendations
    const connRes = await jsonReq(clientApp.url, "/api/remote/client/connect", "POST", {
      url: remoteUrl,
      token: validToken,
    });
    assert.equal(connRes.status, 200);
    assert.equal(connRes.data.diff.summary.onlySourceCount, 3);
    assert.equal(connRes.data.diff.summary.onlyLocalCount, 1);

    const appMapping = connRes.data.pullWorkspaceMappings.find((m) => m.folderName === "app");
    assert.equal(appMapping.matchType, "recommended");
    assert.equal(appMapping.recommendedTarget.project_id, "client-app");

    // 5) Batched pull (use tiny thresholds to force multiple batches + per-file chunking for large1)
    const pullStart = await jsonReq(clientApp.url, "/api/remote/client/sync", "POST", {
      url: remoteUrl,
      token: validToken,
      direction: "pull",
      selectedNewIds: ["h1", "h2", "large1"],
      selectedUpdateIds: [],
      remoteConversations: connRes.data.remote.conversations,
      workspaceRemap: {
        [appMapping.sourceKey]: {
          workspace_uris: appMapping.recommendedTarget.workspace_uris,
          project_id: appMapping.recommendedTarget.project_id,
        },
      },
      maxBatchBytes: 2500, // Force multiple batches
      largeConvThreshold: 6000, // Force per-file chunking for large1
    });
    assert.equal(pullStart.status, 202);
    const pullJob = await waitForJob(clientApp.url, pullStart.data.jobId);
    assert.equal(pullJob.status, "completed", pullJob.error);
    assert.ok(pullJob.completedBatches >= 4, `期望多批次传输，实际 ${pullJob.completedBatches}`);

    // Verify client received all 3 conversations (total 4) and large1's large file was reassembled intact
    const clientList = listConversations(clientEnv.paths);
    assert.equal(clientList.total, 4);
    assert.equal(
      fs.readFileSync(path.join(clientEnv.paths.brainDir, "large1", "big_asset.txt"), "utf8"),
      "D".repeat(4000)
    );
    const pulledH1 = clientList.items.find((i) => i.conversation_id === "h1");
    assert.equal(pulledH1.project_id, "client-app");

    // 6) Client pushes c_only to host
    const pushStart = await jsonReq(clientApp.url, "/api/remote/client/sync", "POST", {
      url: remoteUrl,
      token: validToken,
      direction: "push",
      selectedNewIds: ["c_only"],
      selectedUpdateIds: [],
      maxBatchBytes: 2500,
    });
    assert.equal(pushStart.status, 202);
    const pushJob = await waitForJob(clientApp.url, pushStart.data.jobId);
    assert.equal(pushJob.status, "completed", pushJob.error);

    const hostList = listConversations(hostEnv.paths);
    assert.equal(hostList.total, 4);
    assert.ok(hostList.items.some((i) => i.conversation_id === "c_only"));

    // 7) Simulate remote Antigravity running; push should be blocked with 409 safety guard
    hostApp.ctx.skipProcessCheck = false;
    process.env.AGY_SYNC_MOCK_RUNNING = "1";
    try {
      const blockedStart = await jsonReq(clientApp.url, "/api/remote/client/sync", "POST", {
        url: remoteUrl,
        token: validToken,
        direction: "push",
        selectedNewIds: ["c_only"],
      });
      const blockedJob = await waitForJob(clientApp.url, blockedStart.data.jobId);
      assert.equal(blockedJob.status, "failed");
      assert.equal(blockedJob.errorCode, "ANTIGRAVITY_RUNNING");
    } finally {
      delete process.env.AGY_SYNC_MOCK_RUNNING;
    }
  } finally {
    await hostApp.close();
    await clientApp.close();
    hostEnv.cleanup();
    clientEnv.cleanup();
  }
});

test("远程同步列表选择控制：表头复选框与同步按钮联动（未选置灰、选中可用、半选及空列表）", () => {
  assert.ok(MESSAGES.en.chkAllTitle, "missing en i18n key: chkAllTitle");
  assert.ok(MESSAGES.zh.chkAllTitle, "missing zh i18n key: chkAllTitle");

  // 1) Initial all unchecked -> master unchecked, actionBtn disabled
  const checkboxes = [{ checked: false }, { checked: false }, { checked: false }];
  const masterCheckbox = { checked: true, indeterminate: true, disabled: false };
  const actionBtn = { disabled: false };

  bindSelectionControls({ checkboxes, masterCheckbox, actionBtn });

  assert.equal(masterCheckbox.checked, false);
  assert.equal(masterCheckbox.indeterminate, false);
  assert.equal(masterCheckbox.disabled, false);
  assert.equal(actionBtn.disabled, true);

  // 2) Check 1 item -> indeterminate, actionBtn enabled
  checkboxes[0].checked = true;
  checkboxes[0].onchange();
  assert.equal(masterCheckbox.checked, false);
  assert.equal(masterCheckbox.indeterminate, true);
  assert.equal(actionBtn.disabled, false);

  // 3) Master checkbox checked -> all checked, actionBtn enabled
  masterCheckbox.checked = true;
  masterCheckbox.onchange();
  assert.deepEqual(
    checkboxes.map((c) => c.checked),
    [true, true, true]
  );
  assert.equal(masterCheckbox.checked, true);
  assert.equal(masterCheckbox.indeterminate, false);
  assert.equal(actionBtn.disabled, false);

  // 4) Master checkbox unchecked -> all unchecked, actionBtn disabled
  masterCheckbox.checked = false;
  masterCheckbox.onchange();
  assert.deepEqual(
    checkboxes.map((c) => c.checked),
    [false, false, false]
  );
  assert.equal(masterCheckbox.checked, false);
  assert.equal(masterCheckbox.indeterminate, false);
  assert.equal(actionBtn.disabled, true);

  // 5) Checking all items individually -> master checked, actionBtn enabled
  for (const chk of checkboxes) {
    chk.checked = true;
    chk.onchange();
  }
  assert.equal(masterCheckbox.checked, true);
  assert.equal(masterCheckbox.indeterminate, false);
  assert.equal(actionBtn.disabled, false);

  // 6) Empty list disables master checkbox and actionBtn cleanly
  const emptyMaster = { checked: true, indeterminate: true, disabled: false };
  const emptyAction = { disabled: false };
  bindSelectionControls({ checkboxes: [], masterCheckbox: emptyMaster, actionBtn: emptyAction });

  assert.equal(emptyMaster.disabled, true);
  assert.equal(emptyMaster.checked, false);
  assert.equal(emptyMaster.indeterminate, false);
  assert.equal(emptyAction.disabled, true);
});
