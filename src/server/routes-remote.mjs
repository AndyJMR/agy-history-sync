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
import { detectRequestLang, getLang, runWithLang, t } from "../core/i18n.mjs";

const DEFAULT_MAX_BATCH_BYTES = 25 * 1024 * 1024; // 25 MB per HTTP batch (safe under CF 100 MB limit)
const DEFAULT_LARGE_CONV_BYTES = 60 * 1024 * 1024; // 60 MB threshold to switch to per-file chunking

const VIRTUAL_IFACE_RE =
  /(docker|veth|virbr|vmnet|vboxnet|vmware|virtualbox|vethernet|hyper-v|default switch|\bwsl\b|podman|cni\d*|flannel|calico|cilium|multipass|parallels|orbstack|colima|lima|loopback|npcap|clash|mihomo|sing-box|surge|flclash|v2ray|xray|nekoray|shadowsocks|^br-[0-9a-f]+|^bridge\d*|^awdl\d*|^llw\d*|^anpi\d*|^ap\d*|^dummy\d*)/i;

const VPN_IFACE_RE =
  /(tailscale|zerotier|^zt[a-z0-9]*|wireguard|^wg\d*|^utun\d*|^tun\d*|^tap\d*|^ppp\d*|wintun|nordlynx|mullvad|openvpn)/i;

const PHYSICAL_LAN_IFACE_RE =
  /(^en\d+$|^eth\d*|^wlan\d*|^wlp|^enp|^eno|^ens|^wlx|wi-fi|wifi|wlan|ethernet|以太网|无线|本地连接)/i;

function parseIpv4Octets(ip) {
  const parts = String(ip || "").split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums;
}

function isLinkLocalIpv4(octets) {
  return octets && octets[0] === 169 && octets[1] === 254;
}

function isBenchmarkProxyIpv4(octets) {
  // 198.18.0.0/15 is widely used by local proxy TUN (Clash / Mihomo / Surge Fake-IP)
  return octets && octets[0] === 198 && (octets[1] === 18 || octets[1] === 19);
}

function isCgnatVpnIpv4(octets) {
  // 100.64.0.0/10 (Tailscale, etc.)
  return octets && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
}

function isPrivate172Ipv4(octets) {
  // 172.16.0.0/12 (frequently used by Docker bridges & WSL2 virtual switches)
  return octets && octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31;
}

function isPrivate192Ipv4(octets) {
  return octets && octets[0] === 192 && octets[1] === 168;
}

function isPrivate10Ipv4(octets) {
  return octets && octets[0] === 10;
}

export function classifyIpv4Interface(interfaceName, ip) {
  const name = String(interfaceName || "");
  const octets = parseIpv4Octets(ip);

  if (isLinkLocalIpv4(octets)) {
    return { kind: "link-local", score: 1 };
  }
  if (VIRTUAL_IFACE_RE.test(name) || isBenchmarkProxyIpv4(octets)) {
    return { kind: "virtual", score: 10 };
  }
  if (isCgnatVpnIpv4(octets) || VPN_IFACE_RE.test(name)) {
    return { kind: "vpn", score: isCgnatVpnIpv4(octets) ? 72 : 68 };
  }

  const isPhysicalName = PHYSICAL_LAN_IFACE_RE.test(name);
  if (isPhysicalName) {
    if (isPrivate192Ipv4(octets)) return { kind: "lan", score: 100 };
    if (isPrivate10Ipv4(octets)) return { kind: "lan", score: 95 };
    if (isPrivate172Ipv4(octets)) return { kind: "lan", score: 88 };
    return { kind: "lan", score: 85 };
  }

  if (isPrivate192Ipv4(octets)) return { kind: "lan", score: 82 };
  if (isPrivate10Ipv4(octets)) return { kind: "lan", score: 78 };
  if (isPrivate172Ipv4(octets)) return { kind: "other", score: 50 };
  return { kind: "other", score: 60 };
}

export function rankLanIpv4Interfaces(ifacesMap = os.networkInterfaces()) {
  const byIp = new Map();
  for (const [interfaceName, list] of Object.entries(ifacesMap || {})) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if ((item.family === "IPv4" || item.family === 4) && !item.internal && item.address) {
        const { kind, score } = classifyIpv4Interface(interfaceName, item.address);
        const existing = byIp.get(item.address);
        if (!existing || score > existing.score) {
          byIp.set(item.address, {
            ip: item.address,
            interfaceName,
            kind,
            score,
          });
        }
      }
    }
  }

  const ranked = [...byIp.values()].sort((a, b) => b.score - a.score || a.ip.localeCompare(b.ip));
  return ranked.map((entry, idx) => ({
    ip: entry.ip,
    interfaceName: entry.interfaceName,
    kind: entry.kind,
    recommended: idx === 0 && entry.kind !== "virtual" && entry.kind !== "link-local",
  }));
}

