import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  formatTimestamp,
  getDirStats,
  isValidConversationId,
  movePathSafe,
  removePathSafe,
  safeResolveInside,
} from "./paths.mjs";
import { assertCanWrite } from "./process-guard.mjs";
import { t } from "./i18n.mjs";
import {
  expandWithDescendants,
  exportSelectedSummariesDb,
  mergeSummariesDb,
  readSummariesBrief,
  tableExists,
} from "./db.mjs";

function isValidTrashId(trashId) {
  return typeof trashId === "string" && /^trash_[a-zA-Z0-9_-]{4,80}$/.test(trashId);
}

/**
 * Safely move selected conversations (automatically including all child conversations) into the trash
 */
export function moveConversationsToTrash(paths, selectedIds, options = {}) {
  assertCanWrite(options);
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) {
    throw new Error(t("core.noConversationsSelected"));
  }
  if (!fs.existsSync(paths.summariesDb)) {
    throw new Error(t("core.summariesDbNotFound", { path: paths.summariesDb }));
  }

  const expandedIds = expandWithDescendants(paths.summariesDb, selectedIds).filter(isValidConversationId);
  if (expandedIds.length === 0) {
    throw new Error(t("core.noValidConversationIds"));
  }

  const trashId = `trash_${formatTimestamp()}_${crypto.randomBytes(3).toString("hex")}`;
  const itemDir = safeResolveInside(paths.trashDir, trashId);
  fs.mkdirSync(itemDir, { recursive: true });

  const snapshotDbPath = path.join(itemDir, "snapshot.db");
  const actualIds = exportSelectedSummariesDb(paths.summariesDb, snapshotDbPath, expandedIds);
  if (actualIds.length === 0) {
    removePathSafe(itemDir);
    throw new Error(t("core.selectedConversationsNotFound"));
  }

  const briefList = readSummariesBrief(snapshotDbPath);

  // Delete records from the main index DB in a single transaction
  const db = new DatabaseSync(paths.summariesDb);
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("CREATE TEMP TABLE _del_ids (conversation_id TEXT PRIMARY KEY)");
    const ins = db.prepare("INSERT OR IGNORE INTO _del_ids (conversation_id) VALUES (?)");
    for (const id of actualIds) ins.run(id);

    if (tableExists(db, "main", "conversations_fts")) {
      db.exec(
        "DELETE FROM conversations_fts WHERE conversation_id IN (SELECT conversation_id FROM _del_ids)"
      );
    }
    db.exec(
      "DELETE FROM conversation_summaries WHERE conversation_id IN (SELECT conversation_id FROM _del_ids)"
    );
    if (tableExists(db, "main", "conversation_parents")) {
      db.exec(
        "DELETE FROM conversation_parents WHERE conversation_id IN (SELECT conversation_id FROM _del_ids)"
      );
    }
    db.exec("DROP TABLE _del_ids");
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    removePathSafe(itemDir);
    throw err;
  } finally {
    db.close();
  }

  // Move associated files into trash
  const filesRoot = path.join(itemDir, "files");
  for (const id of actualIds) {
    for (const ext of [".db", ".db-wal", ".db-shm", ".db-journal"]) {
      const src = path.join(paths.conversationsDir, `${id}${ext}`);
      if (fs.existsSync(src)) {
        movePathSafe(src, path.join(filesRoot, "conversations", `${id}${ext}`));
      }
    }
    const brainSrc = path.join(paths.brainDir, id);
    if (fs.existsSync(brainSrc)) {
      movePathSafe(brainSrc, path.join(filesRoot, "brain", id));
    }
    const annoSrc = path.join(paths.annotationsDir, `${id}.pbtxt`);
    if (fs.existsSync(annoSrc)) {
      movePathSafe(annoSrc, path.join(filesRoot, "annotations", `${id}.pbtxt`));
    }
  }

  // Clear sidebar cache
  removePathSafe(paths.protoCachePath);

  const stats = getDirStats(itemDir);
  const meta = {
    trashId,
    deletedAt: new Date().toISOString(),
    conversationIds: actualIds,
    count: actualIds.length,
    totalBytes: stats.bytes,
    items: briefList.map((b) => ({
      conversation_id: b.conversation_id,
      title: b.title,
      step_count: b.step_count,
      last_modified_time: b.last_modified_time,
      displayPath: b.displayPath,
    })),
  };
  fs.writeFileSync(path.join(itemDir, "trash_meta.json"), JSON.stringify(meta, null, 2), "utf8");
  return meta;
}

