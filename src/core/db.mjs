import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getDirStats, isValidConversationId } from "./paths.mjs";
import { extractFolderName, loadProjectsMap, parseWorkspaceUris, uriToDisplayPath } from "./workspace.mjs";
import { t } from "./i18n.mjs";

export function tableExists(db, schema, table) {
  const row = db
    .prepare(`SELECT 1 FROM "${schema}".sqlite_master WHERE type = 'table' AND name = ?`)
    .get(table);
  return Boolean(row);
}

export function getCommonColumns(db, table) {
  const mainCols = db
    .prepare(`PRAGMA main.table_info("${table}")`)
    .all()
    .map((c) => c.name);
  const srcCols = db
    .prepare(`PRAGMA src.table_info("${table}")`)
    .all()
    .map((c) => c.name);
  const srcSet = new Set(srcCols);
  return mainCols.filter((c) => srcSet.has(c));
}

export function getConversationDiskSize(paths, id) {
  if (!isValidConversationId(id)) return 0;
  let total = 0;
  const convDb = path.join(paths.conversationsDir, `${id}.db`);
  if (fs.existsSync(convDb)) {
    try {
      total += fs.statSync(convDb).size;
    } catch {
      // ignore
    }
  }
  const brainDir = path.join(paths.brainDir, id);
  if (fs.existsSync(brainDir)) {
    total += getDirStats(brainDir).bytes;
  }
  const annoFile = path.join(paths.annotationsDir, `${id}.pbtxt`);
  if (fs.existsSync(annoFile)) {
    try {
      total += fs.statSync(annoFile).size;
    } catch {
      // ignore
    }
  }
  return total;
}

/**
 * Build parent-child relationship maps (combining parent_conversation_id column and conversation_parents table)
 */
export function readParentChildGraph(db) {
  const parentOf = new Map(); // childId -> parentId
  const childrenOf = new Map(); // parentId -> Set<childId>

  const addEdge = (childId, parentId) => {
    if (!childId || !parentId || childId === parentId) return;
    parentOf.set(childId, parentId);
    if (!childrenOf.has(parentId)) childrenOf.set(parentId, new Set());
    childrenOf.get(parentId).add(childId);
  };

  const sumRows = db
    .prepare(
      `SELECT conversation_id, parent_conversation_id
       FROM conversation_summaries
       WHERE parent_conversation_id IS NOT NULL AND parent_conversation_id != ''`
    )
    .all();
  for (const r of sumRows) {
    addEdge(r.conversation_id, r.parent_conversation_id);
  }

  if (tableExists(db, "main", "conversation_parents")) {
    const parRows = db.prepare("SELECT conversation_id, parent_id FROM conversation_parents").all();
    for (const r of parRows) {
      addEdge(r.conversation_id, r.parent_id);
    }
  }

  return { parentOf, childrenOf };
}

/**
 * Expand selected conversation IDs to include all descendant child conversations, avoiding orphan records
 */
export function expandWithDescendants(summariesDbPath, selectedIds) {
  if (!Array.isArray(selectedIds) || selectedIds.length === 0) return [];
  if (!fs.existsSync(summariesDbPath)) return [...new Set(selectedIds)];

  const db = new DatabaseSync(summariesDbPath, { readOnly: true });
  try {
    const { childrenOf } = readParentChildGraph(db);
    const result = new Set();
    const queue = [];

    for (const id of selectedIds) {
      if (isValidConversationId(id) && !result.has(id)) {
        result.add(id);
        queue.push(id);
      }
    }

    while (queue.length > 0) {
      const cur = queue.shift();
      const children = childrenOf.get(cur);
      if (!children) continue;
      for (const childId of children) {
        if (!result.has(childId)) {
          result.add(childId);
          queue.push(childId);
        }
      }
    }

    return [...result];
  } finally {
    db.close();
  }
}