function isLikelyVirtualOrLocalOnlyHost(hostname) {
  const octets = parseIpv4Octets(hostname);
  return Boolean(isPrivate172Ipv4(octets) || isBenchmarkProxyIpv4(octets) || isLinkLocalIpv4(octets));
}

function extractNetworkCause(err) {
  let cur = err;
  let depth = 0;
  while (cur && depth < 6) {
    if (Array.isArray(cur.errors) && cur.errors.length > 0) {
      cur = cur.errors[0];
      depth += 1;
      continue;
    }
    if (cur.cause) {
      cur = cur.cause;
      depth += 1;
      continue;
    }
    break;
  }
  return cur && cur !== err ? cur : null;
}

export function formatRemoteFetchError(err, baseUrl) {
  const cause = extractNetworkCause(err);
  const code = cause?.code || err?.code || (err?.name === "TimeoutError" || err?.name === "AbortError" ? "ETIMEDOUT" : "");
  let hostname = "";
  let port = "";
  try {
    const parsed = new URL(baseUrl);
    hostname = parsed.hostname;
    port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  } catch {
    // ignore
  }

  let message;
  if (code === "ECONNREFUSED") {
    message = t("remote.errConnRefused", { baseUrl });
  } else if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ABORT_ERR") {
    message = t("remote.errTimeout", { baseUrl, code, port: port || "37521" });
  } else if (code === "EHOSTUNREACH" || code === "ENETUNREACH") {
    message = t("remote.errUnreachable", { baseUrl, code });
  } else if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    message = t("remote.errDns", { baseUrl, code });
  } else if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") {
    message = t("remote.errReset", { baseUrl, code });
  } else {
    const detail = [code, cause?.message || err?.message].filter(Boolean).join(": ");
    message = t("remote.errGeneric", { baseUrl, detail: detail || t("remote.errNetworkFallback") });
  }

  if (hostname && isLikelyVirtualOrLocalOnlyHost(hostname)) {
    message += t("remote.errVirtualIpHint", { hostname });
  }

  const wrapped = new Error(message);
  wrapped.statusCode = 502;
  wrapped.code = code || "REMOTE_NETWORK_ERROR";
  return wrapped;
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
      sendJson(res, 401, { error: t("remote.tokenExpired"), code: "TOKEN_EXPIRED" });
      return false;
    }
    const provided = req.headers["x-agy-token"];
    if (!timingSafeTokenMatch(token, provided)) {
      sendJson(res, 401, { error: t("remote.tokenInvalid"), code: "TOKEN_INVALID" });
      return false;
    }
    return true;
  }

  function buildHostStatus() {
    const active = Boolean(remoteServer && token && Date.now() <= expiresAt);
    const tStatus = tunnel.getStatus();
    const lanEntries = lanEnabled && remotePort ? rankLanIpv4Interfaces() : [];
    const lanAddresses = remotePort
      ? lanEntries.map((item) => ({
          ...item,
          url: `http://${item.ip}:${remotePort}`,
        }))
      : [];
    const lanUrls = lanAddresses.map((item) => item.url);
    const primaryUrl = tStatus.publicUrl || lanUrls[0] || (remotePort ? `http://127.0.0.1:${remotePort}` : "");

    return {
      active,
      lanEnabled,
      remotePort,
      token: active ? token : null,
      expiresAt: active ? new Date(expiresAt).toISOString() : null,
      remainingSeconds: active ? Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)) : 0,
      lanUrls,
      lanAddresses,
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
          return sendJson(res, 400, { error: t("core.invalidConversationId") });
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
          return sendJson(res, 404, { error: t("remote.pushSessionNotFound") });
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
          return sendJson(res, 404, { error: t("remote.pushSessionNotFound") });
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

      return sendJson(res, 404, { error: t("remote.unknownPeerEndpoint") });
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
      remoteServer = http.createServer((req, res) => runWithLang(detectRequestLang(req), () => handlePeerRequest(req, res)));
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
      "X-Agy-Lang": getLang(),
      ...(options.headers || {}),
    };
    const { timeoutMs, ...fetchOptions } = options;
    if (timeoutMs && !fetchOptions.signal && typeof AbortSignal?.timeout === "function") {
      fetchOptions.signal = AbortSignal.timeout(timeoutMs);
    }

    let resp;
    try {
      resp = await fetch(`${baseUrl}${endpoint}`, {
        ...fetchOptions,
        headers,
      });
    } catch (err) {
      throw formatRemoteFetchError(err, baseUrl);
    }
    if (!resp.ok) {
      let errMsg = t("remote.requestFailed", { status: resp.status });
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
        if (job.cancelled) throw new Error(t("remote.jobCancelled"));
        job.stage = t("remote.stagePullMeta");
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
        if (job.cancelled) throw new Error(t("remote.jobCancelled"));
        const batchIds = batch.map((b) => b.id);
        job.stage = t("remote.stagePullBatch", { current: job.completedBatches + 1, total: job.totalBatches });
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
        if (job.cancelled) throw new Error(t("remote.jobCancelled"));
        job.stage = t("remote.stageAnalyzeLarge", { id: largeId });
        const filesResp = await remoteFetch(baseUrl, remoteToken, "/api/remote/peer/conversation-files", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ conversationId: largeId }),
        });
        const { files } = await filesResp.json();
        const fileBatches = packIntoBatches(files, maxBatchBytes);
        job.totalBatches += Math.max(0, fileBatches.length - 1);

        for (let fi = 0; fi < fileBatches.length; fi++) {
          if (job.cancelled) throw new Error(t("remote.jobCancelled"));
          job.stage = t("remote.stagePullLargeChunk", { current: fi + 1, total: fileBatches.length });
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

      if (job.cancelled) throw new Error(t("remote.jobCancelled"));
      job.stage = t("remote.stageMergeLocal");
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
      job.stage = t("remote.stagePullDone");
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
    job.stage = t("remote.stageConnectPeer");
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
        if (job.cancelled) throw new Error(t("remote.jobCancelled"));
        job.stage = t("remote.stagePushMeta");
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
        if (job.cancelled) throw new Error(t("remote.jobCancelled"));
        const batchIds = batch.map((b) => b.id);
        job.stage = t("remote.stagePushBatch", { current: job.completedBatches + 1, total: job.totalBatches });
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
        if (job.cancelled) throw new Error(t("remote.jobCancelled"));
        const allFiles = collectConversationFileEntries(ctx.paths, [largeId]);
        const fileBatches = packIntoBatches(allFiles, maxBatchBytes);
        job.totalBatches += Math.max(0, fileBatches.length - 1);

        for (let fi = 0; fi < fileBatches.length; fi++) {
          if (job.cancelled) throw new Error(t("remote.jobCancelled"));
          job.stage = t("remote.stagePushLargeChunk", { current: fi + 1, total: fileBatches.length });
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

      if (job.cancelled) throw new Error(t("remote.jobCancelled"));
      job.stage = t("remote.stageMergeRemote");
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
      job.stage = t("remote.stagePushDone");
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
            sendJson(res, 400, { error: t("remote.hostNotActive") });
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
            sendJson(res, 400, {
              error: t("remote.hostNotActiveForTunnel"),
              code: "REMOTE_HOST_NOT_ACTIVE",
            });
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
          let rawUrl = String(body.url || "").trim();
          let remoteToken = String(body.token || "").trim();
          const pipeIdx = rawUrl.indexOf("|");
          if (pipeIdx > 0) {
            if (!remoteToken) {
              remoteToken = rawUrl.slice(pipeIdx + 1).trim();
            }
            rawUrl = rawUrl.slice(0, pipeIdx).trim();
          }
          const baseUrl = normalizeRemoteBaseUrl(rawUrl);
          if (!rawUrl || !remoteToken) {
            sendJson(res, 400, { error: t("remote.missingUrlOrToken") });
            return true;
          }
          try {
            new URL(baseUrl);
          } catch {
            sendJson(res, 400, { error: t("remote.invalidUrlFormat") });
            return true;
          }

          const resp = await remoteFetch(baseUrl, remoteToken, "/api/remote/peer/manifest", {
            method: "GET",
            timeoutMs: 15000,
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

          const jobLang = getLang();
          const jobId = `job_${crypto.randomBytes(6).toString("hex")}`;
          const job = {
            jobId,
            direction,
            status: "running",
            stage: t("remote.stageInit"),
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
          runWithLang(jobLang, () => runner(job, { ...body, baseUrl, remoteToken })).catch((err) => {
            runWithLang(jobLang, () => {
              job.status = job.cancelled ? "cancelled" : "failed";
              job.stage = job.cancelled ? t("remote.stageCancelled") : t("remote.stageFailed");
              job.error = err.message;
              job.errorCode = err.code || "ERROR";
              job.processes = err.processes || null;
            });
          });

          sendJson(res, 202, { ok: true, jobId });
          return true;
        }

        const jobGetMatch = pathname.match(/^\/api\/remote\/jobs\/([^/]+)$/);
        if (method === "GET" && jobGetMatch) {
          const jobId = decodeURIComponent(jobGetMatch[1]);
          const job = syncJobs.get(jobId);
          if (!job) {
            sendJson(res, 404, { error: t("remote.jobNotFound") });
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
            sendJson(res, 404, { error: t("remote.jobNotFound") });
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
