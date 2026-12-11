import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createSandboxEnv } from "./helpers/sandbox.mjs";
import {
  applyExtrasMerge,
  diffExtrasWithLocal,
  scanLocalMemoryModules,
} from "../src/core/memory-config.mjs";
import { exportBundleToZipBuffer, inspectImportSource } from "../src/core/sync-engine.mjs";

test("记忆与配置分层同步：GEMINI.md 策略、knowledge/skills 增量、空 mcp_config 容错、userSettings 过滤、allowlist 去重", () => {
  const srcEnv = createSandboxEnv("agy_mem_src_");
  const dstEnv = createSandboxEnv("agy_mem_dst_");

  try {
    // Prepare extended-layer data on source machine
    fs.writeFileSync(srcEnv.paths.geminiMdPath, "# Source Memory\n- Rule A\n", "utf8");
    fs.mkdirSync(path.join(srcEnv.paths.knowledgeDir, "ki1"), { recursive: true });
    fs.writeFileSync(path.join(srcEnv.paths.knowledgeDir, "ki1", "note.md"), "source note", "utf8");
    fs.mkdirSync(path.join(srcEnv.paths.skillsDir, "my-skill"), { recursive: true });
    fs.writeFileSync(path.join(srcEnv.paths.skillsDir, "my-skill", "SKILL.md"), "skill v2", "utf8");

    fs.writeFileSync(
      path.join(srcEnv.paths.configDir, "mcp_config.json"),
      JSON.stringify({ mcpServers: { github: { command: "npx" }, localOnly: { command: "node" } } }),
      "utf8"
    );
    fs.writeFileSync(
      srcEnv.paths.configJsonPath,
      JSON.stringify({
        userSettings: {
          theme: "dark",
          fontSize: 14,
          remoteControlHostname: "SRC-PC",
          remoteControlEnabled: true,
          sandboxEnabledAtV2Migration: true,
          permissionGrantsV2Migrated: true,
        },
      }),
      "utf8"
    );
    fs.writeFileSync(srcEnv.paths.browserAllowlistPath, "github.com\nexample.com\n", "utf8");

    // Prepare existing data + 0-byte empty mcp_config.json on target machine
    fs.writeFileSync(dstEnv.paths.geminiMdPath, "# Local Memory\n- Rule Local\n", "utf8");
    fs.writeFileSync(path.join(dstEnv.paths.configDir, "mcp_config.json"), "", "utf8"); // 0-byte empty file
    fs.writeFileSync(
      dstEnv.paths.configJsonPath,
      JSON.stringify({
        userSettings: {
          theme: "light",
          remoteControlHostname: "DST-PC",
        },
      }),
      "utf8"
    );
    fs.writeFileSync(dstEnv.paths.browserAllowlistPath, "github.com\ninternal.local\n", "utf8");

    // Scan source machine modules
    const scan = scanLocalMemoryModules(srcEnv.paths);
    assert.equal(scan.memory.geminiMd.exists, true);
    assert.equal(scan.memory.knowledge.files, 1);
    assert.equal(scan.rulesSkills.skills.files, 1);
    assert.equal(scan.mcpSettings.mcpConfig.serverCount, 2);
    // Device-only fields have been excluded
    assert.deepEqual(scan.mcpSettings.userSettings.keys.sort(), ["fontSize", "theme"]);

    // Export all 3 modules (without conversations)
    const { zipBuffer } = exportBundleToZipBuffer(srcEnv.paths, {
      conversationIds: [],
      modules: { memory: true, rulesSkills: true, mcpSettings: true },
    });

    const insp = inspectImportSource(zipBuffer, dstEnv.paths);
    assert.equal(insp.extrasDiff.geminiMd.status, "modified");
    assert.equal(insp.extrasDiff.knowledge.length, 1);
    assert.equal(insp.extrasDiff.knowledge[0].status, "only_source");
    assert.equal(insp.extrasDiff.mcpConfig.items.length, 2);
    assert.deepEqual(insp.extrasDiff.browserAllowlist.newLines, ["example.com"]);

    // Apply merge: append GEMINI.md, add all MCP servers, keep local theme while adding fontSize in userSettings, deduplicate allowlist
    const extrasRoot = path.join(insp.workDir, "extras");
    const report = applyExtrasMerge(
      extrasRoot,
      dstEnv.paths,
      {
        geminiMdStrategy: "append",
        includeKnowledge: true,
        includeRules: true,
        includeSkills: true,
        includeMcp: true,
        includeUserSettings: true,
        userSettingsOverwriteKeys: [],
        includeBrowserAllowlist: true,
      },
      { dryRun: false }
    );

    assert.equal(report.geminiMd, "appended");
    const mergedMd = fs.readFileSync(dstEnv.paths.geminiMdPath, "utf8");
    assert.ok(mergedMd.includes("Rule Local"));
    assert.ok(mergedMd.includes("Rule A"));

    assert.equal(report.knowledge.added, 1);
    assert.equal(report.skills.added, 1);
    assert.equal(report.mcpServers.added, 2);

    const dstCfg = JSON.parse(fs.readFileSync(dstEnv.paths.configJsonPath, "utf8"));
    assert.equal(dstCfg.userSettings.theme, "light"); // Overwrite not selected, keep local value
    assert.equal(dstCfg.userSettings.fontSize, 14); // Newly added
    assert.equal(dstCfg.userSettings.remoteControlHostname, "DST-PC"); // Not polluted by source device-only field

    const allowLines = fs
      .readFileSync(dstEnv.paths.browserAllowlistPath, "utf8")
      .trim()
      .split(/\r?\n/);
    assert.deepEqual(allowLines, ["github.com", "internal.local", "example.com"]);

    // Re-running diff should show almost identical state
    const diff2 = diffExtrasWithLocal(extrasRoot, dstEnv.paths);
    assert.equal(diff2.knowledge[0].status, "identical");

    fs.rmSync(insp.workDir, { recursive: true, force: true });
  } finally {
    srcEnv.cleanup();
    dstEnv.cleanup();
  }
});
