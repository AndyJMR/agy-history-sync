import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSandboxEnv, seedConversation } from "./helpers/sandbox.mjs";
import {
  applyImportFromDir,
  exportBundleToDir,
  exportBundleToZipBuffer,
  inspectImportSource,
} from "../src/core/sync-engine.mjs";
import { listConversations } from "../src/core/db.mjs";
import { readConversationTranscript } from "../src/core/transcript.mjs";

test("选择性导出 .zip + 父子联动 + 差异识别 + 工作区同名推荐 + Dry-Run + 正式合并与同 ID 更新", () => {
  const srcEnv = createSandboxEnv("agy_src_");
  const dstEnv = createSandboxEnv("agy_dst_");

  try {
    // Source machine: parent p1 -> child c1; standalone s2; newer shared1
    seedConversation(srcEnv.paths, {
      id: "p1",
      title: "父会话重构",
      workspaceUris: '["file:///d%3A/OldWork/demo-app"]',
      projectId: "old-proj",
      stepCount: 20,
      lastModified: "2026-12-05T10:00:00Z",
    });
    seedConversation(srcEnv.paths, {
      id: "c1",
      title: "子代理任务",
      parentId: "p1",
      workspaceUris: '["file:///d%3A/OldWork/demo-app"]',
      projectId: "old-proj",
      stepCount: 5,
      lastModified: "2026-12-05T10:05:00Z",
    });
    seedConversation(srcEnv.paths, {
      id: "s2",
      title: "不导出的会话",
      workspaceUris: '["file:///d%3A/OldWork/other"]',
      projectId: "other-proj",
    });
    seedConversation(srcEnv.paths, {
      id: "shared1",
      title: "共享会话（源机更新版）",
      workspaceUris: '["file:///d%3A/OldWork/demo-app"]',
      projectId: "old-proj",
      stepCount: 30,
      lastModified: "2026-12-06T12:00:00Z",
      userBody: "updated keyword xyz",
      convDbContent: "new-sqlite-content-shared1",
    });

    // Target machine: existing same-name folder project demo-app (different path), plus older shared1
    seedConversation(dstEnv.paths, {
      id: "shared1",
      title: "共享会话（旧版）",
      workspaceUris: '["file:///e%3A/NewCode/demo-app"]',
      projectId: "new-proj",
      stepCount: 10,
      lastModified: "2026-12-01T08:00:00Z",
      userBody: "old keyword abc",
      convDbContent: "old-sqlite-content-shared1",
    });

    // 1) Selective export: select only p1 and shared1; should auto-include c1 and exclude s2
    const { zipBuffer, expandedIds } = exportBundleToZipBuffer(srcEnv.paths, {
      conversationIds: ["p1", "shared1"],
    });
    assert.deepEqual(new Set(expandedIds), new Set(["p1", "c1", "shared1"]));

    // 2) Target machine inspects .zip diff and workspace recommendations
    const insp = inspectImportSource(zipBuffer, dstEnv.paths);
    assert.equal(insp.diff.summary.onlySourceCount, 2); // p1, c1
    assert.equal(insp.diff.summary.sourceNewerCount, 1); // shared1

    const demoMapping = insp.workspaceMappings.find((m) => m.folderName === "demo-app");
    assert.ok(demoMapping);
    assert.equal(demoMapping.matchType, "recommended");
    assert.equal(demoMapping.recommendedTarget.project_id, "new-proj");

    const workspaceRemap = {
      [demoMapping.sourceKey]: {
        workspace_uris: demoMapping.recommendedTarget.workspace_uris,
        project_id: demoMapping.recommendedTarget.project_id,
      },
    };

    // 3) Dry-Run preview: verify zero modifications
    const dryRes = applyImportFromDir(
      insp.workDir,
      dstEnv.paths,
      {
        selectedNewIds: ["p1"], // Intentionally pass only parent ID to verify c1 is auto-included
        selectedUpdateIds: ["shared1"],
        workspaceRemap,
      },
      { dryRun: true, skipProcessCheck: true }
    );
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.dbResult.newIds.length, 2);
    assert.equal(dryRes.dbResult.updateIds.length, 1);
    assert.equal(listConversations(dstEnv.paths).total, 1); // Target DB untouched

    // 4) Actual merge
    const realRes = applyImportFromDir(
      insp.workDir,
      dstEnv.paths,
      {
        selectedNewIds: ["p1"],
        selectedUpdateIds: ["shared1"],
        workspaceRemap,
      },
      { dryRun: false, skipProcessCheck: true }
    );
    assert.equal(realRes.dbResult.sumInserted, 2);
    assert.equal(realRes.dbResult.sumUpdated, 1);
    assert.ok(realRes.backupId);

    // Verify merge result: total 3, workspace remapped, FTS has no duplicates and matches new terms
    const listAfter = listConversations(dstEnv.paths);
    assert.equal(listAfter.total, 3);
    const p1 = listAfter.items.find((i) => i.conversation_id === "p1");
    assert.equal(p1.project_id, "new-proj");
    assert.equal(p1.child_count, 1);

    const searchNew = listConversations(dstEnv.paths, { search: "xyz" });
    assert.equal(searchNew.filtered, 1);
    assert.equal(searchNew.items[0].conversation_id, "shared1");

    const db = new DatabaseSync(dstEnv.paths.summariesDb, { readOnly: true });
    const ftsCount = db
      .prepare("SELECT COUNT(*) AS c FROM conversations_fts WHERE conversation_id = 'shared1'")
      .get().c;
    db.close();
    assert.equal(ftsCount, 1);

    // Verify old file was backed up and new file overwrote it
    assert.equal(
      fs.readFileSync(path.join(dstEnv.paths.conversationsDir, "shared1.db"), "utf8"),
      "new-sqlite-content-shared1"
    );
    assert.equal(
      fs.readFileSync(
        path.join(realRes.backupDir, "overwritten_conversations", "conversations", "shared1.db"),
        "utf8"
      ),
      "old-sqlite-content-shared1"
    );

    // Verify transcript parsing
    const tr = readConversationTranscript(dstEnv.paths, "shared1");
    assert.equal(tr.exists, true);
    assert.equal(tr.messages.length, 2);
    assert.equal(tr.messages[0].role, "user");
    assert.equal(tr.messages[0].content, "updated keyword xyz");

    // Clean up temporary extraction directory
    fs.rmSync(insp.workDir, { recursive: true, force: true });
  } finally {
    srcEnv.cleanup();
    dstEnv.cleanup();
  }
});

test("兼容旧版 CLI 导出的文件夹格式 agy_export_*", () => {
  const srcEnv = createSandboxEnv("agy_legacy_src_");
  const dstEnv = createSandboxEnv("agy_legacy_dst_");
  const legacyDir = path.join(srcEnv.rootDir, "agy_export_20261210_120000");

  try {
    seedConversation(srcEnv.paths, { id: "legacy1", title: "旧版导出会话" });
    exportBundleToDir(srcEnv.paths, legacyDir);

    const insp = inspectImportSource(legacyDir, dstEnv.paths);
    assert.equal(insp.isTemp, false);
    assert.equal(insp.diff.summary.onlySourceCount, 1);

    const res = applyImportFromDir(insp.workDir, dstEnv.paths, {}, { skipProcessCheck: true });
    assert.equal(res.dbResult.sumInserted, 1);
    assert.equal(listConversations(dstEnv.paths).total, 1);
  } finally {
    srcEnv.cleanup();
    dstEnv.cleanup();
  }
});
