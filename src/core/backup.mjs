import fs from "node:fs";
import path from "node:path";
import {
  formatTimestamp,
  getDirStats,
  isValidConversationId,
  listFilesRecursive,
  removePathSafe,
  safeResolveInside,
} from "./paths.mjs";
import { assertCanWrite } from "./process-guard.mjs";
import { locateMcpConfigPath } from "./memory-config.mjs";
import { t } from "./i18n.mjs";

function isValidBackupId(backupId) {
  return typeof backupId === "string" && /^_merge_backup_[a-zA-Z0-9_-]{6,64}$/.test(backupId);
}

/**
 * Create an automatic pre-merge backup (index DB, cache, and old files of same-ID conversations to be overwritten)
 */
export function createMergeBackup(paths, options = {}) {
  const { overwrittenConversationIds = [] } = options;
  let backupId = `_merge_backup_${formatTimestamp()}`;
  let backupDir = path.join(paths.agyDir, backupId);
  let suffix = 1;
  while (fs.existsSync(backupDir)) {
    backupId = `_merge_backup_${formatTimestamp()}_${suffix++}`;
    backupDir = path.join(paths.agyDir, backupId);
  }

  fs.mkdirSync(backupDir, { recursive: true });

  for (const file of [
    "conversation_summaries.db",
    "conversation_summaries.db-wal",
    "conversation_summaries.db-shm",
    "agyhub_summaries_proto.pb",
  ]) {
    const p = path.join(paths.agyDir, file);
    if (fs.existsSync(p)) {
      fs.copyFileSync(p, path.join(backupDir, file));
    }
  }

  // Back up old conversation files about to be overwritten by same-ID updates
  const validIds = (overwrittenConversationIds || []).filter(isValidConversationId);
  if (validIds.length > 0) {
    const ovRoot = path.join(backupDir, "overwritten_conversations");
    for (const id of validIds) {
      const convDb = path.join(paths.conversationsDir, `${id}.db`);
      if (fs.existsSync(convDb)) {
        const dst = path.join(ovRoot, "conversations", `${id}.db`);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(convDb, dst);
      }
      const brainDir = path.join(paths.brainDir, id);
      if (fs.existsSync(brainDir)) {
        const dst = path.join(ovRoot, "brain", id);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.cpSync(brainDir, dst, { recursive: true });
      }
      const anno = path.join(paths.annotationsDir, `${id}.pbtxt`);
      if (fs.existsSync(anno)) {
        const dst = path.join(ovRoot, "annotations", `${id}.pbtxt`);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(anno, dst);
      }
    }
  }

  return { backupId, backupDir };
}

export function listBackups(paths) {
  if (!fs.existsSync(paths.agyDir)) return [];
  const entries = fs.readdirSync(paths.agyDir, { withFileTypes: true });
  const list = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidBackupId(entry.name)) continue;
    const backupDir = path.join(paths.agyDir, entry.name);
    const reportPath = path.join(backupDir, "merge_report.json");
    let report = null;
    if (fs.existsSync(reportPath)) {
      try {
        report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      } catch {
        report = null;
      }
    }
    const stats = getDirStats(backupDir);
    list.push({
      backupId: entry.name,
      createdAt: report?.mergedAt || fs.statSync(backupDir).mtime.toISOString(),
      hasSummariesDb: fs.existsSync(path.join(backupDir, "conversation_summaries.db")),
      hasOverwrittenConversations: fs.existsSync(path.join(backupDir, "overwritten_conversations")),
      hasExtrasBackup: fs.existsSync(path.join(backupDir, "extras_backup")),
      totalBytes: stats.bytes,
      report,
    });
  }
  list.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  return list;
}

/**
 * One-click rollback to a specified backup (restores index DB, overwritten conversation files, and affected configs)
 */
