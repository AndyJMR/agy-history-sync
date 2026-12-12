import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { getDirStats, listFilesRecursive, safeResolveInside } from "./paths.mjs";
import { t } from "./i18n.mjs";

export const DEVICE_ONLY_USER_SETTINGS = new Set([
  "remoteControlHostname",
  "remoteControlEnabled",
  "sandboxEnabledAtV2Migration",
  "permissionGrantsV2Migrated",
]);

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath) {
  return sha256Buffer(fs.readFileSync(filePath));
}

function readJsonSafe(filePath, fallback = null) {
  if (!fs.existsSync(filePath)) return fallback;
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return fallback; // Tolerate 0-byte empty files
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function locateMcpConfigPath(paths) {
  for (const candidate of paths.mcpConfigCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return paths.mcpConfigCandidates[0];
}

export function extractPortableUserSettings(configJsonPath) {
  const obj = readJsonSafe(configJsonPath, null);
  if (!obj || typeof obj !== "object" || !obj.userSettings || typeof obj.userSettings !== "object") {
    return null;
  }
  const filtered = {};
  for (const [k, v] of Object.entries(obj.userSettings)) {
    if (!DEVICE_ONLY_USER_SETTINGS.has(k)) {
      filtered[k] = v;
    }
  }
  return filtered;
}

/**
 * Scan the status of the 3 local extended-layer memory and config modules
 */
export function scanLocalMemoryModules(paths) {
  const geminiMdExists = fs.existsSync(paths.geminiMdPath);
  const geminiMdSize = geminiMdExists ? fs.statSync(paths.geminiMdPath).size : 0;
  const knowledgeStats = getDirStats(paths.knowledgeDir);

  const rulesStats = getDirStats(paths.rulesDir);
  const skillsStats = getDirStats(paths.skillsDir);

  const mcpPath = locateMcpConfigPath(paths);
  const mcpExists = fs.existsSync(mcpPath);
  const mcpObj = readJsonSafe(mcpPath, null);
  const mcpServerNames =
    mcpObj && mcpObj.mcpServers && typeof mcpObj.mcpServers === "object"
      ? Object.keys(mcpObj.mcpServers)
      : [];

  const portableSettings = extractPortableUserSettings(paths.configJsonPath);
  const settingsKeys = portableSettings ? Object.keys(portableSettings) : [];

  const allowlistExists = fs.existsSync(paths.browserAllowlistPath);
  const allowlistLines = allowlistExists
    ? fs
        .readFileSync(paths.browserAllowlistPath, "utf8")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  return {
    memory: {
      id: "memory",
      title: t("core.memGroupGlobalMemory"),
      defaultChecked: true,
      geminiMd: { exists: geminiMdExists, size: geminiMdSize, path: paths.geminiMdPath },
      knowledge: {
        exists: fs.existsSync(paths.knowledgeDir),
        files: knowledgeStats.files,
        bytes: knowledgeStats.bytes,
      },
      totalBytes: geminiMdSize + knowledgeStats.bytes,
    },
    rulesSkills: {
      id: "rulesSkills",
      title: t("core.memGroupRulesSkills"),
      defaultChecked: false,
      rules: { exists: fs.existsSync(paths.rulesDir), files: rulesStats.files, bytes: rulesStats.bytes },
      skills: { exists: fs.existsSync(paths.skillsDir), files: skillsStats.files, bytes: skillsStats.bytes },
      totalBytes: rulesStats.bytes + skillsStats.bytes,
    },
    mcpSettings: {
      id: "mcpSettings",
      title: t("core.memGroupMcpPrefs"),
      defaultChecked: false,
      defaultCollapsed: true,
      mcpConfig: { exists: mcpExists, path: mcpPath, serverCount: mcpServerNames.length, servers: mcpServerNames },
      userSettings: { exists: Boolean(portableSettings), keyCount: settingsKeys.length, keys: settingsKeys },
      browserAllowlist: { exists: allowlistExists, lineCount: allowlistLines.length },
    },
  };
}

/**
 * Collect extended-layer file entries to package into an export bundle (directory or ZIP)
 * Returns Array<{ zipPath: string, filePath?: string, data?: Buffer|string }>
 */
export function collectMemoryExportEntries(paths, modules = {}) {
  const entries = [];

  if (modules.memory) {
    if (fs.existsSync(paths.geminiMdPath)) {
      entries.push({ zipPath: "extras/GEMINI.md", filePath: paths.geminiMdPath });
    }
    if (fs.existsSync(paths.knowledgeDir)) {
      for (const f of listFilesRecursive(paths.knowledgeDir)) {
        entries.push({ zipPath: `extras/knowledge/${f.relPath}`, filePath: f.fullPath });
      }
    }
  }

  if (modules.rulesSkills) {
    if (fs.existsSync(paths.rulesDir)) {
      for (const f of listFilesRecursive(paths.rulesDir)) {
        entries.push({ zipPath: `extras/rules/${f.relPath}`, filePath: f.fullPath });
      }
    }
    if (fs.existsSync(paths.skillsDir)) {
      for (const f of listFilesRecursive(paths.skillsDir)) {
        entries.push({ zipPath: `extras/skills/${f.relPath}`, filePath: f.fullPath });
      }
    }
  }

  if (modules.mcpSettings) {
    const mcpPath = locateMcpConfigPath(paths);
    if (fs.existsSync(mcpPath)) {
      const mcpObj = readJsonSafe(mcpPath, { mcpServers: {} });
      entries.push({
        zipPath: "extras/mcp_config.json",
        data: Buffer.from(JSON.stringify(mcpObj, null, 2), "utf8"),
      });
    }
    const portableSettings = extractPortableUserSettings(paths.configJsonPath);
    if (portableSettings && Object.keys(portableSettings).length > 0) {
      entries.push({
        zipPath: "extras/user_settings.json",
        data: Buffer.from(JSON.stringify(portableSettings, null, 2), "utf8"),
      });
    }
    if (fs.existsSync(paths.browserAllowlistPath)) {
      entries.push({
        zipPath: "extras/browserAllowlist.txt",
        filePath: paths.browserAllowlistPath,
      });
    }
  }

  return entries;
}

function diffDirectoryFiles(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return [];
  const srcFiles = listFilesRecursive(srcDir);
  return srcFiles.map((f) => {
    const dstPath = safeResolveInside(dstDir, f.relPath);
    if (!fs.existsSync(dstPath)) {
      return { relPath: f.relPath, status: "only_source", size: f.size };
    }
    const same = sha256File(f.fullPath) === sha256File(dstPath);
    return {
      relPath: f.relPath,
      status: same ? "identical" : "modified",
      size: f.size,
      localSize: fs.statSync(dstPath).size,
    };
  });
}

/**
 * Diff extracted export bundle extras/ directory against local memory & config
 */
export function diffExtrasWithLocal(extrasRootDir, localPaths) {
  const result = {
    hasExtras: fs.existsSync(extrasRootDir),
    geminiMd: null,
    knowledge: [],
    rules: [],
    skills: [],
    mcpConfig: null,
    userSettings: null,
    browserAllowlist: null,
  };
  if (!result.hasExtras) return result;

  // 1) GEMINI.md
  const srcGeminiMd = path.join(extrasRootDir, "GEMINI.md");
  if (fs.existsSync(srcGeminiMd)) {
    const srcText = fs.readFileSync(srcGeminiMd, "utf8");
    const locExists = fs.existsSync(localPaths.geminiMdPath);
    const locText = locExists ? fs.readFileSync(localPaths.geminiMdPath, "utf8") : "";
    const status = !locExists ? "only_source" : srcText === locText ? "identical" : "modified";
    result.geminiMd = {
      status,
      sourcePreview: srcText.slice(0, 4000),
      localPreview: locText.slice(0, 4000),
      sourceBytes: Buffer.byteLength(srcText, "utf8"),
      localBytes: Buffer.byteLength(locText, "utf8"),
    };
  }

  // 2) knowledge / rules / skills
  result.knowledge = diffDirectoryFiles(path.join(extrasRootDir, "knowledge"), localPaths.knowledgeDir);
  result.rules = diffDirectoryFiles(path.join(extrasRootDir, "rules"), localPaths.rulesDir);
  result.skills = diffDirectoryFiles(path.join(extrasRootDir, "skills"), localPaths.skillsDir);

  // 3) mcp_config.json
  const srcMcp = path.join(extrasRootDir, "mcp_config.json");
  if (fs.existsSync(srcMcp)) {
    const srcObj = readJsonSafe(srcMcp, { mcpServers: {} }) || { mcpServers: {} };
    const dstMcpPath = locateMcpConfigPath(localPaths);
    const dstObj = readJsonSafe(dstMcpPath, { mcpServers: {} }) || { mcpServers: {} };
    const srcServers = srcObj.mcpServers && typeof srcObj.mcpServers === "object" ? srcObj.mcpServers : {};
    const dstServers = dstObj.mcpServers && typeof dstObj.mcpServers === "object" ? dstObj.mcpServers : {};

    const items = Object.keys(srcServers).map((name) => {
      if (!(name in dstServers)) return { name, status: "only_source" };
      const same = JSON.stringify(srcServers[name]) === JSON.stringify(dstServers[name]);
      return { name, status: same ? "identical" : "modified" };
    });
    result.mcpConfig = { items };
  }

  // 4) user_settings.json
  const srcSettings = path.join(extrasRootDir, "user_settings.json");
  if (fs.existsSync(srcSettings)) {
    const srcObj = readJsonSafe(srcSettings, {}) || {};
    const dstObj = extractPortableUserSettings(localPaths.configJsonPath) || {};
    const items = Object.keys(srcObj)
      .filter((k) => !DEVICE_ONLY_USER_SETTINGS.has(k))
      .map((key) => {
        if (!(key in dstObj)) return { key, status: "only_source" };
        const same = JSON.stringify(srcObj[key]) === JSON.stringify(dstObj[key]);
        return { key, status: same ? "identical" : "modified" };
      });
    result.userSettings = { items };
  }

  // 5) browserAllowlist.txt
  const srcAllow = path.join(extrasRootDir, "browserAllowlist.txt");
  if (fs.existsSync(srcAllow)) {
    const srcLines = fs
      .readFileSync(srcAllow, "utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const dstLines = fs.existsSync(localPaths.browserAllowlistPath)
      ? fs
          .readFileSync(localPaths.browserAllowlistPath, "utf8")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const dstSet = new Set(dstLines);
    const newLines = srcLines.filter((l) => !dstSet.has(l));
    result.browserAllowlist = {
      sourceCount: srcLines.length,
      localCount: dstLines.length,
      newLines,
    };
  }

  return result;
}

/**
 * Merge extended-layer memory & config into local machine (backs up affected files to backupExtrasDir before writing)
 * plan = {
 *   geminiMdStrategy: 'keep_local' | 'overwrite' | 'append' | 'skip',
 *   knowledgeOverwritePaths: string[], // modified files allowed to overwrite; only_source files are added by default
 *   includeKnowledge: boolean,
 *   includeRules: boolean,
 *   rulesOverwritePaths: string[],
 *   includeSkills: boolean,
 *   skillsOverwritePaths: string[],
 *   includeMcp: boolean,
 *   mcpOverwriteKeys: string[],
 *   includeUserSettings: boolean,
 *   userSettingsOverwriteKeys: string[],
 *   includeBrowserAllowlist: boolean,
 * }
 */
export function applyExtrasMerge(extrasRootDir, localPaths, plan = {}, options = {}) {
  const { dryRun = false, backupDir = null } = options;
  const report = {
    geminiMd: "skipped",
    knowledge: { added: 0, updated: 0, skipped: 0 },
    rules: { added: 0, updated: 0, skipped: 0 },
    skills: { added: 0, updated: 0, skipped: 0 },
    mcpServers: { added: 0, updated: 0, skipped: 0 },
    userSettings: { added: 0, updated: 0, skipped: 0 },
    browserAllowlist: { added: 0 },
  };

  if (!fs.existsSync(extrasRootDir)) return report;

  const backupFile = (srcFile, relName) => {
    if (dryRun || !backupDir || !fs.existsSync(srcFile)) return;
    const dst = safeResolveInside(path.join(backupDir, "extras_backup"), relName);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(srcFile, dst);
  };

  // 1) GEMINI.md
  const srcGeminiMd = path.join(extrasRootDir, "GEMINI.md");
  const geminiStrategy = plan.geminiMdStrategy || "keep_local";
  if (fs.existsSync(srcGeminiMd) && geminiStrategy !== "skip") {
    const srcText = fs.readFileSync(srcGeminiMd, "utf8");
    const locExists = fs.existsSync(localPaths.geminiMdPath);
    if (!locExists) {
      if (!dryRun) {
        fs.mkdirSync(path.dirname(localPaths.geminiMdPath), { recursive: true });
        fs.writeFileSync(localPaths.geminiMdPath, srcText, "utf8");
      }
      report.geminiMd = "created";
    } else if (geminiStrategy === "overwrite") {
      backupFile(localPaths.geminiMdPath, "GEMINI.md");
      if (!dryRun) {
        fs.writeFileSync(localPaths.geminiMdPath, srcText, "utf8");
      }
      report.geminiMd = "overwritten";
    } else if (geminiStrategy === "append") {
      const locText = fs.readFileSync(localPaths.geminiMdPath, "utf8");
      if (locText !== srcText) {
        backupFile(localPaths.geminiMdPath, "GEMINI.md");
        if (!dryRun) {
          const merged = `${locText.trimEnd()}\n\n<!-- Synced from Antigravity History Sync -->\n\n${srcText.trimStart()}`;
          fs.writeFileSync(localPaths.geminiMdPath, merged, "utf8");
        }
        report.geminiMd = "appended";
      } else {
        report.geminiMd = "identical";
      }
    } else {
      report.geminiMd = "kept_local";
    }
  }

  // Helper for directory incremental merge
  const mergeDir = (srcSubDir, dstDir, backupPrefix, overwriteList, bucket) => {
    if (!fs.existsSync(srcSubDir)) return;
    const overwriteSet = new Set(overwriteList || []);
    const files = listFilesRecursive(srcSubDir);
    for (const f of files) {
      const dstPath = safeResolveInside(dstDir, f.relPath);
      if (!fs.existsSync(dstPath)) {
        if (!dryRun) {
          fs.mkdirSync(path.dirname(dstPath), { recursive: true });
          fs.copyFileSync(f.fullPath, dstPath);
        }
        bucket.added += 1;
      } else if (sha256File(f.fullPath) === sha256File(dstPath)) {
        bucket.skipped += 1;
      } else if (overwriteSet.has(f.relPath)) {
        backupFile(dstPath, `${backupPrefix}/${f.relPath}`);
        if (!dryRun) {
          fs.copyFileSync(f.fullPath, dstPath);
        }
        bucket.updated += 1;
      } else {
        bucket.skipped += 1;
      }
    }
  };

  if (plan.includeKnowledge !== false) {
    mergeDir(
      path.join(extrasRootDir, "knowledge"),
      localPaths.knowledgeDir,
      "knowledge",
      plan.knowledgeOverwritePaths,
      report.knowledge
    );
  }
  if (plan.includeRules !== false) {
    mergeDir(
      path.join(extrasRootDir, "rules"),
      localPaths.rulesDir,
      "rules",
      plan.rulesOverwritePaths,
      report.rules
    );
  }
  if (plan.includeSkills !== false) {
    mergeDir(
      path.join(extrasRootDir, "skills"),
      localPaths.skillsDir,
      "skills",
      plan.skillsOverwritePaths,
      report.skills
    );
  }

  // MCP config
  const srcMcp = path.join(extrasRootDir, "mcp_config.json");
  if (plan.includeMcp && fs.existsSync(srcMcp)) {
    const srcObj = readJsonSafe(srcMcp, { mcpServers: {} }) || { mcpServers: {} };
    const dstMcpPath = locateMcpConfigPath(localPaths);
    const dstObj = readJsonSafe(dstMcpPath, { mcpServers: {} }) || { mcpServers: {} };
    if (!dstObj.mcpServers || typeof dstObj.mcpServers !== "object") {
      dstObj.mcpServers = {};
    }
    const overwriteKeys = new Set(plan.mcpOverwriteKeys || []);
    let changed = false;
    for (const [k, v] of Object.entries(srcObj.mcpServers || {})) {
      if (!(k in dstObj.mcpServers)) {
        dstObj.mcpServers[k] = v;
        report.mcpServers.added += 1;
        changed = true;
      } else if (JSON.stringify(dstObj.mcpServers[k]) === JSON.stringify(v)) {
        report.mcpServers.skipped += 1;
      } else if (overwriteKeys.has(k)) {
        dstObj.mcpServers[k] = v;
        report.mcpServers.updated += 1;
        changed = true;
      } else {
        report.mcpServers.skipped += 1;
      }
    }
    if (changed && !dryRun) {
      backupFile(dstMcpPath, "mcp_config.json");
      fs.mkdirSync(path.dirname(dstMcpPath), { recursive: true });
      fs.writeFileSync(dstMcpPath, JSON.stringify(dstObj, null, 2), "utf8");
    }
  }

  // userSettings
  const srcSettings = path.join(extrasRootDir, "user_settings.json");
  if (plan.includeUserSettings && fs.existsSync(srcSettings)) {
    const srcObj = readJsonSafe(srcSettings, {}) || {};
    const dstConfig = readJsonSafe(localPaths.configJsonPath, {}) || {};
    if (!dstConfig.userSettings || typeof dstConfig.userSettings !== "object") {
      dstConfig.userSettings = {};
    }
    const overwriteKeys = new Set(plan.userSettingsOverwriteKeys || []);
    let changed = false;
    for (const [k, v] of Object.entries(srcObj)) {
      if (DEVICE_ONLY_USER_SETTINGS.has(k)) continue;
      if (!(k in dstConfig.userSettings)) {
        dstConfig.userSettings[k] = v;
        report.userSettings.added += 1;
        changed = true;
      } else if (JSON.stringify(dstConfig.userSettings[k]) === JSON.stringify(v)) {
        report.userSettings.skipped += 1;
      } else if (overwriteKeys.has(k)) {
        dstConfig.userSettings[k] = v;
        report.userSettings.updated += 1;
        changed = true;
      } else {
        report.userSettings.skipped += 1;
      }
    }
    if (changed && !dryRun) {
      backupFile(localPaths.configJsonPath, "config.json");
      fs.mkdirSync(path.dirname(localPaths.configJsonPath), { recursive: true });
      fs.writeFileSync(localPaths.configJsonPath, JSON.stringify(dstConfig, null, 2), "utf8");
    }
  }

  // browserAllowlist.txt
  const srcAllow = path.join(extrasRootDir, "browserAllowlist.txt");
  if (plan.includeBrowserAllowlist && fs.existsSync(srcAllow)) {
    const srcLines = fs
      .readFileSync(srcAllow, "utf8")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    const dstLines = fs.existsSync(localPaths.browserAllowlistPath)
      ? fs
          .readFileSync(localPaths.browserAllowlistPath, "utf8")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const seen = new Set(dstLines);
    const merged = [...dstLines];
    for (const line of srcLines) {
      if (!seen.has(line)) {
        seen.add(line);
        merged.push(line);
        report.browserAllowlist.added += 1;
      }
    }
    if (report.browserAllowlist.added > 0 && !dryRun) {
      backupFile(localPaths.browserAllowlistPath, "browserAllowlist.txt");
      fs.mkdirSync(path.dirname(localPaths.browserAllowlistPath), { recursive: true });
      fs.writeFileSync(localPaths.browserAllowlistPath, merged.join("\n") + "\n", "utf8");
    }
  }

  return report;
}
