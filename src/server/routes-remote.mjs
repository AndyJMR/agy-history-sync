import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { APP_VERSION } from "../core/version.mjs";
import { isValidConversationId, removePathSafe, safeResolveInside } from "../core/paths.mjs";
import { assertCanWrite, getProcessStatus } from "../core/process-guard.mjs";
import { createZipBuffer, extractZipToDir } from "../core/zip.mjs";
import {
  diffConversationLists,
  expandWithDescendants,
  exportSelectedSummariesDb,
  readSummariesBrief,
} from "../core/db.mjs";
import { listWorkspacesFromDb, recommendWorkspaceMappings } from "../core/workspace.mjs";
import { collectMemoryExportEntries, scanLocalMemoryModules } from "../core/memory-config.mjs";
import {
  applyImportFromDir,
  collectConversationFileEntries,
} from "../core/sync-engine.mjs";
import { listenWithFallback, readJsonBody, readRawBody, sendError, sendJson } from "./http-utils.mjs";
import { CloudflaredTunnelManager } from "./tunnel.mjs";

const DEFAULT_MAX_BATCH_BYTES = 25 * 1024 * 1024; // 25 MB per HTTP batch (safe under CF 100 MB limit)
const DEFAULT_LARGE_CONV_BYTES = 60 * 1024 * 1024; // 60 MB threshold to switch to per-file chunking

function getLanIpv4Addresses() {
  const ifaces = os.networkInterfaces();
  const result = [];
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const item of list) {
      if (item.family === "IPv4" && !item.internal) {
        result.push(item.address);
      }
    }
  }
  return result;
}

