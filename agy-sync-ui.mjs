#!/usr/bin/env node
/**
 * Antigravity History & Memory Sync Tool (Web UI entry point)
 * Zero external dependencies, requires Node.js >= 22.5
 */

import { spawn } from "node:child_process";
import { APP_VERSION } from "./src/core/version.mjs";
import { checkNodeVersion } from "./src/core/paths.mjs";
import { createAppServer } from "./src/server/index.mjs";
import { createRemoteController } from "./src/server/routes-remote.mjs";

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    port: 37421,
    openBrowser: true,
    agyDir: undefined,
    geminiDir: undefined,
    skipProcessCheck: false,
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--port" && args[i + 1]) {
      opts.port = Number(args[++i]) || 37421;
    } else if (a === "--no-open") {
      opts.openBrowser = false;
    } else if (a === "--agy-dir" && args[i + 1]) {
      opts.agyDir = args[++i];
    } else if (a === "--gemini-dir" && args[i + 1]) {
      opts.geminiDir = args[++i];
    } else if (a === "--skip-process-check") {
      opts.skipProcessCheck = true;
    } else if (a === "-v" || a === "--version") {
      console.log(`v${APP_VERSION}`);
      process.exit(0);
    } else if (a === "-h" || a === "--help") {
      console.log(`
Antigravity 历史会话与记忆同步工具 (Web UI) v${APP_VERSION}

用法：
  node agy-sync-ui.mjs [选项]

选项：
  -v, --version         显示当前版本号
  --port <端口>         指定本地监听端口（默认 37421，被占用自动递增）
  --no-open             启动后不自动打开系统浏览器
  --agy-dir <目录>      自定义 .gemini/antigravity 目录
  --gemini-dir <目录>   自定义 .gemini 根目录
  --skip-process-check  跳过 Antigravity 运行中进程检查（不建议）
`);
      process.exit(0);
    }
  }
  return opts;
}

function openUrlInBrowser(url) {
  try {
    if (process.platform === "win32") {
      spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    // ignore browser launch failure
  }
}

async function main() {
  try {
    checkNodeVersion();
  } catch (err) {
    console.error(`[错误] ${err.message}`);
    process.exit(1);
  }

  const opts = parseArgs(process.argv);
  const app = await createAppServer({
    port: opts.port,
    overrides: { agyDir: opts.agyDir, geminiDir: opts.geminiDir },
    skipProcessCheck: opts.skipProcessCheck,
    remoteRouterFactory: (ctx) => createRemoteController(ctx),
  });

  console.log("=========================================================");
  console.log(`  Antigravity 历史会话与记忆同步工具 (Web UI) v${APP_VERSION}`);
  console.log("=========================================================");
  console.log(`  本地访问地址: ${app.url}`);
  console.log(`  数据目录    : ${app.ctx.paths.agyDir}`);
  console.log("  按 Ctrl+C 退出服务\n");

  if (opts.openBrowser) {
    openUrlInBrowser(app.url);
  }

  const shutdown = async () => {
    console.log("\n正在关闭服务与临时隧道...");
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[启动失败]", err);
  process.exit(1);
});
