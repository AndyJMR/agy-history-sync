import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { t } from "./i18n.mjs";

export const MIN_NODE_MAJOR = 22;
export const MIN_NODE_MINOR = 5;

export function checkNodeVersion() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor < MIN_NODE_MINOR)) {
    throw new Error(
      t("core.nodeVersionTooOld", {
        current: process.versions.node,
        minMajor: MIN_NODE_MAJOR,
        minMinor: MIN_NODE_MINOR,
      })
    );
  }
}

function pickExistingDir(candidates) {
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      try {
        if (fs.readdirSync(dir).length > 0) return dir;
      } catch {
        // ignore
      }
    }
  }
  for (const dir of candidates) {
    if (fs.existsSync(dir)) return dir;
  }
  return candidates[0];
}

export function resolveDataPaths(overrides = {}) {
  const defaultGemini = path.join(os.homedir(), ".gemini");
  const geminiDir = overrides.geminiDir
    ? path.resolve(overrides.geminiDir)
    : overrides.agyDir
      ? path.dirname(path.resolve(overrides.agyDir))
      : defaultGemini;

  const agyDir = overrides.agyDir
    ? path.resolve(overrides.agyDir)
    : path.join(geminiDir, "antigravity");

  const configDir = overrides.configDir
    ? path.resolve(overrides.configDir)
    : path.join(geminiDir, "config");

  const knowledgeDir = pickExistingDir([
    path.join(geminiDir, "knowledge"),
    path.join(agyDir, "knowledge"),
  ]);
  const rulesDir = pickExistingDir([
    path.join(configDir, "rules"),
    path.join(geminiDir, "rules"),
    path.join(agyDir, "rules"),
  ]);
  const skillsDir = pickExistingDir([
    path.join(configDir, "skills"),
    path.join(geminiDir, "skills"),
    path.join(agyDir, "skills"),
  ]);

  return {
    geminiDir,
    agyDir,
    configDir,
    summariesDb: path.join(agyDir, "conversation_summaries.db"),
    conversationsDir: path.join(agyDir, "conversations"),
    brainDir: path.join(agyDir, "brain"),
    annotationsDir: path.join(agyDir, "annotations"),
    knowledgeDir,
    rulesDir,
    skillsDir,
    projectsDir: path.join(configDir, "projects"),
    geminiMdPath: path.join(geminiDir, "GEMINI.md"),
    configJsonPath: path.join(configDir, "config.json"),
    mcpConfigCandidates: [
      path.join(configDir, "mcp_config.json"),
      path.join(agyDir, "mcp_config.json"),
    ],
    browserAllowlistPath: path.join(agyDir, "browserAllowlist.txt"),
    trashDir: path.join(agyDir, "_agy_sync_trash"),
    protoCachePath: path.join(agyDir, "agyhub_summaries_proto.pb"),
  };
}

/**
 * Path traversal protection: ensure relativePath resolves strictly inside rootDir
 */
export function safeResolveInside(rootDir, relativePath) {
  if (typeof relativePath !== "string" || relativePath.length === 0) {
    throw new Error(t("core.invalidPathEmpty"));
  }
  if (relativePath.includes("\0")) {
    throw new Error(t("core.invalidPathNullByte"));
  }
  const normalizedInput = relativePath.replace(/\\/g, "/");
  if (normalizedInput.startsWith("/") || /^[a-zA-Z]:/.test(normalizedInput)) {
    throw new Error(t("core.invalidPathAbsolute", { path: relativePath }));
  }
  const segments = normalizedInput.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new Error(t("core.invalidPathTraversal", { path: relativePath }));
    }
  }
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(absRoot, normalizedInput);
  const rel = path.relative(absRoot, absTarget);
  if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
    return absTarget;
  }
  throw new Error(t("core.invalidPathEscape", { path: relativePath }));
}

export function isValidConversationId(id) {
  return typeof id === "string" && /^[a-zA-Z0-9._-]{1,128}$/.test(id) && id !== "." && id !== "..";
}

export function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function isTransientSqliteFile(name) {
  return name.endsWith(".db-wal") || name.endsWith(".db-shm") || name.endsWith(".db-journal");
}

/**
 * Recursively copy a directory (add-only; does not overwrite existing target files unless overwrite=true)
 */
