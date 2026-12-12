import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import {
  copyDirMerge,
  isTransientSqliteFile,
  isValidConversationId,
  listFilesRecursive,
  removePathSafe,
} from "./paths.mjs";
import { assertCanWrite } from "./process-guard.mjs";
import { t } from "./i18n.mjs";
import { createZipBuffer, extractZipToDir, writeZipToFile } from "./zip.mjs";
import {
  diffConversationLists,
  expandWithDescendants,
  exportSelectedSummariesDb,
  mergeSummariesDb,
  readSummariesBrief,
} from "./db.mjs";
import { listWorkspacesFromDb, recommendWorkspaceMappings } from "./workspace.mjs";
import {
  applyExtrasMerge,
  collectMemoryExportEntries,
  diffExtrasWithLocal,
} from "./memory-config.mjs";
import { APP_VERSION } from "./version.mjs";
import { createMergeBackup } from "./backup.mjs";

function makeTempDir(prefix = "agy_sync_") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * Collect all disk file entries corresponding to the specified conversation IDs (for ZIP export or remote transfer)
 */
export function collectConversationFileEntries(paths, conversationIds) {
  const entries = [];
  for (const id of conversationIds) {
    if (!isValidConversationId(id)) continue;
    const convDb = path.join(paths.conversationsDir, `${id}.db`);
    if (fs.existsSync(convDb)) {
      entries.push({
        name: `conversations/${id}.db`,
        filePath: convDb,
        size: fs.statSync(convDb).size,
      });
    }
    const brainSubDir = path.join(paths.brainDir, id);
    if (fs.existsSync(brainSubDir)) {
      for (const f of listFilesRecursive(brainSubDir, { skipTransientSqlite: true })) {
        entries.push({
          name: `brain/${id}/${f.relPath}`,
          filePath: f.fullPath,
          size: f.size,
        });
      }
    }
    const annoFile = path.join(paths.annotationsDir, `${id}.pbtxt`);
    if (fs.existsSync(annoFile)) {
      entries.push({
        name: `annotations/${id}.pbtxt`,
        filePath: annoFile,
        size: fs.statSync(annoFile).size,
      });
    }
  }
  return entries;
}

/**
 * Selectively export to a standard .zip Buffer
 * conversationIds: null for all conversations; string[] for specific conversations (automatically includes child conversations)
 * modules: { memory?: boolean, rulesSkills?: boolean, mcpSettings?: boolean }
 */
export function exportBundleToZipBuffer(paths, options = {}) {
  const { conversationIds = null, modules = {} } = options;
  const tmpDir = makeTempDir("agy_zip_exp_");
  try {
    const zipEntries = [];
    let expandedIds = [];

    if (fs.existsSync(paths.summariesDb) && (conversationIds === null || conversationIds.length > 0)) {
      const tmpDb = path.join(tmpDir, "conversation_summaries.db");
      expandedIds = exportSelectedSummariesDb(paths.summariesDb, tmpDb, conversationIds);
      zipEntries.push({ name: "conversation_summaries.db", filePath: tmpDb });

      const convEntries = collectConversationFileEntries(paths, expandedIds);
      for (const e of convEntries) {
        zipEntries.push({ name: e.name, filePath: e.filePath });
      }
    }

    const extraEntries = collectMemoryExportEntries(paths, modules);
    for (const e of extraEntries) {
      zipEntries.push({ name: e.zipPath, filePath: e.filePath, data: e.data });
    }

    const meta = {
      schemaVersion: 2,
      toolVersion: APP_VERSION,
      format: "zip",
      exportedAt: new Date().toISOString(),
      hostname: os.hostname(),
      username: os.userInfo().username,
      platform: process.platform,
      totalConversations: expandedIds.length,
      conversationIds: expandedIds,
      modules: {
        memory: Boolean(modules.memory),
        rulesSkills: Boolean(modules.rulesSkills),
        mcpSettings: Boolean(modules.mcpSettings),
      },
    };
    zipEntries.push({
      name: "export_meta.json",
      data: Buffer.from(JSON.stringify(meta, null, 2), "utf8"),
    });

    const zipBuffer = createZipBuffer(zipEntries);
    return { zipBuffer, meta, expandedIds };
  } finally {
    removePathSafe(tmpDir);
  }
}

