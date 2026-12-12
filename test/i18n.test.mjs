import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { MESSAGES as CORE_MESSAGES, runWithLang } from "../src/core/i18n.mjs";
import { MESSAGES as WEB_MESSAGES } from "../src/web/i18n.js";
import { safeResolveInside } from "../src/core/paths.mjs";
import { diagnoseCloudflaredExit } from "../src/server/tunnel.mjs";
import { createRemoteController, formatRemoteFetchError } from "../src/server/routes-remote.mjs";
import { createAppServer } from "../src/server/index.mjs";
import { createSandboxEnv } from "./helpers/sandbox.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("多语言字典完整性：前后端 en 与 zh 键集合完全一致", () => {
  const coreEnKeys = Object.keys(CORE_MESSAGES.en).sort();
  const coreZhKeys = Object.keys(CORE_MESSAGES.zh).sort();
  assert.deepEqual(coreEnKeys, coreZhKeys);

  const webEnKeys = Object.keys(WEB_MESSAGES.en).sort();
  const webZhKeys = Object.keys(WEB_MESSAGES.zh).sort();
  assert.deepEqual(webEnKeys, webZhKeys);
});

test("核心与服务端函数支持 runWithLang 动态切换中英文错误提示", () => {
  assert.throws(
    () => runWithLang("en", () => safeResolveInside("/tmp", "../evil")),
    /directory traversal detected/i
  );
  assert.throws(
    () => runWithLang("zh", () => safeResolveInside("/tmp", "../evil")),
    /检测到目录穿越/
  );

  const enDiag = runWithLang("en", () =>
    diagnoseCloudflaredExit(1, "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed")
  );
  assert.match(enDiag.message, /rate-limited/i);

  const zhDiag = runWithLang("zh", () =>
    diagnoseCloudflaredExit(1, "quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed")
  );
  assert.match(zhDiag.message, /限流/);

  const cause = Object.assign(new Error("connect ETIMEDOUT 172.18.0.1:37521"), { code: "ETIMEDOUT" });
  const fetchErr = new TypeError("fetch failed", { cause });
  const enNet = runWithLang("en", () => formatRemoteFetchError(fetchErr, "http://172.18.0.1:37521"));
  assert.match(enNet.message, /timed out/i);
  assert.match(enNet.message, /virtual adapter IP/i);
});

test("HTTP 接口根据 X-Agy-Lang 请求头返回对应语言的错误提示", async () => {
  const env = createSandboxEnv("agy_i18n_http_");
  const app = await createAppServer({
    port: 0,
    overrides: { geminiDir: env.paths.geminiDir },
    skipProcessCheck: true,
    remoteRouterFactory: (ctx) => createRemoteController(ctx),
  });
  try {
    const enResp = await fetch(`${app.url}/api/remote/host/tunnel/start`, {
      method: "POST",
      headers: { "X-Agy-Lang": "en" },
    });
    const enData = await enResp.json();
    assert.equal(enResp.status, 400);
    assert.match(enData.error, /Remote Host Mode/i);

    const zhResp = await fetch(`${app.url}/api/remote/host/tunnel/start`, {
      method: "POST",
      headers: { "X-Agy-Lang": "zh" },
    });
    const zhData = await zhResp.json();
    assert.equal(zhResp.status, 400);
    assert.match(zhData.error, /请先开启远程同步主机模式/);

    const en404 = await fetch(`${app.url}/api/nonexistent`, {
      headers: { "X-Agy-Lang": "en" },
    });
    const en404Data = await en404.json();
    assert.equal(en404.status, 404);
    assert.match(en404Data.error, /Unknown endpoint/i);
  } finally {
    await app.close();
    env.cleanup();
  }
});

test("CLI 入口支持 --lang en / --lang zh 切换帮助输出语言", () => {
  const cliEn = execFileSync(process.execPath, [path.join(REPO_ROOT, "agy-sync.mjs"), "--help", "--lang", "en"], {
    encoding: "utf8",
  });
  assert.match(cliEn, /Usage:/);
  assert.match(cliEn, /Common Options:/);

  const cliZh = execFileSync(process.execPath, [path.join(REPO_ROOT, "agy-sync.mjs"), "--help", "--lang", "zh"], {
    encoding: "utf8",
  });
  assert.match(cliZh, /用法：/);
  assert.match(cliZh, /常用选项：/);

  const uiEn = execFileSync(process.execPath, [path.join(REPO_ROOT, "agy-sync-ui.mjs"), "--help", "--lang", "en"], {
    encoding: "utf8",
  });
  assert.match(uiEn, /Usage:/);

  const uiZh = execFileSync(process.execPath, [path.join(REPO_ROOT, "agy-sync-ui.mjs"), "--help", "--lang", "zh"], {
    encoding: "utf8",
  });
  assert.match(uiZh, /用法：/);
});

test("前端静态翻译不会将已加载的 sidebar-agy-dir 覆盖回 Loading...", () => {
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, "src/web/index.html"), "utf8");
  const sidebarDirMatch = indexHtml.match(/<[^>]*id="sidebar-agy-dir"[^>]*>/);
  assert.ok(sidebarDirMatch, "应存在 #sidebar-agy-dir 元素");
  assert.doesNotMatch(sidebarDirMatch[0], /\bdata-i18n=/, "#sidebar-agy-dir 不应绑定 data-i18n 以免切换语言被覆盖回 Loading...");

  const appJs = fs.readFileSync(path.join(REPO_ROOT, "src/web/app.js"), "utf8");
  assert.match(appJs, /updateSidebarDirUI\(appState\.status\)/);
});
