import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { APP_VERSION } from "../core/version.mjs";
import { formatTimestamp, removePathSafe, resolveDataPaths } from "../core/paths.mjs";
import { getProcessStatus } from "../core/process-guard.mjs";
import { listConversations } from "../core/db.mjs";
import { readConversationTranscript } from "../core/transcript.mjs";
import { scanLocalMemoryModules } from "../core/memory-config.mjs";
import {
  emptyTrash,
  listTrashItems,
  moveConversationsToTrash,
  purgeTrashItem,
  restoreTrashItem,
} from "../core/trash.mjs";
import { deleteBackup, listBackups, rollbackBackup } from "../core/backup.mjs";
import {
  applyImportFromDir,
  exportBundleToZipBuffer,
  exportBundleToZipFile,
  inspectImportSource,
} from "../core/sync-engine.mjs";
import { readJsonBody, readRawBody, sendError, sendJson } from "./http-utils.mjs";
import { t } from "../core/i18n.mjs";

export async function handleLocalApi(req, res, url, ctx) {
  const method = req.method;
  const pathname = url.pathname;

  try {
    // 1) Status & directory settings
    if (method === "GET" && pathname === "/api/status") {
      const processStatus = getProcessStatus();
      const hasSummariesDb = fs.existsSync(ctx.paths.summariesDb);
      const convStats = hasSummariesDb
        ? listConversations(ctx.paths, { includeSize: false })
        : { total: 0, workspaces: [] };
      const trashCount = listTrashItems(ctx.paths).length;
      const backupCount = listBackups(ctx.paths).length;

      return sendJson(res, 200, {
        version: APP_VERSION,
        hostname: os.hostname(),
        platform: process.platform,
        nodeVersion: process.versions.node,
        processStatus,
        paths: {
          geminiDir: ctx.paths.geminiDir,
          agyDir: ctx.paths.agyDir,
          configDir: ctx.paths.configDir,
          hasSummariesDb,
        },
        counts: {
          conversations: convStats.total,
          workspaces: convStats.workspaces.length,
          trash: trashCount,
          backups: backupCount,
        },
      });
    }

    if (method === "POST" && pathname === "/api/settings/paths") {
      const body = await readJsonBody(req);
      if (body.reset) {
        ctx.overrides = {};
      } else {
        ctx.overrides = {
          geminiDir: body.geminiDir || undefined,
          agyDir: body.agyDir || undefined,
          configDir: body.configDir || undefined,
        };
      }
      ctx.paths = resolveDataPaths(ctx.overrides);
      return sendJson(res, 200, {
        ok: true,
        paths: {
          geminiDir: ctx.paths.geminiDir,
          agyDir: ctx.paths.agyDir,
          configDir: ctx.paths.configDir,
          hasSummariesDb: fs.existsSync(ctx.paths.summariesDb),
        },
      });
    }

    // 2) Conversation management & preview
    if (method === "GET" && pathname === "/api/conversations") {
      const data = listConversations(ctx.paths, {
        search: url.searchParams.get("search") || "",
        workspace: url.searchParams.get("workspace") || "",
        dateFrom: url.searchParams.get("dateFrom") || "",
        dateTo: url.searchParams.get("dateTo") || "",
        sortBy: url.searchParams.get("sortBy") || "last_modified_time",
        sortDir: url.searchParams.get("sortDir") || "desc",
        includeSize: url.searchParams.get("includeSize") !== "0",
      });
      return sendJson(res, 200, data);
    }

    const transcriptMatch = pathname.match(/^\/api\/conversations\/([^/]+)\/transcript$/);
    if (method === "GET" && transcriptMatch) {
      const id = decodeURIComponent(transcriptMatch[1]);
      const offset = Number(url.searchParams.get("offset") || 0);
      const limit = Math.min(300, Math.max(10, Number(url.searchParams.get("limit") || 100)));
      const includeTools = url.searchParams.get("includeTools") !== "0";
      const data = readConversationTranscript(ctx.paths, id, { offset, limit, includeTools });
      return sendJson(res, 200, data);
    }

    if (method === "POST" && pathname === "/api/conversations/delete") {
      const body = await readJsonBody(req);
      const meta = moveConversationsToTrash(ctx.paths, body.ids || [], {
        skipProcessCheck: ctx.skipProcessCheck,
      });
      return sendJson(res, 200, { ok: true, trash: meta });
    }

    // 3) Trash
    if (method === "GET" && pathname === "/api/trash") {
      return sendJson(res, 200, { items: listTrashItems(ctx.paths) });
    }

    const trashRestoreMatch = pathname.match(/^\/api\/trash\/([^/]+)\/restore$/);
    if (method === "POST" && trashRestoreMatch) {
      const trashId = decodeURIComponent(trashRestoreMatch[1]);
      const result = restoreTrashItem(ctx.paths, trashId, {
        skipProcessCheck: ctx.skipProcessCheck,
      });
      return sendJson(res, 200, { ok: true, result });
    }

    const trashDeleteMatch = pathname.match(/^\/api\/trash\/([^/]+)$/);
    if (method === "DELETE" && trashDeleteMatch) {
      const trashId = decodeURIComponent(trashDeleteMatch[1]);
      const result = purgeTrashItem(ctx.paths, trashId);
      return sendJson(res, 200, { ok: true, result });
    }

    if (method === "POST" && pathname === "/api/trash/empty") {
      const result = emptyTrash(ctx.paths);
      return sendJson(res, 200, { ok: true, result });
    }

    // 4) Merge backups & rollback
    if (method === "GET" && pathname === "/api/backups") {
      return sendJson(res, 200, { items: listBackups(ctx.paths) });
    }

    const backupRollbackMatch = pathname.match(/^\/api\/backups\/([^/]+)\/rollback$/);
    if (method === "POST" && backupRollbackMatch) {
      const backupId = decodeURIComponent(backupRollbackMatch[1]);
      const result = rollbackBackup(ctx.paths, backupId, {
        skipProcessCheck: ctx.skipProcessCheck,
      });
      return sendJson(res, 200, { ok: true, result });
    }

    const backupDeleteMatch = pathname.match(/^\/api\/backups\/([^/]+)$/);
    if (method === "DELETE" && backupDeleteMatch) {
      const backupId = decodeURIComponent(backupDeleteMatch[1]);
      const result = deleteBackup(ctx.paths, backupId);
      return sendJson(res, 200, { ok: true, result });
    }

    // 5) Memory & config scan (dynamically re-probe directories to pick up newly created knowledge/rules/skills at runtime)
    if (method === "GET" && pathname === "/api/memory/summary") {
      ctx.paths = resolveDataPaths(ctx.overrides);
      return sendJson(res, 200, scanLocalMemoryModules(ctx.paths));
    }

    // 6) Selective .zip export (two-step streaming download: write to disk asynchronously first, then stream file download to avoid hanging or Failed to fetch on large bundles)
    if (method === "POST" && pathname === "/api/export/prepare") {
      ctx.paths = resolveDataPaths(ctx.overrides);
      const body = await readJsonBody(req);
      const conversationIds = body.allConversations ? null : body.conversationIds || [];
      const modules = body.modules || { memory: true, rulesSkills: false, mcpSettings: false };
      const downloadId = `exp_${crypto.randomBytes(8).toString("hex")}`;
      const filename = `agy_sync_${formatTimestamp()}.zip`;
      const tmpZipPath = path.join(os.tmpdir(), `${downloadId}_${filename}`);

      const { sizeBytes, meta } = await exportBundleToZipFile(ctx.paths, tmpZipPath, {
        conversationIds,
        modules,
      });

      ctx.exportDownloads.set(downloadId, {
        filePath: tmpZipPath,
        filename,
        sizeBytes,
        createdAt: Date.now(),
      });
      // Automatically clean up undownloaded temp file after 15 minutes
      setTimeout(() => {
        const entry = ctx.exportDownloads.get(downloadId);
        if (entry) {
          removePathSafe(entry.filePath);
          ctx.exportDownloads.delete(downloadId);
        }
      }, 15 * 60 * 1000).unref();

      return sendJson(res, 200, {
        ok: true,
        downloadId,
        filename,
        sizeBytes,
        totalConversations: meta.totalConversations,
      });
    }

    const downloadMatch = pathname.match(/^\/api\/export\/download\/([^/]+)$/);
    if (method === "GET" && downloadMatch) {
      const downloadId = decodeURIComponent(downloadMatch[1]);
      const entry = ctx.exportDownloads.get(downloadId);
      if (!entry || !fs.existsSync(entry.filePath)) {
        return sendJson(res, 404, { error: t("server.exportFileExpired") });
      }
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${entry.filename}"`,
        "Content-Length": entry.sizeBytes,
        "Cache-Control": "no-store",
      });
      const rs = fs.createReadStream(entry.filePath);
      rs.pipe(res);
      const cleanup = () => {
        ctx.exportDownloads.delete(downloadId);
        removePathSafe(entry.filePath);
      };
      res.on("finish", cleanup);
      rs.on("error", cleanup);
      return true;
    }

    // Keep direct ZIP buffer response endpoint (for compatibility with external scripts and tests)
    if (method === "POST" && pathname === "/api/export/zip") {
      ctx.paths = resolveDataPaths(ctx.overrides);
      const body = await readJsonBody(req);
      const conversationIds = body.allConversations ? null : body.conversationIds || [];
      const modules = body.modules || { memory: true, rulesSkills: false, mcpSettings: false };
      const { zipBuffer, meta } = exportBundleToZipBuffer(ctx.paths, {
        conversationIds,
        modules,
      });
      const filename = `agy_sync_${formatTimestamp()}.zip`;
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": zipBuffer.length,
        "X-Agy-Export-Count": String(meta.totalConversations),
      });
      res.end(zipBuffer);
      return true;
    }

    // 7) Import: upload .zip or specify a local legacy directory
    if (method === "POST" && pathname === "/api/import/upload") {
      const buf = await readRawBody(req, 500 * 1024 * 1024);
      if (buf.length === 0) {
        return sendJson(res, 400, { error: t("server.emptyZipUpload") });
      }
      const insp = inspectImportSource(buf, ctx.paths);
      const sessionId = ctx.importSessions.create(insp);
      return sendJson(res, 200, {
        sessionId,
        meta: insp.meta,
        hasSummariesDb: insp.hasSummariesDb,
        diff: insp.diff,
        dstWorkspaces: insp.dstWorkspaces,
        workspaceMappings: insp.workspaceMappings,
        extrasDiff: insp.extrasDiff,
      });
    }

    if (method === "POST" && pathname === "/api/import/local-dir") {
      const body = await readJsonBody(req);
      if (!body.path || !String(body.path).trim()) {
        return sendJson(res, 400, { error: t("server.missingImportPath") });
      }
      const cleanPath = String(body.path).trim().replace(/^["']|["']$/g, "");
      const insp = inspectImportSource(cleanPath, ctx.paths);
      const sessionId = ctx.importSessions.create(insp);
      return sendJson(res, 200, {
        sessionId,
        meta: insp.meta,
        hasSummariesDb: insp.hasSummariesDb,
        diff: insp.diff,
        dstWorkspaces: insp.dstWorkspaces,
        workspaceMappings: insp.workspaceMappings,
        extrasDiff: insp.extrasDiff,
      });
    }

    if (method === "POST" && pathname === "/api/import/apply") {
      const body = await readJsonBody(req);
      const session = ctx.importSessions.get(body.sessionId);
      if (!session) {
        return sendJson(res, 404, { error: t("server.importSessionExpired") });
      }
      const result = applyImportFromDir(
        session.workDir,
        ctx.paths,
        {
          selectedNewIds: body.selectedNewIds,
          selectedUpdateIds: body.selectedUpdateIds || [],
          workspaceRemap: body.workspaceRemap || {},
          extrasPlan: body.extrasPlan || {},
        },
        {
          dryRun: Boolean(body.dryRun),
          skipProcessCheck: ctx.skipProcessCheck,
        }
      );
      if (!body.dryRun && body.cleanupAfter !== false) {
        ctx.importSessions.cleanup(body.sessionId);
      }
      return sendJson(res, 200, { ok: true, result });
    }

    return false;
  } catch (err) {
    sendError(res, err);
    return true;
  }
}