/**
 * Asynchronously stream-export to a standard .zip temp file (suitable for large Web downloads without blocking the event loop)
 */
export async function exportBundleToZipFile(paths, outZipPath, options = {}) {
  const { conversationIds = null, modules = {} } = options;
  const tmpDir = makeTempDir("agy_zip_exp_");
  try {
    const zipEntries = [];
    let expandedIds = [];

    if (fs.existsSync(paths.summariesDb) && (conversationIds === null || conversationIds.length > 0)) {
      const tmpDb = path.join(tmpDir, "conversation_summaries.db");
      expandedIds = exportSelectedSummariesDb(paths.summariesDb, tmpDb, conversationIds);
      zipEntries.push({ name: "conversation_summaries.db", filePath: tmpDb });

      const convEntries = collectConversationFileEntries(paths, expandedIds);
      for (const e of convEntries) {
        zipEntries.push({ name: e.name, filePath: e.filePath });
      }
    }

    const extraEntries = collectMemoryExportEntries(paths, modules);
    for (const e of extraEntries) {
      zipEntries.push({ name: e.zipPath, filePath: e.filePath, data: e.data });
    }

    const meta = {
      schemaVersion: 2,
      toolVersion: APP_VERSION,
      format: "zip",
      exportedAt: new Date().toISOString(),
      hostname: os.hostname(),
      username: os.userInfo().username,
      platform: process.platform,
      totalConversations: expandedIds.length,
      conversationIds: expandedIds,
      modules: {
        memory: Boolean(modules.memory),
        rulesSkills: Boolean(modules.rulesSkills),
        mcpSettings: Boolean(modules.mcpSettings),
      },
    };
    zipEntries.push({
      name: "export_meta.json",
      data: Buffer.from(JSON.stringify(meta, null, 2), "utf8"),
    });

    const { sizeBytes } = await writeZipToFile(zipEntries, outZipPath);
    return { zipPath: outZipPath, sizeBytes, meta, expandedIds };
  } finally {
    removePathSafe(tmpDir);
  }
}

/**
 * Export to a directory (compatible with legacy CLI `agy_export_*` directory format)
 */
export function exportBundleToDir(paths, outDir, options = {}) {
  const { conversationIds = null, modules = {} } = options;
  if (!fs.existsSync(paths.summariesDb)) {
    throw new Error(t("core.summariesDbNotFound", { path: paths.summariesDb }));
  }
  const absOut = path.resolve(outDir);
  if (fs.existsSync(absOut) && fs.readdirSync(absOut).length > 0) {
    throw new Error(t("core.exportDirNotEmpty", { path: absOut }));
  }
  fs.mkdirSync(absOut, { recursive: true });

  const outSummariesDb = path.join(absOut, "conversation_summaries.db");
  const expandedIds = exportSelectedSummariesDb(paths.summariesDb, outSummariesDb, conversationIds);

  let convStats = { copied: 0, bytes: 0 };
  let brainStats = { copied: 0, bytes: 0 };
  let annoStats = { copied: 0, bytes: 0 };

  if (conversationIds === null) {
    convStats = copyDirMerge(paths.conversationsDir, path.join(absOut, "conversations"), {
      skipTransientSqlite: true,
    });
    brainStats = copyDirMerge(paths.brainDir, path.join(absOut, "brain"));
    annoStats = copyDirMerge(paths.annotationsDir, path.join(absOut, "annotations"));
  } else {
    for (const id of expandedIds) {
      if (!isValidConversationId(id)) continue;
      const convSrc = path.join(paths.conversationsDir, `${id}.db`);
      if (fs.existsSync(convSrc)) {
        fs.mkdirSync(path.join(absOut, "conversations"), { recursive: true });
        fs.copyFileSync(convSrc, path.join(absOut, "conversations", `${id}.db`));
        convStats.copied += 1;
        convStats.bytes += fs.statSync(convSrc).size;
      }
      const brainSrc = path.join(paths.brainDir, id);
      if (fs.existsSync(brainSrc)) {
        const sub = copyDirMerge(brainSrc, path.join(absOut, "brain", id));
        brainStats.copied += sub.copied;
        brainStats.bytes += sub.bytes;
      }
      const annoSrc = path.join(paths.annotationsDir, `${id}.pbtxt`);
      if (fs.existsSync(annoSrc)) {
        fs.mkdirSync(path.join(absOut, "annotations"), { recursive: true });
        fs.copyFileSync(annoSrc, path.join(absOut, "annotations", `${id}.pbtxt`));
        annoStats.copied += 1;
        annoStats.bytes += fs.statSync(annoSrc).size;
      }
    }
  }

  const extraEntries = collectMemoryExportEntries(paths, modules);
  for (const e of extraEntries) {
    const dst = path.join(absOut, e.zipPath);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (e.filePath) {
      fs.copyFileSync(e.filePath, dst);
    } else if (e.data) {
      fs.writeFileSync(dst, e.data);
    }
  }

  const workspaces = listWorkspacesFromDb(outSummariesDb, paths.projectsDir);
  const meta = {
    schemaVersion: 1,
    toolVersion: APP_VERSION,
    exportedAt: new Date().toISOString(),
    hostname: os.hostname(),
    username: os.userInfo().username,
    platform: process.platform,
    totalConversations: expandedIds.length,
    workspaces,
  };
  fs.writeFileSync(path.join(absOut, "export_meta.json"), JSON.stringify(meta, null, 2), "utf8");

  return {
    outDir: absOut,
    meta,
    expandedIds,
    stats: { convStats, brainStats, annoStats },
  };
}