export function listTrashItems(paths) {
  if (!fs.existsSync(paths.trashDir)) return [];
  const entries = fs.readdirSync(paths.trashDir, { withFileTypes: true });
  const list = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isValidTrashId(entry.name)) continue;
    const itemDir = path.join(paths.trashDir, entry.name);
    const metaPath = path.join(itemDir, "trash_meta.json");
    let meta = null;
    if (fs.existsSync(metaPath)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
      } catch {
        meta = null;
      }
    }
    const stats = getDirStats(itemDir);
    list.push({
      trashId: entry.name,
      deletedAt: meta?.deletedAt || fs.statSync(itemDir).mtime.toISOString(),
      count: meta?.count ?? meta?.conversationIds?.length ?? 0,
      conversationIds: meta?.conversationIds || [],
      items: meta?.items || [],
      totalBytes: stats.bytes,
    });
  }
  list.sort((a, b) => Date.parse(b.deletedAt) - Date.parse(a.deletedAt));
  return list;
}

/**
 * One-click restore of a trash item (losslessly writes back all 3 tables including BLOBs + restores files)
 */
export function restoreTrashItem(paths, trashId, options = {}) {
  assertCanWrite(options);
  if (!isValidTrashId(trashId)) {
    throw new Error(t("core.invalidTrashId"));
  }
  const itemDir = safeResolveInside(paths.trashDir, trashId);
  if (!fs.existsSync(itemDir)) {
    throw new Error(t("core.trashEntryNotFound", { id: trashId }));
  }
  const snapshotDbPath = path.join(itemDir, "snapshot.db");
  if (!fs.existsSync(snapshotDbPath)) {
    throw new Error(t("core.trashSnapshotCorrupted", { id: trashId }));
  }

  const metaPath = path.join(itemDir, "trash_meta.json");
  const meta = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : null;
  const ids = meta?.conversationIds || readSummariesBrief(snapshotDbPath).map((b) => b.conversation_id);

  // 1) Write back to database (insert/restore)
  const mergeRes = mergeSummariesDb({
    dstDbPath: paths.summariesDb,
    srcDbPath: snapshotDbPath,
    selectedNewIds: ids,
    selectedUpdateIds: [],
  });

  // 2) Restore files
  const filesRoot = path.join(itemDir, "files");
  for (const id of ids) {
    if (!isValidConversationId(id)) continue;
    for (const ext of [".db", ".db-wal", ".db-shm", ".db-journal"]) {
      const src = path.join(filesRoot, "conversations", `${id}${ext}`);
      if (fs.existsSync(src)) {
        movePathSafe(src, path.join(paths.conversationsDir, `${id}${ext}`));
      }
    }
    const brainSrc = path.join(filesRoot, "brain", id);
    if (fs.existsSync(brainSrc)) {
      movePathSafe(brainSrc, path.join(paths.brainDir, id));
    }
    const annoSrc = path.join(filesRoot, "annotations", `${id}.pbtxt`);
    if (fs.existsSync(annoSrc)) {
      movePathSafe(annoSrc, path.join(paths.annotationsDir, `${id}.pbtxt`));
    }
  }

  // 3) Clear sidebar cache & remove this trash directory
  removePathSafe(paths.protoCachePath);
  removePathSafe(itemDir);

  return {
    trashId,
    restoredCount: mergeRes.sumInserted,
    conversationIds: ids,
  };
}

export function purgeTrashItem(paths, trashId) {
  if (!isValidTrashId(trashId)) {
    throw new Error(t("core.invalidTrashId"));
  }
  const itemDir = safeResolveInside(paths.trashDir, trashId);
  if (!fs.existsSync(itemDir)) {
    throw new Error(t("core.trashEntryNotFound", { id: trashId }));
  }
  const bytes = getDirStats(itemDir).bytes;
  removePathSafe(itemDir);
  return { trashId, freedBytes: bytes };
}

export function emptyTrash(paths) {
  const items = listTrashItems(paths);
  let freedBytes = 0;
  for (const item of items) {
    freedBytes += item.totalBytes;
    removePathSafe(safeResolveInside(paths.trashDir, item.trashId));
  }
  return { purgedCount: items.length, freedBytes };
}