function parseDateMs(val) {
  if (!val) return 0;
  if (typeof val === "number") return val;
  const ms = Date.parse(String(val));
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Build a safe FTS5 search query
 */
function buildFtsQuery(raw) {
  const tokens = String(raw)
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replace(/"/g, '""')}"*`);
  return tokens.join(" AND ");
}

/**
 * Query local conversation history list (supports FTS search, workspace filter, date filter, sorting, parent-child structure, and size stats)
 */
export function listConversations(paths, options = {}) {
  const {
    search = "",
    workspace = "",
    dateFrom = "",
    dateTo = "",
    sortBy = "last_modified_time",
    sortDir = "desc",
    includeSize = true,
  } = options;

  if (!fs.existsSync(paths.summariesDb)) {
    return { total: 0, filtered: 0, items: [], workspaces: [] };
  }

  const projectsMap = loadProjectsMap(paths.projectsDir);
  const db = new DatabaseSync(paths.summariesDb, { readOnly: true });
  try {
    const { parentOf, childrenOf } = readParentChildGraph(db);
    const allRows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, status, source, project_id, agent_name,
                parent_conversation_id, nesting_depth, last_user_input_time
         FROM conversation_summaries`
      )
      .all();

    let matchedIdSet = null;
    const trimmedSearch = String(search || "").trim();
    if (trimmedSearch) {
      matchedIdSet = new Set();
      let ftsSucceeded = false;
      if (tableExists(db, "main", "conversations_fts")) {
        try {
          const ftsQuery = buildFtsQuery(trimmedSearch);
          if (ftsQuery) {
            const ftsRows = db
              .prepare("SELECT DISTINCT conversation_id FROM conversations_fts WHERE conversations_fts MATCH ?")
              .all(ftsQuery);
            for (const r of ftsRows) matchedIdSet.add(r.conversation_id);
            ftsSucceeded = true;
          }
        } catch {
          ftsSucceeded = false;
        }
      }
      // Also supplement with title/preview/ID substring matching (ensures short CJK terms or ID searches still match)
      const lower = trimmedSearch.toLowerCase();
      for (const r of allRows) {
        if (
          (r.title && r.title.toLowerCase().includes(lower)) ||
          (r.preview && r.preview.toLowerCase().includes(lower)) ||
          r.conversation_id.toLowerCase().includes(lower)
        ) {
          matchedIdSet.add(r.conversation_id);
        }
      }
      if (!ftsSucceeded && matchedIdSet.size === 0) {
        // already checked title/preview/id
      }
      // If a child conversation matches the search, also include its ancestors for tree display
      for (const id of [...matchedIdSet]) {
        let p = parentOf.get(id);
        while (p) {
          matchedIdSet.add(p);
          p = parentOf.get(p);
        }
      }
    }

    const fromMs = dateFrom ? parseDateMs(dateFrom) : 0;
    const toMs = dateTo ? parseDateMs(dateTo) + 86399999 : 0;

    const wsMap = new Map();
    const enriched = [];

    for (const r of allRows) {
      const uris = parseWorkspaceUris(r.workspace_uris);
      const displayPath = uris.length > 0 ? uriToDisplayPath(uris[0]) : "";
      const folderName = extractFolderName(r.workspace_uris);
      const proj = r.project_id ? projectsMap.get(r.project_id) : null;
      const projectName = proj?.name || folderName || t("core.uncategorized");

      if (r.workspace_uris && r.workspace_uris !== "[]") {
        const wsKey = `${r.workspace_uris}\0${r.project_id || ""}`;
        if (!wsMap.has(wsKey)) {
          wsMap.set(wsKey, {
            key: wsKey,
            workspace_uris: r.workspace_uris,
            project_id: r.project_id || "",
            projectName,
            displayPath,
            folderName,
            count: 0,
          });
        }
        wsMap.get(wsKey).count += 1;
      }

      const parentId = parentOf.get(r.conversation_id) || r.parent_conversation_id || "";
      const children = childrenOf.get(r.conversation_id) ? [...childrenOf.get(r.conversation_id)] : [];
      const sizeBytes = includeSize ? getConversationDiskSize(paths, r.conversation_id) : 0;
      const hasTranscript = fs.existsSync(
        path.join(paths.brainDir, r.conversation_id, ".system_generated", "logs", "transcript.jsonl")
      );

      enriched.push({
        conversation_id: r.conversation_id,
        title: r.title || t("core.untitledConversation"),
        preview: r.preview || "",
        step_count: r.step_count || 0,
        last_modified_time: r.last_modified_time,
        last_modified_ms: parseDateMs(r.last_modified_time),
        last_user_input_time: r.last_user_input_time,
        workspace_uris: r.workspace_uris || "",
        project_id: r.project_id || "",
        projectName,
        displayPath,
        folderName,
        status: r.status || "",
        agent_name: r.agent_name || "",
        parent_id: parentId,
        nesting_depth: r.nesting_depth || 0,
        children_ids: children,
        child_count: children.length,
        size_bytes: sizeBytes,
        has_transcript: hasTranscript,
      });
    }

    let filtered = enriched;
    if (matchedIdSet) {
      filtered = filtered.filter((item) => matchedIdSet.has(item.conversation_id));
    }
    if (workspace) {
      filtered = filtered.filter(
        (item) =>
          item.workspace_uris === workspace ||
          item.project_id === workspace ||
          `${item.workspace_uris}\0${item.project_id}` === workspace
      );
    }
    if (fromMs) {
      filtered = filtered.filter((item) => item.last_modified_ms >= fromMs);
    }
    if (toMs) {
      filtered = filtered.filter((item) => item.last_modified_ms <= toMs);
    }

    const dir = sortDir === "asc" ? 1 : -1;
    filtered.sort((a, b) => {
      if (sortBy === "step_count") return (a.step_count - b.step_count) * dir;
      if (sortBy === "size") return (a.size_bytes - b.size_bytes) * dir;
      return (a.last_modified_ms - b.last_modified_ms) * dir;
    });

    const workspaces = [...wsMap.values()].sort((a, b) => b.count - a.count);
    return {
      total: allRows.length,
      filtered: filtered.length,
      items: filtered,
      workspaces,
    };
  } finally {
    db.close();
  }
}