/**
 * Inspect an import source (directory, ZIP Buffer, or file path) and return a full diff preview
 */
export function inspectImportSource(source, localPaths) {
  let workDir;
  let isTemp = false;

  if (Buffer.isBuffer(source)) {
    workDir = makeTempDir("agy_imp_zip_");
    isTemp = true;
    extractZipToDir(source, workDir);
  } else if (typeof source === "string") {
    const abs = path.resolve(source);
    if (!fs.existsSync(abs)) {
      throw new Error(t("core.importPathNotFound", { path: abs }));
    }
    if (fs.statSync(abs).isFile() && abs.toLowerCase().endsWith(".zip")) {
      workDir = makeTempDir("agy_imp_zip_");
      isTemp = true;
      extractZipToDir(abs, workDir);
    } else if (fs.statSync(abs).isDirectory()) {
      workDir = abs;
    } else {
      throw new Error(t("core.unsupportedImportFormat", { path: abs }));
    }
  } else {
    throw new Error(t("core.invalidImportSource"));
  }

  const srcSummariesDb = path.join(workDir, "conversation_summaries.db");
  const extrasRoot = path.join(workDir, "extras");
  const hasSummariesDb = fs.existsSync(srcSummariesDb);
  const hasExtras = fs.existsSync(extrasRoot);

  if (!hasSummariesDb && !hasExtras) {
    if (isTemp) removePathSafe(workDir);
    throw new Error(t("core.importMissingDbOrExtras"));
  }

  let meta = null;
  const metaPath = path.join(workDir, "export_meta.json");
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch {
      meta = null;
    }
  }

  const localBrief = fs.existsSync(localPaths.summariesDb)
    ? readSummariesBrief(localPaths.summariesDb)
    : [];
  const sourceBrief = hasSummariesDb ? readSummariesBrief(srcSummariesDb) : [];
  const diff = diffConversationLists(localBrief, sourceBrief);

  const srcWorkspaces = hasSummariesDb ? listWorkspacesFromDb(srcSummariesDb) : [];
  const dstWorkspaces = fs.existsSync(localPaths.summariesDb)
    ? listWorkspacesFromDb(localPaths.summariesDb, localPaths.projectsDir)
    : [];
  const workspaceMappings = recommendWorkspaceMappings(srcWorkspaces, dstWorkspaces);
  const extrasDiff = diffExtrasWithLocal(extrasRoot, localPaths);

  return {
    workDir,
    isTemp,
    meta,
    hasSummariesDb,
    diff,
    dstWorkspaces,
    workspaceMappings,
    extrasDiff,
  };
}

