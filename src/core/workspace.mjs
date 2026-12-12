import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { t } from "./i18n.mjs";

/**
 * Parse conversation_summaries.workspace_uris (may be a JSON array or a single URI string)
 */
export function parseWorkspaceUris(raw) {
  if (!raw || raw === "[]") return [];
  const trimmed = String(raw).trim();
  if (trimmed.startsWith("[")) {
    try {
      const arr = JSON.parse(trimmed);
      return Array.isArray(arr) ? arr.filter((x) => typeof x === "string" && x.length > 0) : [];
    } catch {
      return [trimmed];
    }
  }
  return [trimmed];
}

/**
 * Convert file:///d%3A/Work/proj or file:///Users/a/proj to a human-readable path
 */
export function uriToDisplayPath(uri) {
  if (!uri) return "";
  let s = String(uri).trim();
  if (s.startsWith("file:///")) {
    s = s.slice("file:///".length);
    try {
      s = decodeURIComponent(s);
    } catch {
      // ignore malformed URI
    }
    // macOS/Linux path starts with / if not Windows drive letter
    if (!/^[a-zA-Z]:/.test(s) && !s.startsWith("/")) {
      s = "/" + s;
    }
  }
  return s;
}

/**
 * Extract the trailing folder name from workspace path (cross-platform compatible with Windows and macOS/Linux)
 */
export function extractFolderName(workspaceUrisRaw) {
  const uris = parseWorkspaceUris(workspaceUrisRaw);
  if (uris.length === 0) return "";
  const display = uriToDisplayPath(uris[0]).replace(/[\\/]+$/, "");
  const parts = display.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : display;
}

/**
 * Read ~/.gemini/config/projects/*.json and return Map<projectId, { id, name, raw }>
 */
export function loadProjectsMap(projectsDir) {
  const map = new Map();
  if (!projectsDir || !fs.existsSync(projectsDir)) return map;
  let entries;
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const data = JSON.parse(fs.readFileSync(path.join(projectsDir, entry.name), "utf8"));
      const id = data.id || path.basename(entry.name, ".json");
      const name = data.name || data.displayName || id;
      map.set(id, { id, name, raw: data });
    } catch {
      // ignore invalid json
    }
  }
  return map;
}

/**
 * Aggregate workspaces from the target database (linked with project names from projects/*.json)
 */
export function listWorkspacesFromDb(dbPath, projectsDir) {
  if (!fs.existsSync(dbPath)) return [];
  const projectsMap = loadProjectsMap(projectsDir);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT workspace_uris, project_id, COUNT(*) AS count
         FROM conversation_summaries
         WHERE workspace_uris != '' AND workspace_uris != '[]'
         GROUP BY workspace_uris, project_id
         ORDER BY count DESC`
      )
      .all();
    return rows.map((r) => {
      const uris = parseWorkspaceUris(r.workspace_uris);
      const displayPath = uris.length > 0 ? uriToDisplayPath(uris[0]) : "";
      const folderName = extractFolderName(r.workspace_uris);
      const proj = r.project_id ? projectsMap.get(r.project_id) : null;
      return {
        key: `${r.workspace_uris}\0${r.project_id}`,
        workspace_uris: r.workspace_uris,
        project_id: r.project_id || "",
        projectName: proj?.name || folderName || t("core.unnamedWorkspace"),
        displayPath,
        folderName,
        count: r.count,
      };
    });
  } finally {
    db.close();
  }
}

/**
 * Automatically recommend target machine mappings for source workspaces:
 * 1. Exact match on workspace_uris + project_id -> exact
 * 2. Exact match on workspace_uris -> exact_uri
 * 3. Same trailing folder name (case-insensitive) -> recommended
 * 4. Otherwise -> unmatched
 */
export function recommendWorkspaceMappings(srcWorkspaces, dstWorkspaces) {
  const dstByExactKey = new Map();
  const dstByUri = new Map();
  const dstByFolder = new Map();

  for (const dst of dstWorkspaces) {
    const key = `${dst.workspace_uris}\0${dst.project_id || ""}`;
    dstByExactKey.set(key, dst);
    if (dst.workspace_uris && !dstByUri.has(dst.workspace_uris)) {
      dstByUri.set(dst.workspace_uris, dst);
    }
    const folder = (dst.folderName || extractFolderName(dst.workspace_uris)).toLowerCase();
    if (folder && !dstByFolder.has(folder)) {
      dstByFolder.set(folder, dst);
    }
  }

  return srcWorkspaces
    .filter((w) => w.workspace_uris && w.workspace_uris !== "[]")
    .map((src) => {
      const key = `${src.workspace_uris}\0${src.project_id || ""}`;
      const folder = (src.folderName || extractFolderName(src.workspace_uris)).toLowerCase();
      const uris = parseWorkspaceUris(src.workspace_uris);
      const displayPath = src.displayPath || (uris.length > 0 ? uriToDisplayPath(uris[0]) : "");

      if (dstByExactKey.has(key)) {
        const target = dstByExactKey.get(key);
        return {
          sourceKey: key,
          workspace_uris: src.workspace_uris,
          project_id: src.project_id || "",
          displayPath,
          folderName: src.folderName || extractFolderName(src.workspace_uris),
          count: src.count || 0,
          matchType: "exact",
          recommendedTarget: {
            workspace_uris: target.workspace_uris,
            project_id: target.project_id || "",
            displayPath: target.displayPath,
            projectName: target.projectName,
          },
        };
      }

      if (dstByUri.has(src.workspace_uris)) {
        const target = dstByUri.get(src.workspace_uris);
        return {
          sourceKey: key,
          workspace_uris: src.workspace_uris,
          project_id: src.project_id || "",
          displayPath,
          folderName: src.folderName || extractFolderName(src.workspace_uris),
          count: src.count || 0,
          matchType: "exact_uri",
          recommendedTarget: {
            workspace_uris: target.workspace_uris,
            project_id: target.project_id || "",
            displayPath: target.displayPath,
            projectName: target.projectName,
          },
        };
      }

      if (folder && dstByFolder.has(folder)) {
        const target = dstByFolder.get(folder);
        return {
          sourceKey: key,
          workspace_uris: src.workspace_uris,
          project_id: src.project_id || "",
          displayPath,
          folderName: src.folderName || extractFolderName(src.workspace_uris),
          count: src.count || 0,
          matchType: "recommended",
          recommendedTarget: {
            workspace_uris: target.workspace_uris,
            project_id: target.project_id || "",
            displayPath: target.displayPath,
            projectName: target.projectName,
          },
        };
      }

      return {
        sourceKey: key,
        workspace_uris: src.workspace_uris,
        project_id: src.project_id || "",
        displayPath,
        folderName: src.folderName || extractFolderName(src.workspace_uris),
        count: src.count || 0,
        matchType: "unmatched",
        recommendedTarget: null,
      };
    });
}