function timingSafeTokenMatch(expected, actual) {
  if (!expected || !actual) return false;
  const a = Buffer.from(String(expected), "utf8");
  const b = Buffer.from(String(actual), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Greedy bin-packing: split items into batches capped by max bytes per batch
 */
export function packIntoBatches(items, maxBatchBytes) {
  const batches = [];
  let current = [];
  let currentBytes = 0;

  for (const item of items) {
    const size = Math.max(1, item.size || 0);
    if (current.length > 0 && currentBytes + size > maxBatchBytes) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += size;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function normalizeRemoteBaseUrl(rawUrl) {
  let u = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(u)) {
    u = `http://${u}`;
  }
  return u;
}

export function createRemoteController(ctx) {
  const tunnel = new CloudflaredTunnelManager();
  let remoteServer = null;
  let remotePort = null;
  let lanEnabled = true;
  let token = null;
  let expiresAt = 0;

  // Staging sessions for incoming remote pushes
  const pushSessions = new Map();
  // Async client sync jobs
  const syncJobs = new Map();

  function verifyPeerAuth(req, res) {
    if (!token || Date.now() > expiresAt) {
      sendJson(res, 401, { error: "配对令牌已过期或主机模式未开启", code: "TOKEN_EXPIRED" });
      return false;
    }
    const provided = req.headers["x-agy-token"];
    if (!timingSafeTokenMatch(token, provided)) {
      sendJson(res, 401, { error: "配对令牌无效", code: "TOKEN_INVALID" });
      return false;
    }
    return true;
  }

  function buildHostStatus() {
    const active = Boolean(remoteServer && token && Date.now() <= expiresAt);
    const tStatus = tunnel.getStatus();
    const lanIps = lanEnabled && remotePort ? getLanIpv4Addresses() : [];
    const lanUrls = remotePort ? lanIps.map((ip) => `http://${ip}:${remotePort}`) : [];
    const primaryUrl = tStatus.publicUrl || lanUrls[0] || (remotePort ? `http://127.0.0.1:${remotePort}` : "");

    return {
      active,
      lanEnabled,
      remotePort,
      token: active ? token : null,
      expiresAt: active ? new Date(expiresAt).toISOString() : null,
      remainingSeconds: active ? Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)) : 0,
      lanUrls,
      localUrl: remotePort ? `http://127.0.0.1:${remotePort}` : null,
      tunnel: tStatus,
      connectionString: active && primaryUrl ? `${primaryUrl}|${token}` : null,
    };
  }

  async function handlePeerRequest(req, res) {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const method = req.method;
    const pathname = url.pathname;

    if (!pathname.startsWith("/api/remote/peer/")) {
      return sendJson(res, 404, { error: "Not Found" });
    }
    if (!verifyPeerAuth(req, res)) {
      return;
    }

    try {
      // 1) Manifest endpoint
      if (method === "GET" && pathname === "/api/remote/peer/manifest") {
        const conversations = fs.existsSync(ctx.paths.summariesDb)
          ? readSummariesBrief(ctx.paths.summariesDb, ctx.paths)
          : [];
        const workspaces = fs.existsSync(ctx.paths.summariesDb)
          ? listWorkspacesFromDb(ctx.paths.summariesDb, ctx.paths.projectsDir)
          : [];
        const memorySummary = scanLocalMemoryModules(ctx.paths);
        return sendJson(res, 200, {
          version: APP_VERSION,
          hostname: os.hostname(),
          platform: process.platform,
          processStatus: getProcessStatus(),
          conversations,
          workspaces,
          memorySummary,
        });
      }

      // 2) Query file list of a single large conversation (for per-file chunked pull)
      if (method === "POST" && pathname === "/api/remote/peer/conversation-files") {
        const body = await readJsonBody(req);
        const id = body.conversationId;
        if (!isValidConversationId(id)) {
          return sendJson(res, 400, { error: "无效的会话 ID" });
        }
        const entries = collectConversationFileEntries(ctx.paths, [id]).map((e) => ({
          name: e.name,
          size: e.size,
        }));
        return sendJson(res, 200, { conversationId: id, files: entries });
      }

      // 3) Pull chunked files as ZIP by file list (for oversized single conversations)
      if (method === "POST" && pathname === "/api/remote/peer/pull-files") {
        const body = await readJsonBody(req);
        const fileNames = Array.isArray(body.fileNames) ? body.fileNames : [];
        const zipEntries = [];
        for (const rel of fileNames) {
          const clean = String(rel).replace(/\\/g, "/");
          let srcPath = null;
          if (clean.startsWith("conversations/")) {
            srcPath = safeResolveInside(ctx.paths.conversationsDir, clean.slice("conversations/".length));
          } else if (clean.startsWith("brain/")) {
            srcPath = safeResolveInside(ctx.paths.brainDir, clean.slice("brain/".length));
          } else if (clean.startsWith("annotations/")) {
            srcPath = safeResolveInside(ctx.paths.annotationsDir, clean.slice("annotations/".length));
          }
          if (srcPath && fs.existsSync(srcPath) && fs.statSync(srcPath).isFile()) {
            zipEntries.push({ name: clean, filePath: srcPath });
          }
        }
        const zipBuf = createZipBuffer(zipEntries);
        res.writeHead(200, {
          "Content-Type": "application/zip",
          "Content-Length": zipBuf.length,
        });
        res.end(zipBuf);
        return;
      }

      // 4) Pull a batch of conversations (or index sub-DB / extended memory modules)
      if (method === "POST" && pathname === "/api/remote/peer/pull-batch") {
        const body = await readJsonBody(req);
        const conversationIds = Array.isArray(body.conversationIds) ? body.conversationIds : [];
        const includeSummariesDbForIds = Array.isArray(body.includeSummariesDbForIds)
          ? body.includeSummariesDbForIds
          : null;
        const modules = body.modules || null;

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy_peer_pull_"));
        try {
          const zipEntries = [];
          if (includeSummariesDbForIds && includeSummariesDbForIds.length > 0 && fs.existsSync(ctx.paths.summariesDb)) {
            const tmpDb = path.join(tmpDir, "conversation_summaries.db");
            exportSelectedSummariesDb(ctx.paths.summariesDb, tmpDb, includeSummariesDbForIds);
            zipEntries.push({ name: "conversation_summaries.db", filePath: tmpDb });
          }
          if (conversationIds.length > 0) {
            const fileEntries = collectConversationFileEntries(ctx.paths, conversationIds);
            for (const f of fileEntries) {
              zipEntries.push({ name: f.name, filePath: f.filePath });
            }
          }
          if (modules) {
            const extraEntries = collectMemoryExportEntries(ctx.paths, modules);
            for (const e of extraEntries) {
              zipEntries.push({ name: e.zipPath, filePath: e.filePath, data: e.data });
            }
          }
          const zipBuf = createZipBuffer(zipEntries);
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Length": zipBuf.length,
          });
          res.end(zipBuf);
          return;
        } finally {
          removePathSafe(tmpDir);
        }
      }

      // 5) Receive push: start session (enforces that remote Antigravity process is closed)
      if (method === "POST" && pathname === "/api/remote/peer/push-session/start") {
        assertCanWrite({ skipProcessCheck: ctx.skipProcessCheck });
        const pushSessionId = `push_${crypto.randomBytes(8).toString("hex")}`;
        const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy_peer_push_"));
        pushSessions.set(pushSessionId, {
          pushSessionId,
          stagingDir,
          createdAt: Date.now(),
          batchesReceived: 0,
        });
        return sendJson(res, 200, { ok: true, pushSessionId });
      }

      // 6) Receive push: upload a single ZIP batch and safely extract into staging dir
      const pushBatchMatch = pathname.match(/^\/api\/remote\/peer\/push-session\/([^/]+)\/batch$/);
      if (method === "POST" && pushBatchMatch) {
        const sid = decodeURIComponent(pushBatchMatch[1]);
        const session = pushSessions.get(sid);
        if (!session) {
          return sendJson(res, 404, { error: "推送会话不存在或已结束" });
        }
        const zipBuf = await readRawBody(req, 100 * 1024 * 1024);
        const extracted = extractZipToDir(zipBuf, session.stagingDir);
        session.batchesReceived += 1;
        return sendJson(res, 200, { ok: true, extracted, batchesReceived: session.batchesReceived });
      }

      // 7) Receive push: commit merge (single transaction)
      const pushCommitMatch = pathname.match(/^\/api\/remote\/peer\/push-session\/([^/]+)\/commit$/);
      if (method === "POST" && pushCommitMatch) {
        const sid = decodeURIComponent(pushCommitMatch[1]);
        const session = pushSessions.get(sid);
        if (!session) {
          return sendJson(res, 404, { error: "推送会话不存在或已结束" });
        }
        const body = await readJsonBody(req);
        try {
          const result = applyImportFromDir(
            session.stagingDir,
            ctx.paths,
            {
              selectedNewIds: body.selectedNewIds,
              selectedUpdateIds: body.selectedUpdateIds || [],
              workspaceRemap: body.workspaceRemap || {},
              extrasPlan: body.extrasPlan || {},
            },
            { dryRun: false, skipProcessCheck: ctx.skipProcessCheck }
          );
          return sendJson(res, 200, { ok: true, result });
        } finally {
          removePathSafe(session.stagingDir);
          pushSessions.delete(sid);
        }
      }

      // 8) Cancel push: clean up staging dir
      const pushCancelMatch = pathname.match(/^\/api\/remote\/peer\/push-session\/([^/]+)\/cancel$/);
      if (method === "POST" && pushCancelMatch) {
        const sid = decodeURIComponent(pushCancelMatch[1]);
        const session = pushSessions.get(sid);
        if (session) {
          removePathSafe(session.stagingDir);
          pushSessions.delete(sid);
        }
        return sendJson(res, 200, { ok: true });
      }

      return sendJson(res, 404, { error: "未知远端接口" });
    } catch (err) {
      return sendError(res, err);
    }
  }

  async function startHost(opts = {}) {
    const ttlMinutes = Math.min(720, Math.max(5, Number(opts.ttlMinutes || 60)));
    lanEnabled = opts.lanEnabled !== false;
    const requestedPort = Number(opts.remotePort ?? 37521);

    token = crypto.randomBytes(32).toString("base64url");
    expiresAt = Date.now() + ttlMinutes * 60 * 1000;

    if (!remoteServer) {
      remoteServer = http.createServer(handlePeerRequest);
      const bindHost = lanEnabled ? "0.0.0.0" : "127.0.0.1";
      remotePort = await listenWithFallback(remoteServer, bindHost, requestedPort);
    }
    return buildHostStatus();
  }

  async function stopHost() {
    await tunnel.stop();
    for (const s of pushSessions.values()) {
      removePathSafe(s.stagingDir);
    }
    pushSessions.clear();
    token = null;
    expiresAt = 0;
    if (remoteServer) {
      const srv = remoteServer;
      remoteServer = null;
      remotePort = null;
      await new Promise((resolve) => srv.close(() => resolve()));
    }
    return buildHostStatus();
  }

  async function remoteFetch(baseUrl, remoteToken, endpoint, options = {}) {
    const headers = {
      "X-Agy-Token": remoteToken,
      ...(options.headers || {}),
    };
    const resp = await fetch(`${baseUrl}${endpoint}`, {
      ...options,
      headers,
    });
    if (!resp.ok) {
      let errMsg = `远端请求失败 (${resp.status})`;
      let errCode = "REMOTE_ERROR";
      let processes = undefined;
      try {
        const j = await resp.json();
        if (j.error) errMsg = j.error;
        if (j.code) errCode = j.code;
        if (j.processes) processes = j.processes;
      } catch {
        // ignore
      }
      const err = new Error(errMsg);
      err.statusCode = resp.status;
      err.code = errCode;
      if (processes) err.processes = processes;
      throw err;
    }
    return resp;
  }

  async function runPullJob(job, params) {
    const {
      baseUrl,
      remoteToken,
      selectedNewIds = [],
      selectedUpdateIds = [],
      workspaceRemap = {},
      modules = null,
      extrasPlan = {},
      maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
      largeConvThreshold = DEFAULT_LARGE_CONV_BYTES,
      remoteConversations = [],
    } = params;

    assertCanWrite({ skipProcessCheck: ctx.skipProcessCheck });

    const allTargetIds = [...new Set([...selectedNewIds, ...selectedUpdateIds])];
    const sizeMap = new Map(remoteConversations.map((c) => [c.conversation_id, c.size_bytes || 0]));

    const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy_client_pull_"));
    try {
      // Separate normal conversations from oversized ones (> 60 MB automatically switches to per-file chunking)
      const normalItems = [];
      const largeIds = [];
      for (const id of allTargetIds) {
        const sz = sizeMap.get(id) || 0;
        if (sz > largeConvThreshold) {
          largeIds.push(id);
        } else {
          normalItems.push({ id, size: sz });
        }
      }

      const normalBatches = packIntoBatches(normalItems, maxBatchBytes);
      // Planned total steps: 1 (index DB & extras) + normalBatches.length + largeIds (dynamically appended)
      job.totalBatches =
        (allTargetIds.length > 0 || modules ? 1 : 0) + normalBatches.length + largeIds.length;
      job.totalItems = allTargetIds.length;

      // Batch 0: pull clean conversation_summaries.db subset + extended memory/config
      if (allTargetIds.length > 0 || modules) {
        if (job.cancelled) throw new Error("同步任务已取消");
        job.stage = "拉取索引库与记忆配置...";
        const resp = await remoteFetch(baseUrl, remoteToken, "/api/remote/peer/pull-batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            includeSummariesDbForIds: allTargetIds,
            conversationIds: [],
            modules,
          }),
        });
        const buf = Buffer.from(await resp.arrayBuffer());
        extractZipToDir(buf, stagingDir);
        job.bytesTransferred += buf.length;
        job.completedBatches += 1;
      }

      // Pull normal conversations in batches
      for (const batch of normalBatches) {
        if (job.cancelled) throw new Error("同步任务已取消");
        const batchIds = batch.map((b) => b.id);
        job.stage = `拉取会话批次 (${job.completedBatches + 1}/${job.totalBatches})...`;
        const resp = await remoteFetch(baseUrl, remoteToken, "/api/remote/peer/pull-batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationIds: batchIds }),
        });
        const buf = Buffer.from(await resp.arrayBuffer());
        extractZipToDir(buf, stagingDir);
        job.bytesTransferred += buf.length;
        job.completedItems += batchIds.length;
        job.completedBatches += 1;
      }

      // Oversized single conversations: pull and assemble chunked by file
      for (const largeId of largeIds) {
        if (job.cancelled) throw new Error("同步任务已取消");
        job.stage = `分析大历史会话 ${largeId} 的文件分片...`;
        const filesResp = await remoteFetch(baseUrl, remoteToken, "/api/remote/peer/conversation-files", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: largeId }),
        });
        const { files } = await filesResp.json();
        const fileBatches = packIntoBatches(files, maxBatchBytes);
        job.totalBatches += Math.max(0, fileBatches.length - 1);

        for (let fi = 0; fi < fileBatches.length; fi++) {
          if (job.cancelled) throw new Error("同步任务已取消");
          job.stage = `按文件分片拉取大历史会话 (${fi + 1}/${fileBatches.length})...`;
          const resp = await remoteFetch(baseUrl, remoteToken, "/api/remote/peer/pull-files", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ fileNames: fileBatches[fi].map((f) => f.name) }),
          });
          const buf = Buffer.from(await resp.arrayBuffer());
          extractZipToDir(buf, stagingDir);
          job.bytesTransferred += buf.length;
          job.completedBatches += 1;
        }
        job.completedItems += 1;
      }

      if (job.cancelled) throw new Error("同步任务已取消");
      job.stage = "正在本机单事务安全合并...";
      const mergeResult = applyImportFromDir(
        stagingDir,
        ctx.paths,
        {
          selectedNewIds,
          selectedUpdateIds,
          workspaceRemap,
          extrasPlan,
        },
        { dryRun: false, skipProcessCheck: ctx.skipProcessCheck }
      );
      job.status = "completed";
      job.stage = "拉取合并完成";
      job.result = mergeResult;
    } finally {
      removePathSafe(stagingDir);
    }
  }

  async function runPushJob(job, params) {
    const {
      baseUrl,
      remoteToken,
      selectedNewIds = [],
      selectedUpdateIds = [],
      workspaceRemap = {},
      modules = null,
      extrasPlan = {},
      maxBatchBytes = DEFAULT_MAX_BATCH_BYTES,
      largeConvThreshold = DEFAULT_LARGE_CONV_BYTES,
    } = params;

    // 1) Start push session on remote (remote automatically verifies Antigravity is closed)
    job.stage = "连接远端并检查进程安全状态...";
    const startResp = await remoteFetch(baseUrl, remoteToken, "/api/remote/peer/push-session/start", {
      method: "POST",
    });
    const { pushSessionId } = await startResp.json();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy_client_push_"));
    try {
      const rawTargetIds = [...new Set([...selectedNewIds, ...selectedUpdateIds])];
      const expandedIds = fs.existsSync(ctx.paths.summariesDb)
        ? expandWithDescendants(ctx.paths.summariesDb, rawTargetIds)
        : [];
      const localBrief = fs.existsSync(ctx.paths.summariesDb)
        ? readSummariesBrief(ctx.paths.summariesDb, ctx.paths)
        : [];
      const sizeMap = new Map(localBrief.map((c) => [c.conversation_id, c.size_bytes || 0]));

      const normalItems = [];
      const largeIds = [];
      for (const id of expandedIds) {
        const sz = sizeMap.get(id) || 0;
        if (sz > largeConvThreshold) largeIds.push(id);
        else normalItems.push({ id, size: sz });
      }

      const normalBatches = packIntoBatches(normalItems, maxBatchBytes);
      job.totalBatches =
        (expandedIds.length > 0 || modules ? 1 : 0) + normalBatches.length + largeIds.length;
      job.totalItems = expandedIds.length;

      // Batch 0: push index sub-DB + extended memory modules
      if (expandedIds.length > 0 || modules) {
        if (job.cancelled) throw new Error("同步任务已取消");
        job.stage = "推送索引库与记忆配置...";
        const entries = [];
        if (expandedIds.length > 0 && fs.existsSync(ctx.paths.summariesDb)) {
          const tmpDb = path.join(tmpDir, "conversation_summaries.db");
          exportSelectedSummariesDb(ctx.paths.summariesDb, tmpDb, expandedIds);
          entries.push({ name: "conversation_summaries.db", filePath: tmpDb });
        }
        if (modules) {
          for (const e of collectMemoryExportEntries(ctx.paths, modules)) {
            entries.push({ name: e.zipPath, filePath: e.filePath, data: e.data });
          }
        }
        const zipBuf = createZipBuffer(entries);
        await remoteFetch(
          baseUrl,
          remoteToken,
          `/api/remote/peer/push-session/${encodeURIComponent(pushSessionId)}/batch`,
          {
            method: "POST",
            headers: { "Content-Type": "application/zip" },
            body: zipBuf,
          }
        );
        job.bytesTransferred += zipBuf.length;
        job.completedBatches += 1;
      }

      // Push normal conversations in batches
      for (const batch of normalBatches) {
        if (job.cancelled) throw new Error("同步任务已取消");
        const batchIds = batch.map((b) => b.id);
        job.stage = `推送会话批次 (${job.completedBatches + 1}/${job.totalBatches})...`;
        const fileEntries = collectConversationFileEntries(ctx.paths, batchIds);
        const zipBuf = createZipBuffer(fileEntries.map((f) => ({ name: f.name, filePath: f.filePath })));
        await remoteFetch(
          baseUrl,
          remoteToken,
          `/api/remote/peer/push-session/${encodeURIComponent(pushSessionId)}/batch`,
          {
            method: "POST",
            headers: { "Content-Type": "application/zip" },
            body: zipBuf,
          }
        );
        job.bytesTransferred += zipBuf.length;
        job.completedItems += batchIds.length;
        job.completedBatches += 1;
      }

      // Oversized single conversations: push chunked by file
      for (const largeId of largeIds) {
        if (job.cancelled) throw new Error("同步任务已取消");
        const allFiles = collectConversationFileEntries(ctx.paths, [largeId]);
        const fileBatches = packIntoBatches(allFiles, maxBatchBytes);
        job.totalBatches += Math.max(0, fileBatches.length - 1);

        for (let fi = 0; fi < fileBatches.length; fi++) {
          if (job.cancelled) throw new Error("同步任务已取消");
          job.stage = `按文件分片推送大历史会话 (${fi + 1}/${fileBatches.length})...`;
          const zipBuf = createZipBuffer(
            fileBatches[fi].map((f) => ({ name: f.name, filePath: f.filePath }))
          );
          await remoteFetch(
            baseUrl,
            remoteToken,
            `/api/remote/peer/push-session/${encodeURIComponent(pushSessionId)}/batch`,
            {
              method: "POST",
              headers: { "Content-Type": "application/zip" },
              body: zipBuf,
            }
          );
          job.bytesTransferred += zipBuf.length;
          job.completedBatches += 1;
        }
        job.completedItems += 1;
      }

      if (job.cancelled) throw new Error("同步任务已取消");
      job.stage = "远端单事务安全合并中...";
      const commitResp = await remoteFetch(
        baseUrl,
        remoteToken,
        `/api/remote/peer/push-session/${encodeURIComponent(pushSessionId)}/commit`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            selectedNewIds,
            selectedUpdateIds,
            workspaceRemap,
            extrasPlan,
          }),
        }
      );
      const { result } = await commitResp.json();
      job.status = "completed";
      job.stage = "推送合并完成";
      job.result = result;
    } catch (err) {
      // Notify remote to clean up staging dir
      try {
        await remoteFetch(
          baseUrl,
          remoteToken,
          `/api/remote/peer/push-session/${encodeURIComponent(pushSessionId)}/cancel`,
          { method: "POST" }
        );
      } catch {
        // ignore cleanup error
      }
      throw err;
    } finally {
      removePathSafe(tmpDir);
    }
  }

  return {
    async handleLocalControl(req, res, url) {
      const method = req.method;
      const pathname = url.pathname;

      try {
        // Host mode controls
        if (method === "GET" && pathname === "/api/remote/host/status") {
          sendJson(res, 200, buildHostStatus());
          return true;
        }
        if (method === "POST" && pathname === "/api/remote/host/start") {
          const body = await readJsonBody(req);
          const status = await startHost(body);
          sendJson(res, 200, status);
          return true;
        }
        if (method === "POST" && pathname === "/api/remote/host/stop") {
          const status = await stopHost();
          sendJson(res, 200, status);
          return true;
        }
        if (method === "POST" && pathname === "/api/remote/host/refresh-token") {
          const body = await readJsonBody(req);
          if (!remoteServer) {
            sendJson(res, 400, { error: "主机模式尚未开启" });
            return true;
          }
          const ttlMinutes = Math.min(720, Math.max(5, Number(body.ttlMinutes || 60)));
          token = crypto.randomBytes(32).toString("base64url");
          expiresAt = Date.now() + ttlMinutes * 60 * 1000;
          sendJson(res, 200, buildHostStatus());
          return true;
        }
        if (method === "POST" && pathname === "/api/remote/host/tunnel/start") {
          if (!remoteServer || !remotePort) {
            sendJson(res, 400, { error: "请先开启远程同步主机模式，再拉起公网隧道" });
            return true;
          }
          await tunnel.start(remotePort);
          sendJson(res, 200, buildHostStatus());
          return true;
        }
        if (method === "POST" && pathname === "/api/remote/host/tunnel/stop") {
          await tunnel.stop();
          sendJson(res, 200, buildHostStatus());
          return true;
        }

        // Client mode: connect and compare diffs
        if (method === "POST" && pathname === "/api/remote/client/connect") {
          const body = await readJsonBody(req);
          const baseUrl = normalizeRemoteBaseUrl(body.url);
          const remoteToken = String(body.token || "").trim();
          if (!baseUrl || !remoteToken) {
            sendJson(res, 400, { error: "请提供远端地址和配对令牌" });
            return true;
          }

          const resp = await remoteFetch(baseUrl, remoteToken, "/api/remote/peer/manifest", {
            method: "GET",
          });
          const manifest = await resp.json();

          const localConversations = fs.existsSync(ctx.paths.summariesDb)
            ? readSummariesBrief(ctx.paths.summariesDb, ctx.paths)
            : [];
          const localWorkspaces = fs.existsSync(ctx.paths.summariesDb)
            ? listWorkspacesFromDb(ctx.paths.summariesDb, ctx.paths.projectsDir)
            : [];

          const diff = diffConversationLists(localConversations, manifest.conversations || []);
          const pullWorkspaceMappings = recommendWorkspaceMappings(
            manifest.workspaces || [],
            localWorkspaces
          );
          const pushWorkspaceMappings = recommendWorkspaceMappings(
            localWorkspaces,
            manifest.workspaces || []
          );

          sendJson(res, 200, {
            ok: true,
            remote: {
              url: baseUrl,
              hostname: manifest.hostname,
              platform: manifest.platform,
              processStatus: manifest.processStatus,
              workspaces: manifest.workspaces || [],
              memorySummary: manifest.memorySummary,
              conversations: manifest.conversations || [],
            },
            localWorkspaces,
            diff,
            pullWorkspaceMappings,
            pushWorkspaceMappings,
          });
          return true;
        }

        // Client mode: start async batched sync job
        if (method === "POST" && pathname === "/api/remote/client/sync") {
          const body = await readJsonBody(req);
          const baseUrl = normalizeRemoteBaseUrl(body.url);
          const remoteToken = String(body.token || "").trim();
          const direction = body.direction === "push" ? "push" : "pull";

          const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;
          const job = {
            jobId,
            direction,
            status: "running",
            stage: "初始化同步任务...",
            completedBatches: 0,
            totalBatches: 1,
            completedItems: 0,
            totalItems: 0,
            bytesTransferred: 0,
            cancelled: false,
            error: null,
            errorCode: null,
            processes: null,
            result: null,
            startedAt: new Date().toISOString(),
          };
          syncJobs.set(jobId, job);

          const runner = direction === "pull" ? runPullJob : runPushJob;
          runner(job, { ...body, baseUrl, remoteToken }).catch((err) => {
            job.status = job.cancelled ? "cancelled" : "failed";
            job.stage = job.cancelled ? "已取消" : "同步失败";
            job.error = err.message;
            job.errorCode = err.code || "ERROR";
            job.processes = err.processes || null;
          });

          sendJson(res, 202, { ok: true, jobId });
          return true;
        }

        const jobGetMatch = pathname.match(/^\/api\/remote\/jobs\/([^/]+)$/);
        if (method === "GET" && jobGetMatch) {
          const jobId = decodeURIComponent(jobGetMatch[1]);
          const job = syncJobs.get(jobId);
          if (!job) {
            sendJson(res, 404, { error: "任务不存在" });
            return true;
          }
          sendJson(res, 200, job);
          return true;
        }

        const jobCancelMatch = pathname.match(/^\/api\/remote\/jobs\/([^/]+)\/cancel$/);
        if (method === "POST" && jobCancelMatch) {
          const jobId = decodeURIComponent(jobCancelMatch[1]);
          const job = syncJobs.get(jobId);
          if (!job) {
            sendJson(res, 404, { error: "任务不存在" });
            return true;
          }
          job.cancelled = true;
          sendJson(res, 200, { ok: true });
          return true;
        }

        return false;
      } catch (err) {
        sendError(res, err);
        return true;
      }
    },

    async shutdown() {
      await stopHost();
    },
  };
}