export function copyDirMerge(srcDir, dstDir, options = {}) {
  const { dryRun = false, skipTransientSqlite = false, overwrite = false } = options;
  const stats = { copied: 0, overwritten: 0, skipped: 0, bytes: 0 };
  if (!fs.existsSync(srcDir)) return stats;

  if (!dryRun) {
    fs.mkdirSync(dstDir, { recursive: true });
  }

  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (skipTransientSqlite && isTransientSqliteFile(entry.name)) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);

    if (entry.isDirectory()) {
      const sub = copyDirMerge(srcPath, dstPath, options);
      stats.copied += sub.copied;
      stats.overwritten += sub.overwritten;
      stats.skipped += sub.skipped;
      stats.bytes += sub.bytes;
    } else if (entry.isFile()) {
      const exists = fs.existsSync(dstPath);
      if (exists && !overwrite) {
        stats.skipped += 1;
      } else {
        const size = fs.statSync(srcPath).size;
        if (!dryRun) {
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.copyFileSync(srcPath, dstPath);
        }
        if (exists) {
          stats.overwritten += 1;
        } else {
          stats.copied += 1;
        }
        stats.bytes += size;
      }
    }
  }
  return stats;
}

/**
 * Compute total directory size and file count (safely follows symlinks/junctions with cycle detection)
 */
export function getDirStats(dirPath, options = {}) {
  const { skipTransientSqlite = false, followSymlinks = true } = options;
  const stats = { files: 0, bytes: 0 };
  if (!fs.existsSync(dirPath)) return stats;

  let stat;
  try {
    stat = fs.statSync(dirPath);
  } catch {
    return stats;
  }
  if (stat.isFile()) {
    return { files: 1, bytes: stat.size };
  }

  const visited = new Set();
  try {
    visited.add(fs.realpathSync(dirPath));
  } catch {
    visited.add(path.resolve(dirPath));
  }

  const stack = [dirPath];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (skipTransientSqlite && isTransientSqliteFile(entry.name)) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          stats.bytes += fs.statSync(full).size;
          stats.files += 1;
        } catch {
          // ignore race
        }
      } else if (followSymlinks && entry.isSymbolicLink()) {
        try {
          const targetStat = fs.statSync(full);
          if (targetStat.isDirectory()) {
            const real = fs.realpathSync(full);
            if (!visited.has(real)) {
              visited.add(real);
              stack.push(full);
            }
          } else if (targetStat.isFile()) {
            stats.bytes += targetStat.size;
            stats.files += 1;
          }
        } catch {
          // ignore broken symlink
        }
      }
    }
  }
  return stats;
}

/**
 * List all relative file paths under a directory (POSIX-style separators, safely follows symlinks/junctions)
 */
export function listFilesRecursive(dirPath, options = {}) {
  const { skipTransientSqlite = false, followSymlinks = true } = options;
  const result = [];
  if (!fs.existsSync(dirPath)) return result;

  const visited = new Set();
  try {
    visited.add(fs.realpathSync(dirPath));
  } catch {
    visited.add(path.resolve(dirPath));
  }

  function walk(curDir, relPrefix) {
    let entries;
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skipTransientSqlite && isTransientSqliteFile(entry.name)) continue;
      const full = path.join(curDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(full);
          result.push({ relPath: rel, fullPath: full, size: st.size, mtimeMs: st.mtimeMs });
        } catch {
          // ignore
        }
      } else if (followSymlinks && entry.isSymbolicLink()) {
        try {
          const targetStat = fs.statSync(full);
          if (targetStat.isDirectory()) {
            const real = fs.realpathSync(full);
            if (!visited.has(real)) {
              visited.add(real);
              walk(full, rel);
            }
          } else if (targetStat.isFile()) {
            result.push({ relPath: rel, fullPath: full, size: targetStat.size, mtimeMs: targetStat.mtimeMs });
          }
        } catch {
          // ignore broken symlink
        }
      }
    }
  }

  walk(dirPath, "");
  return result;
}

export function movePathSafe(srcPath, dstPath) {
  if (!fs.existsSync(srcPath)) return false;
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  try {
    fs.renameSync(srcPath, dstPath);
  } catch (err) {
    if (err.code === "EXDEV" || err.code === "EPERM") {
      fs.cpSync(srcPath, dstPath, { recursive: true });
      fs.rmSync(srcPath, { recursive: true, force: true });
    } else {
      throw err;
    }
  }
  return true;
}

export function removePathSafe(targetPath) {
  if (fs.existsSync(targetPath)) {
    fs.rmSync(targetPath, { recursive: true, force: true });
    return true;
  }
  return false;
}