/**
 * Copy files for the specified conversation IDs from sourceDir to localPaths
 */
function copyConversationFilesForIds(sourceDir, localPaths, ids, options = {}) {
  const { dryRun = false, overwrite = false } = options;
  const stats = {
    conversations: { copied: 0, overwritten: 0, skipped: 0, bytes: 0 },
    brain: { copied: 0, overwritten: 0, skipped: 0, bytes: 0 },
    annotations: { copied: 0, overwritten: 0, skipped: 0, bytes: 0 },
  };

  for (const id of ids) {
    if (!isValidConversationId(id)) continue;

    // 1) conversations/<id>.db
    const srcConv = path.join(sourceDir, "conversations", `${id}.db`);
    const dstConv = path.join(localPaths.conversationsDir, `${id}.db`);
    if (fs.existsSync(srcConv) && !isTransientSqliteFile(`${id}.db`)) {
      const exists = fs.existsSync(dstConv);
      if (exists && !overwrite) {
        stats.conversations.skipped += 1;
      } else {
        const size = fs.statSync(srcConv).size;
        if (!dryRun) {
          fs.mkdirSync(localPaths.conversationsDir, { recursive: true });
          fs.copyFileSync(srcConv, dstConv);
        }
        if (exists) stats.conversations.overwritten += 1;
        else stats.conversations.copied += 1;
        stats.conversations.bytes += size;
      }
    }

    // 2) brain/<id>/
    const srcBrain = path.join(sourceDir, "brain", id);
    const dstBrain = path.join(localPaths.brainDir, id);
    if (fs.existsSync(srcBrain)) {
      const sub = copyDirMerge(srcBrain, dstBrain, {
        dryRun,
        overwrite,
        skipTransientSqlite: true,
      });
      stats.brain.copied += sub.copied;
      stats.brain.overwritten += sub.overwritten;
      stats.brain.skipped += sub.skipped;
      stats.brain.bytes += sub.bytes;
    }

    // 3) annotations/<id>.pbtxt
    const srcAnno = path.join(sourceDir, "annotations", `${id}.pbtxt`);
    const dstAnno = path.join(localPaths.annotationsDir, `${id}.pbtxt`);
    if (fs.existsSync(srcAnno)) {
      const exists = fs.existsSync(dstAnno);
      if (exists && !overwrite) {
        stats.annotations.skipped += 1;
      } else {
        const size = fs.statSync(srcAnno).size;
        if (!dryRun) {
          fs.mkdirSync(localPaths.annotationsDir, { recursive: true });
          fs.copyFileSync(srcAnno, dstAnno);
        }
        if (exists) stats.annotations.overwritten += 1;
        else stats.annotations.copied += 1;
        stats.annotations.bytes += size;
      }
    }
  }

  return stats;
}

/**
 * Apply import merge (supports Dry-Run preview, selective additions, explicit same-ID updates, workspace remapping, and extended memory/config merge)
 */