/**
 * Read brief summary records from a summaries.db file (for diffing or manifest export)
 */
export function readSummariesBrief(dbPath, pathsForSize = null) {
  if (!fs.existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const { parentOf, childrenOf } = readParentChildGraph(db);
    const rows = db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, last_modified_time,
                workspace_uris, project_id, parent_conversation_id, nesting_depth
         FROM conversation_summaries
         ORDER BY last_modified_time DESC`
      )
      .all();
    return rows.map((r) => ({
      conversation_id: r.conversation_id,
      title: r.title || t("core.untitledConversation"),
      preview: r.preview || "",
      step_count: r.step_count || 0,
      last_modified_time: r.last_modified_time,
      last_modified_ms: parseDateMs(r.last_modified_time),
      workspace_uris: r.workspace_uris || "",
      project_id: r.project_id || "",
      displayPath: uriToDisplayPath(parseWorkspaceUris(r.workspace_uris)[0] || ""),
      folderName: extractFolderName(r.workspace_uris),
      parent_id: parentOf.get(r.conversation_id) || r.parent_conversation_id || "",
      children_ids: childrenOf.get(r.conversation_id) ? [...childrenOf.get(r.conversation_id)] : [],
      size_bytes: pathsForSize ? getConversationDiskSize(pathsForSize, r.conversation_id) : 0,
    }));
  } finally {
    db.close();
  }
}

/**
 * Export a clean conversation_summaries.db (supports full export or only selectedIds)
 * Uses VACUUM INTO to guarantee 100% identical schema, FTS5 config, indexes, and BLOBs
 */
export function exportSelectedSummariesDb(srcDbPath, outDbPath, selectedIds = null) {
  if (!fs.existsSync(srcDbPath)) {
    throw new Error(t("core.sourceSummariesDbNotFound", { path: srcDbPath }));
  }
  fs.mkdirSync(path.dirname(outDbPath), { recursive: true });
  if (fs.existsSync(outDbPath)) {
    fs.unlinkSync(outDbPath);
  }

  const srcDb = new DatabaseSync(srcDbPath, { readOnly: true });
  try {
    srcDb.exec(`VACUUM INTO '${outDbPath.replace(/'/g, "''")}'`);
  } finally {
    srcDb.close();
  }

  if (Array.isArray(selectedIds)) {
    const keepIds = expandWithDescendants(outDbPath, selectedIds);
    const outDb = new DatabaseSync(outDbPath);
    try {
      outDb.exec("BEGIN IMMEDIATE");
      outDb.exec("CREATE TEMP TABLE _keep_ids (conversation_id TEXT PRIMARY KEY)");
      const ins = outDb.prepare("INSERT OR IGNORE INTO _keep_ids (conversation_id) VALUES (?)");
      for (const id of keepIds) {
        ins.run(id);
      }

      if (tableExists(outDb, "main", "conversations_fts")) {
        outDb.exec(
          "DELETE FROM conversations_fts WHERE conversation_id NOT IN (SELECT conversation_id FROM _keep_ids)"
        );
      }
      outDb.exec(
        "DELETE FROM conversation_summaries WHERE conversation_id NOT IN (SELECT conversation_id FROM _keep_ids)"
      );
      if (tableExists(outDb, "main", "conversation_parents")) {
        outDb.exec(
          "DELETE FROM conversation_parents WHERE conversation_id NOT IN (SELECT conversation_id FROM _keep_ids)"
        );
      }
      outDb.exec("DROP TABLE _keep_ids");
      outDb.exec("COMMIT");
      outDb.exec("VACUUM");
    } catch (err) {
      try {
        outDb.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw err;
    } finally {
      outDb.close();
    }
    return keepIds;
  }

  const countDb = new DatabaseSync(outDbPath, { readOnly: true });
  try {
    return countDb
      .prepare("SELECT conversation_id FROM conversation_summaries")
      .all()
      .map((r) => r.conversation_id);
  } finally {
    countDb.close();
  }
}