export function rollbackBackup(paths, backupId, options = {}) {
  assertCanWrite(options);
  if (!isValidBackupId(backupId)) {
    throw new Error(t("core.invalidBackupId"));
  }
  const backupDir = safeResolveInside(paths.agyDir, backupId);
  if (!fs.existsSync(backupDir)) {
    throw new Error(t("core.backupDirNotFound", { id: backupId }));
  }
  const backupDb = path.join(backupDir, "conversation_summaries.db");
  if (!fs.existsSync(backupDb)) {
    throw new Error(t("core.backupMissingDb", { id: backupId }));
  }

  // 1) Restore index DB and clean up any leftover WAL/SHM files
  removePathSafe(path.join(paths.agyDir, "conversation_summaries.db-wal"));
  removePathSafe(path.join(paths.agyDir, "conversation_summaries.db-shm"));
  fs.copyFileSync(backupDb, paths.summariesDb);
  for (const extra of ["conversation_summaries.db-wal", "conversation_summaries.db-shm"]) {
    const src = path.join(backupDir, extra);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(paths.agyDir, extra));
    }
  }
  removePathSafe(paths.protoCachePath);

  // 2) Restore old files of overwritten conversations
  const ovRoot = path.join(backupDir, "overwritten_conversations");
  let restoredConversations = 0;
  if (fs.existsSync(ovRoot)) {
    const convDir = path.join(ovRoot, "conversations");
    if (fs.existsSync(convDir)) {
      for (const f of fs.readdirSync(convDir)) {
        fs.mkdirSync(paths.conversationsDir, { recursive: true });
        fs.copyFileSync(path.join(convDir, f), path.join(paths.conversationsDir, f));
        restoredConversations += 1;
      }
    }
    const brainRoot = path.join(ovRoot, "brain");
    if (fs.existsSync(brainRoot)) {
      for (const id of fs.readdirSync(brainRoot)) {
        if (!isValidConversationId(id)) continue;
        const dst = path.join(paths.brainDir, id);
        removePathSafe(dst);
        fs.cpSync(path.join(brainRoot, id), dst, { recursive: true });
      }
    }
    const annoDir = path.join(ovRoot, "annotations");
    if (fs.existsSync(annoDir)) {
      for (const f of fs.readdirSync(annoDir)) {
        fs.mkdirSync(paths.annotationsDir, { recursive: true });
        fs.copyFileSync(path.join(annoDir, f), path.join(paths.annotationsDir, f));
      }
    }
  }

  // 3) Restore extended-layer config backup
  const extrasBackup = path.join(backupDir, "extras_backup");
  let restoredExtras = 0;
  if (fs.existsSync(extrasBackup)) {
    const files = listFilesRecursive(extrasBackup);
    for (const f of files) {
      let dst = null;
      if (f.relPath === "GEMINI.md") {
        dst = paths.geminiMdPath;
      } else if (f.relPath === "mcp_config.json") {
        dst = locateMcpConfigPath(paths);
      } else if (f.relPath === "config.json") {
        dst = paths.configJsonPath;
      } else if (f.relPath === "browserAllowlist.txt") {
        dst = paths.browserAllowlistPath;
      } else if (f.relPath.startsWith("knowledge/")) {
        dst = safeResolveInside(paths.knowledgeDir, f.relPath.slice("knowledge/".length));
      } else if (f.relPath.startsWith("rules/")) {
        dst = safeResolveInside(paths.rulesDir, f.relPath.slice("rules/".length));
      } else if (f.relPath.startsWith("skills/")) {
        dst = safeResolveInside(paths.skillsDir, f.relPath.slice("skills/".length));
      }
      if (dst) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(f.fullPath, dst);
        restoredExtras += 1;
      }
    }
  }

  return {
    backupId,
    restoredSummariesDb: true,
    restoredConversations,
    restoredExtras,
  };
}

export function deleteBackup(paths, backupId) {
  if (!isValidBackupId(backupId)) {
    throw new Error(t("core.invalidBackupId"));
  }
  const backupDir = safeResolveInside(paths.agyDir, backupId);
  if (!fs.existsSync(backupDir)) {
    throw new Error(t("core.backupDirNotFound", { id: backupId }));
  }
  const bytes = getDirStats(backupDir).bytes;
  removePathSafe(backupDir);
  return { backupId, freedBytes: bytes };
}