export function applyImportFromDir(sourceDir, localPaths, plan = {}, options = {}) {
  const { dryRun = false, skipProcessCheck = false } = options;
  if (!dryRun) {
    assertCanWrite({ skipProcessCheck });
  }

  const srcSummariesDb = path.join(sourceDir, "conversation_summaries.db");
  const extrasRoot = path.join(sourceDir, "extras");
  const hasSummariesDb = fs.existsSync(srcSummariesDb);

  if (hasSummariesDb && !fs.existsSync(localPaths.summariesDb)) {
    throw new Error(
      t("core.targetSummariesDbNotFound", { path: localPaths.summariesDb })
    );
  }

  // Determine actual conversation IDs to add and update (automatically including descendant conversations)
  let selectedNewIds = [];
  let selectedUpdateIds = [];
  if (hasSummariesDb) {
    const localBrief = readSummariesBrief(localPaths.summariesDb);
    const localSet = new Set(localBrief.map((b) => b.conversation_id));
    const sourceBrief = readSummariesBrief(srcSummariesDb);
    const sourceAllIds = sourceBrief.map((b) => b.conversation_id);

    const rawNew = Array.isArray(plan.selectedNewIds)
      ? plan.selectedNewIds
      : sourceAllIds.filter((id) => !localSet.has(id));
    const rawUpdate = Array.isArray(plan.selectedUpdateIds) ? plan.selectedUpdateIds : [];

    const expandedNew = expandWithDescendants(srcSummariesDb, rawNew);
    const expandedUpdate = expandWithDescendants(srcSummariesDb, rawUpdate);

    selectedNewIds = expandedNew.filter((id) => !localSet.has(id));
    selectedUpdateIds = expandedUpdate.filter((id) => localSet.has(id));
    // If a parent conversation is selected for update, also add its new child conversations to selectedNewIds
    for (const id of expandedUpdate) {
      if (!localSet.has(id) && !selectedNewIds.includes(id)) {
        selectedNewIds.push(id);
      }
    }
  }

  // Backup (only for actual execution, not dry-run)
  let backupInfo = null;
  if (!dryRun) {
    backupInfo = createMergeBackup(localPaths, {
      overwrittenConversationIds: selectedUpdateIds,
    });
  }

  // Copy files: add-only for new conversations; overwrite for same-ID updates (old files already backed up)
  const newFileStats = copyConversationFilesForIds(sourceDir, localPaths, selectedNewIds, {
    dryRun,
    overwrite: false,
  });
  const updFileStats = copyConversationFilesForIds(sourceDir, localPaths, selectedUpdateIds, {
    dryRun,
    overwrite: true,
  });

  let dbResult = {
    newIds: selectedNewIds,
    updateIds: selectedUpdateIds,
    sumInserted: selectedNewIds.length,
    sumUpdated: selectedUpdateIds.length,
    ftsInserted: 0,
    parInserted: 0,
    remappedRows: 0,
  };

  if (!dryRun && hasSummariesDb && (selectedNewIds.length > 0 || selectedUpdateIds.length > 0)) {
    dbResult = mergeSummariesDb({
      dstDbPath: localPaths.summariesDb,
      srcDbPath: srcSummariesDb,
      selectedNewIds,
      selectedUpdateIds,
      workspaceRemap: plan.workspaceRemap || null,
    });
  }

  // Merge extended-layer memory and config
  const extrasReport = applyExtrasMerge(extrasRoot, localPaths, plan.extrasPlan || {}, {
    dryRun,
    backupDir: backupInfo?.backupDir || null,
  });

  if (!dryRun) {
    // Clear sidebar cache
    removePathSafe(localPaths.protoCachePath);

    // Write merge report
    if (backupInfo) {
      fs.writeFileSync(
        path.join(backupInfo.backupDir, "merge_report.json"),
        JSON.stringify(
          {
            mergedAt: new Date().toISOString(),
            sourceDir,
            importedConversationIds: dbResult.newIds,
            updatedConversationIds: dbResult.updateIds,
            summaryInserted: dbResult.sumInserted,
            summaryUpdated: dbResult.sumUpdated,
            ftsInserted: dbResult.ftsInserted,
            parentsInserted: dbResult.parInserted,
            remappedRows: dbResult.remappedRows,
            extrasReport,
          },
          null,
          2
        ),
        "utf8"
      );
    }
  }

  return {
    dryRun,
    backupId: backupInfo?.backupId || null,
    backupDir: backupInfo?.backupDir || null,
    dbResult,
    newFileStats,
    updFileStats,
    extrasReport,
  };
}

/**
 * Simple import session cache manager (used by Web UI to stage extracted upload working directories)
 */
export class ImportSessionStore {
  constructor() {
    this.sessions = new Map();
  }

  create(inspection) {
    const sessionId = `imp_${crypto.randomBytes(8).toString("hex")}`;
    this.sessions.set(sessionId, {
      sessionId,
      createdAt: Date.now(),
      workDir: inspection.workDir,
      isTemp: inspection.isTemp,
    });
    return sessionId;
  }

  get(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  cleanup(sessionId) {
    const s = this.sessions.get(sessionId);
    if (!s) return;
    if (s.isTemp) {
      removePathSafe(s.workDir);
    }
    this.sessions.delete(sessionId);
  }

  cleanupAll() {
    for (const id of [...this.sessions.keys()]) {
      this.cleanup(id);
    }
  }
}