/**
 * Compare conversation differences between local and source (import bundle or remote)
 * Returns status for each conversation: only_source | source_newer | local_newer | identical | only_local
 */
export function diffConversationLists(localItems, sourceItems) {
  const localMap = new Map(localItems.map((item) => [item.conversation_id, item]));
  const sourceMap = new Map(sourceItems.map((item) => [item.conversation_id, item]));

  const onlySource = [];
  const sourceNewer = [];
  const localNewer = [];
  const identical = [];
  const onlyLocal = [];

  for (const src of sourceItems) {
    const loc = localMap.get(src.conversation_id);
    if (!loc) {
      onlySource.push({ status: "only_source", source: src, local: null });
    } else {
      const srcMs = src.last_modified_ms ?? parseDateMs(src.last_modified_time);
      const locMs = loc.last_modified_ms ?? parseDateMs(loc.last_modified_time);
      const srcSteps = src.step_count || 0;
      const locSteps = loc.step_count || 0;

      if (srcMs > locMs || (srcMs === locMs && srcSteps > locSteps)) {
        sourceNewer.push({ status: "source_newer", source: src, local: loc });
      } else if (locMs > srcMs || (locMs === srcMs && locSteps > srcSteps)) {
        localNewer.push({ status: "local_newer", source: src, local: loc });
      } else {
        identical.push({ status: "identical", source: src, local: loc });
      }
    }
  }

  for (const loc of localItems) {
    if (!sourceMap.has(loc.conversation_id)) {
      onlyLocal.push({ status: "only_local", source: null, local: loc });
    }
  }

  return {
    onlySource,
    sourceNewer,
    localNewer,
    identical,
    onlyLocal,
    summary: {
      localTotal: localItems.length,
      sourceTotal: sourceItems.length,
      onlySourceCount: onlySource.length,
      sourceNewerCount: sourceNewer.length,
      localNewerCount: localNewer.length,
      identicalCount: identical.length,
      onlyLocalCount: onlyLocal.length,
    },
  };
}

