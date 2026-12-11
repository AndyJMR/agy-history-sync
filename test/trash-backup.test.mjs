import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createSandboxEnv, seedConversation } from "./helpers/sandbox.mjs";
import {
  emptyTrash,
  listTrashItems,
  moveConversationsToTrash,
  purgeTrashItem,
  restoreTrashItem,
} from "../src/core/trash.mjs";
import { listBackups, rollbackBackup } from "../src/core/backup.mjs";
import { applyImportFromDir, exportBundleToZipBuffer, inspectImportSource } from "../src/core/sync-engine.mjs";
import { listConversations } from "../src/core/db.mjs";

test("安全回收站：删除父会话联动子会话，恢复后 BLOB 与 FTS 100% 无损", () => {
  const env = createSandboxEnv("agy_trash_");
  try {
    const rawBlob = Buffer.from([0x01, 0x02, 0x03, 0xff, 0xfe, 0xab, 0xcd]);
    seedConversation(env.paths, { id: "parent1", title: "父会话", rawBlob, userBody: "important secret" });
    seedConversation(env.paths, { id: "child1", title: "子会话", parentId: "parent1" });
    seedConversation(env.paths, { id: "keep1", title: "保留会话" });

    // Deleting parent1 -> automatically includes child1
    const meta = moveConversationsToTrash(env.paths, ["parent1"], { skipProcessCheck: true });
    assert.equal(meta.count, 2);
    assert.equal(listConversations(env.paths).total, 1);
    assert.equal(fs.existsSync(path.join(env.paths.conversationsDir, "parent1.db")), false);
    assert.equal(fs.existsSync(path.join(env.paths.conversationsDir, "child1.db")), false);

    const trashList = listTrashItems(env.paths);
    assert.equal(trashList.length, 1);
    assert.equal(trashList[0].trashId, meta.trashId);

    // One-click restore
    const restoreRes = restoreTrashItem(env.paths, meta.trashId, { skipProcessCheck: true });
    assert.equal(restoreRes.restoredCount, 2);
    assert.equal(listConversations(env.paths).total, 3);
    assert.equal(listTrashItems(env.paths).length, 0);
    assert.equal(fs.existsSync(path.join(env.paths.conversationsDir, "parent1.db")), true);

    // Verify raw_summary BLOB bytes are 100% identical
    const db = new DatabaseSync(env.paths.summariesDb, { readOnly: true });
    const row = db
      .prepare("SELECT raw_summary FROM conversation_summaries WHERE conversation_id = 'parent1'")
      .get();
    const ftsHit = db
      .prepare("SELECT conversation_id FROM conversations_fts WHERE conversations_fts MATCH 'secret'")
      .all();
    db.close();
    assert.deepEqual(Buffer.from(row.raw_summary), rawBlob);
    assert.equal(ftsHit.length, 1);

    // Test permanent delete and empty trash
    const m2 = moveConversationsToTrash(env.paths, ["keep1"], { skipProcessCheck: true });
    purgeTrashItem(env.paths, m2.trashId);
    assert.equal(listTrashItems(env.paths).length, 0);

    moveConversationsToTrash(env.paths, ["parent1"], { skipProcessCheck: true });
    const emptied = emptyTrash(env.paths);
    assert.equal(emptied.purgedCount, 1);
    assert.equal(listTrashItems(env.paths).length, 0);
  } finally {
    env.cleanup();
  }
});

test("合并备份与一键回滚索引库及被覆盖会话旧文件", () => {
  const srcEnv = createSandboxEnv("agy_bk_src_");
  const dstEnv = createSandboxEnv("agy_bk_dst_");

  try {
    seedConversation(dstEnv.paths, {
      id: "s1",
      title: "原始版本",
      lastModified: "2026-12-01T00:00:00Z",
      convDbContent: "original-db-bytes",
    });
    seedConversation(srcEnv.paths, {
      id: "s1",
      title: "新版覆盖",
      lastModified: "2026-12-05T00:00:00Z",
      convDbContent: "updated-db-bytes",
    });
    seedConversation(srcEnv.paths, { id: "s2", title: "新增会话" });

    const { zipBuffer } = exportBundleToZipBuffer(srcEnv.paths);
    const insp = inspectImportSource(zipBuffer, dstEnv.paths);

    const mergeRes = applyImportFromDir(
      insp.workDir,
      dstEnv.paths,
      { selectedNewIds: ["s2"], selectedUpdateIds: ["s1"] },
      { skipProcessCheck: true }
    );
    assert.equal(listConversations(dstEnv.paths).total, 2);
    assert.equal(
      fs.readFileSync(path.join(dstEnv.paths.conversationsDir, "s1.db"), "utf8"),
      "updated-db-bytes"
    );

    const backups = listBackups(dstEnv.paths);
    assert.equal(backups.length, 1);
    assert.equal(backups[0].backupId, mergeRes.backupId);

    // One-click rollback
    rollbackBackup(dstEnv.paths, mergeRes.backupId, { skipProcessCheck: true });
    const afterRollback = listConversations(dstEnv.paths);
    assert.equal(afterRollback.total, 1);
    assert.equal(afterRollback.items[0].title, "原始版本");
    assert.equal(
      fs.readFileSync(path.join(dstEnv.paths.conversationsDir, "s1.db"), "utf8"),
      "original-db-bytes"
    );

    fs.rmSync(insp.workDir, { recursive: true, force: true });
  } finally {
    srcEnv.cleanup();
    dstEnv.cleanup();
  }
});
