import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createSandboxEnv, seedConversation } from "./helpers/sandbox.mjs";
import { createAppServer } from "../src/server/index.mjs";
import { createRemoteController } from "../src/server/routes-remote.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("Web REST API 端到端冒烟测试：静态页、列表、预览、导出ZIP、删除/恢复回收站", async () => {
  const env = createSandboxEnv("agy_http_");
  seedConversation(env.paths, { id: "c1", title: "测试 Web API 会话", userBody: "hello web api" });

  const app = await createAppServer({
    port: 0,
    overrides: { geminiDir: env.paths.geminiDir },
    skipProcessCheck: true,
    remoteRouterFactory: (ctx) => createRemoteController(ctx),
  });

  try {
    // 1) Static homepage is accessible
    const htmlResp = await fetch(`${app.url}/`);
    assert.equal(htmlResp.status, 200);
    const html = await htmlResp.text();
    assert.ok(html.includes("Antigravity Sync"));

    // 2) Status and conversation list
    const status = await (await fetch(`${app.url}/api/status`)).json();
    assert.equal(status.counts.conversations, 1);

    const list = await (await fetch(`${app.url}/api/conversations?search=web`)).json();
    assert.equal(list.filtered, 1);
    assert.equal(list.items[0].conversation_id, "c1");

    // 3) Conversation preview
    const tr = await (await fetch(`${app.url}/api/conversations/c1/transcript`)).json();
    assert.equal(tr.exists, true);
    assert.equal(tr.messages.length, 2);

    // 4) Export .zip
    const zipResp = await fetch(`${app.url}/api/export/zip`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conversationIds: ["c1"], modules: { memory: true } }),
    });
    assert.equal(zipResp.status, 200);
    assert.equal(zipResp.headers.get("content-type"), "application/zip");
    const zipBuf = Buffer.from(await zipResp.arrayBuffer());
    assert.ok(zipBuf.length > 100);

    // 5) Move to trash -> one-click restore
    const delRes = await (
      await fetch(`${app.url}/api/conversations/delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: ["c1"] }),
      })
    ).json();
    assert.equal(delRes.ok, true);

    const trashList = await (await fetch(`${app.url}/api/trash`)).json();
    assert.equal(trashList.items.length, 1);

    const restoreRes = await (
      await fetch(`${app.url}/api/trash/${encodeURIComponent(delRes.trash.trashId)}/restore`, {
        method: "POST",
      })
    ).json();
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.result.restoredCount, 1);
  } finally {
    await app.close();
    env.cleanup();
  }
});

test("原 CLI 向下兼容回归测试：export -> import --dry-run -> import", () => {
  const srcEnv = createSandboxEnv("agy_cli_src_");
  const dstEnv = createSandboxEnv("agy_cli_dst_");
  const outDir = path.join(srcEnv.rootDir, "cli_export");

  try {
    seedConversation(srcEnv.paths, { id: "cli1", title: "CLI 回归测试会话" });

    const cliScript = path.join(REPO_ROOT, "agy-sync.mjs");
    const expOut = execFileSync(
      process.execPath,
      [cliScript, "export", "--out", outDir, "--agy-dir", srcEnv.paths.agyDir, "--skip-process-check"],
      { encoding: "utf8" }
    );
    assert.ok(expOut.includes("共导出 1 条历史会话记录"));
    assert.equal(fs.existsSync(path.join(outDir, "conversation_summaries.db")), true);

    const dryOut = execFileSync(
      process.execPath,
      [
        cliScript,
        "import",
        "--from",
        outDir,
        "--agy-dir",
        dstEnv.paths.agyDir,
        "--dry-run",
        "--no-prompt",
        "--skip-process-check",
      ],
      { encoding: "utf8" }
    );
    assert.ok(dryOut.includes("预演完成"));

    const impOut = execFileSync(
      process.execPath,
      [
        cliScript,
        "import",
        "--from",
        outDir,
        "--agy-dir",
        dstEnv.paths.agyDir,
        "--no-prompt",
        "--skip-process-check",
      ],
      { encoding: "utf8" }
    );
    assert.ok(impOut.includes("新增会话摘要 1 条"));
  } finally {
    srcEnv.cleanup();
    dstEnv.cleanup();
  }
});