/**
 * Merge source index DB into target index DB within a single SQLite transaction
 * - selectedNewIds: null for all new IDs; array to merge only the specified new IDs
 * - selectedUpdateIds: array of same-ID conversations explicitly selected for update (deletes old FTS first, then replaces main/FTS/parents tables)
 * - workspaceRemap: Map<`${oldUri}\0${oldProj}`, { workspace_uris, project_id }> or plain object
 */
export function mergeSummariesDb({
  dstDbPath,
  srcDbPath,
  selectedNewIds = null,
  selectedUpdateIds = [],
  workspaceRemap = null,
}) {
  const db = new DatabaseSync(dstDbPath);
  let sumInserted = 0;
  let sumUpdated = 0;
  let ftsInserted = 0;
  let parInserted = 0;
  let remappedRows = 0;

  try {
    db.exec(`ATTACH DATABASE '${srcDbPath.replace(/'/g, "''")}' AS src`);
    db.exec("BEGIN IMMEDIATE");

    const existingRows = db.prepare("SELECT conversation_id FROM main.conversation_summaries").all();
    const existingSet = new Set(existingRows.map((r) => r.conversation_id));

    const srcRows = db.prepare("SELECT conversation_id FROM src.conversation_summaries").all();
    const srcSet = new Set(srcRows.map((r) => r.conversation_id));

    // Compute actual set of IDs to insert
    let newIds;
    if (Array.isArray(selectedNewIds)) {
      newIds = selectedNewIds.filter((id) => srcSet.has(id) && !existingSet.has(id));
    } else {
      newIds = [...srcSet].filter((id) => !existingSet.has(id));
    }

    // Compute actual set of same-ID entries to overwrite/update
    const updateIds = (selectedUpdateIds || []).filter((id) => srcSet.has(id) && existingSet.has(id));

    db.exec("CREATE TEMP TABLE _new_ids (conversation_id TEXT PRIMARY KEY)");
    const insNew = db.prepare("INSERT OR IGNORE INTO _new_ids (conversation_id) VALUES (?)");
    for (const id of newIds) insNew.run(id);

    db.exec("CREATE TEMP TABLE _upd_ids (conversation_id TEXT PRIMARY KEY)");
    const insUpd = db.prepare("INSERT OR IGNORE INTO _upd_ids (conversation_id) VALUES (?)");
    for (const id of updateIds) insUpd.run(id);

    const hasFts =
      tableExists(db, "main", "conversations_fts") && tableExists(db, "src", "conversations_fts");
    const hasParents =
      tableExists(db, "main", "conversation_parents") && tableExists(db, "src", "conversation_parents");

    const sumCols = getCommonColumns(db, "conversation_summaries");
    const sumColList = sumCols.map((c) => `"${c}"`).join(", ");

    // 1) New conversations: FTS first, then summaries, then parents
    if (newIds.length > 0) {
      if (hasFts) {
        const ftsCols = getCommonColumns(db, "conversations_fts");
        if (ftsCols.length > 0) {
          const ftsColList = ftsCols.map((c) => `"${c}"`).join(", ");
          const r = db
            .prepare(
              `INSERT INTO main.conversations_fts (${ftsColList})
               SELECT ${ftsColList}
               FROM src.conversations_fts
               WHERE conversation_id IN (SELECT conversation_id FROM _new_ids)`
            )
            .run();
          ftsInserted += r.changes;
        }
      }

      const sumRes = db
        .prepare(
          `INSERT OR IGNORE INTO main.conversation_summaries (${sumColList})
           SELECT ${sumColList}
           FROM src.conversation_summaries
           WHERE conversation_id IN (SELECT conversation_id FROM _new_ids)`
        )
        .run();
      sumInserted += sumRes.changes;

      if (hasParents) {
        const parRes = db
          .prepare(
            `INSERT OR IGNORE INTO main.conversation_parents (conversation_id, parent_id)
             SELECT conversation_id, parent_id
             FROM src.conversation_parents
             WHERE conversation_id IN (SELECT conversation_id FROM _new_ids)`
          )
          .run();
        parInserted += parRes.changes;
      }
    }

    // 2) Same-ID updates: delete old FTS & parents first, then INSERT OR REPLACE summaries, then insert new FTS & parents
    if (updateIds.length > 0) {
      if (hasFts) {
        db.exec(
          "DELETE FROM main.conversations_fts WHERE conversation_id IN (SELECT conversation_id FROM _upd_ids)"
        );
      }
      if (hasParents) {
        db.exec(
          "DELETE FROM main.conversation_parents WHERE conversation_id IN (SELECT conversation_id FROM _upd_ids)"
        );
      }

      const updRes = db
        .prepare(
          `INSERT OR REPLACE INTO main.conversation_summaries (${sumColList})
           SELECT ${sumColList}
           FROM src.conversation_summaries
           WHERE conversation_id IN (SELECT conversation_id FROM _upd_ids)`
        )
        .run();
      sumUpdated += updRes.changes;

      if (hasFts) {
        const ftsCols = getCommonColumns(db, "conversations_fts");
        if (ftsCols.length > 0) {
          const ftsColList = ftsCols.map((c) => `"${c}"`).join(", ");
          const r = db
            .prepare(
              `INSERT INTO main.conversations_fts (${ftsColList})
               SELECT ${ftsColList}
               FROM src.conversations_fts
               WHERE conversation_id IN (SELECT conversation_id FROM _upd_ids)`
            )
            .run();
          ftsInserted += r.changes;
        }
      }

      if (hasParents) {
        const parRes = db
          .prepare(
            `INSERT OR REPLACE INTO main.conversation_parents (conversation_id, parent_id)
             SELECT conversation_id, parent_id
             FROM src.conversation_parents
             WHERE conversation_id IN (SELECT conversation_id FROM _upd_ids)`
          )
          .run();
        parInserted += parRes.changes;
      }
    }

    // 3) Apply workspace remapping (only affects IDs newly inserted or updated in this run)
    const remapEntries =
      workspaceRemap instanceof Map
        ? [...workspaceRemap.entries()]
        : workspaceRemap && typeof workspaceRemap === "object"
          ? Object.entries(workspaceRemap)
          : [];

    const affectedIds = [...newIds, ...updateIds];
    if (remapEntries.length > 0 && affectedIds.length > 0) {
      const updateStmt = db.prepare(
        `UPDATE main.conversation_summaries
         SET workspace_uris = ?, project_id = ?
         WHERE conversation_id = ? AND workspace_uris = ? AND project_id = ?`
      );
      for (const [key, target] of remapEntries) {
        if (!target || !target.workspace_uris) continue;
        const [oldUri, oldProj = ""] = key.split("\0");
        for (const id of affectedIds) {
          const r = updateStmt.run(
            target.workspace_uris,
            target.project_id ?? "",
            id,
            oldUri,
            oldProj
          );
          remappedRows += r.changes;
        }
      }
    }

    db.exec("DROP TABLE _new_ids");
    db.exec("DROP TABLE _upd_ids");
    db.exec("COMMIT");

    return {
      newIds,
      updateIds,
      sumInserted,
      sumUpdated,
      ftsInserted,
      parInserted,
      remappedRows,
    };
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore
    }
    throw err;
  } finally {
    try {
      db.exec("DETACH DATABASE src");
    } catch {
      // ignore
    }
    db.close();
  }
}
