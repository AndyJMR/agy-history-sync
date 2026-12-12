#!/usr/bin/env node
/**
 * Antigravity History & Memory Sync Tool (Web UI entry point)
 * Zero external dependencies, requires Node.js >= 22.5
 */

import { spawn } from "node:child_process";
import { APP_VERSION } from "./src/core/version.mjs";
import { setDefaultLang, t } from "./src/core/i18n.mjs";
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
    lang: undefined,
  };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--lang" && args[i + 1]) {
      opts.lang = args[i + 1];
      setDefaultLang(opts.lang);
      i++;
    }
  }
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
    } else if (a === "--lang" && args[i + 1]) {
      i++;
    } else if (a === "--skip-process-check") {
      opts.skipProcessCheck = true;
    } else if (a === "-v" || a === "--version") {
      console.log(`v${APP_VERSION}`);
      process.exit(0);
    } else if (a === "-h" || a === "--help") {
      console.log(t("cli.uiHelp", { version: APP_VERSION }));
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
  const opts = parseArgs(process.argv);
  try {
    checkNodeVersion();
  } catch (err) {
    console.error(`${t("cli.errorPrefix")} ${err.message}`);
    process.exit(1);
  }

  const app = await createAppServer({
    port: opts.port,
    overrides: { agyDir: opts.agyDir, geminiDir: opts.geminiDir },
    skipProcessCheck: opts.skipProcessCheck,
    remoteRouterFactory: (ctx) => createRemoteController(ctx),
  });

  console.log("=========================================================");
  console.log(`  ${t("cli.uiTitle", { version: APP_VERSION })}`);
  console.log("=========================================================");
  console.log(t("cli.uiLocalUrl", { url: app.url }));
  console.log(t("cli.uiDataDir", { dir: app.ctx.paths.agyDir }));
  console.log(t("cli.uiPressCtrlC"));

  if (opts.openBrowser) {
    openUrlInBrowser(app.url);
  }

  const shutdown = async () => {
    console.log(t("cli.uiShuttingDown"));
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(t("cli.startupFailedPrefix"), err);
  process.exit(1);
});
