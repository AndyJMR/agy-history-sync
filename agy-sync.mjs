#!/usr/bin/env node
/**
 * Antigravity History Cross-Machine Migration & Safe Merge Tool (CLI)
 * Requires Node.js >= 22.5 (uses built-in node:sqlite, zero third-party dependencies)
 *
 * Usage:
 *   node agy-sync.mjs                                    # Interactive menu (suitable for double-clicking .bat)
 *   node agy-sync.mjs export [--out <output-dir>]        # Export local conversation history bundle
 *   node agy-sync.mjs import --from <export-dir-or-.zip> [--dry-run] [--no-prompt]
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { APP_VERSION } from "./src/core/version.mjs";
import {
  checkNodeVersion,
  formatBytes,
  formatTimestamp,
  removePathSafe,
  resolveDataPaths,
} from "./src/core/paths.mjs";
import { AntigravityRunningError, assertCanWrite } from "./src/core/process-guard.mjs";
import {
  applyImportFromDir,
  exportBundleToDir,
  inspectImportSource,
} from "./src/core/sync-engine.mjs";

function handleWriteGuard(skipCheck) {
  try {
    assertCanWrite({ skipProcessCheck: skipCheck });
  } catch (err) {
    if (err instanceof AntigravityRunningError) {
      console.error("\n[安全拦截] 检测到 Antigravity 相关进程仍在运行：", err.processes.join(", "));
      console.error("为避免 SQLite 数据库被占用或 WAL 日志未落盘导致损坏，请先：");
      console.error("  1. 完全退出 Antigravity 桌面端（包括右下角托盘图标）；");
      console.error("  2. 确认任务管理器中已无 Antigravity.exe 和 language_server.exe；");
      console.error("  3. 然后重新运行本工具。\n");
      process.exit(2);
    }
    throw err;
  }
}

async function runExport(opts) {
  handleWriteGuard(opts.skipProcessCheck);
  const paths = resolveDataPaths({ agyDir: opts.agyDir });

  if (!fs.existsSync(paths.summariesDb)) {
    console.error(`[错误] 未找到索引数据库：${paths.summariesDb}`);
    process.exit(1);
  }

  const outDir = path.resolve(
    opts.out || path.join(process.cwd(), `agy_export_${formatTimestamp()}`)
  );

  console.log(`\n开始导出 Antigravity 历史会话...`);
  console.log(`  源目录  : ${paths.agyDir}`);
  console.log(`  导出目录: ${outDir}\n`);

  const res = exportBundleToDir(paths, outDir);
  console.log(`  [1/4] 已导出干净的索引库 conversation_summaries.db`);
  console.log(
    `  [2/4] 已导出 conversations/: ${res.stats.convStats.copied} 个文件 (${formatBytes(res.stats.convStats.bytes)})`
  );
  console.log(
    `  [3/4] 已导出 brain/        : ${res.stats.brainStats.copied} 个文件 (${formatBytes(res.stats.brainStats.bytes)})`
  );
  console.log(
    `  [4/4] 已导出 annotations/  : ${res.stats.annoStats.copied} 个文件 (${formatBytes(res.stats.annoStats.bytes)})`
  );

  console.log(`\n[完成] 共导出 ${res.meta.totalConversations} 条历史会话记录。`);
  console.log(`请将以下整个文件夹与本脚本一起复制到目标电脑：\n  ${outDir}\n`);
}

async function runImport(opts, rl) {
  if (!opts.dryRun) {
    handleWriteGuard(opts.skipProcessCheck);
  }

  const paths = resolveDataPaths({ agyDir: opts.agyDir });
  if (!fs.existsSync(paths.summariesDb)) {
    console.error(
      `[错误] 目标电脑未找到 ${paths.summariesDb}。\n请先在目标电脑安装并启动一次 Antigravity（初始化目录），退出后再运行本工具。`
    );
    process.exit(1);
  }

  console.log(
    `\n${opts.dryRun ? "[预演模式 Dry-Run - 不修改任何文件]" : "开始安全合并 Antigravity 历史会话..."}`
  );
  console.log(`  导入来源  : ${path.resolve(opts.from)}`);
  console.log(`  本机目录  : ${paths.agyDir}\n`);

  const insp = inspectImportSource(opts.from, paths);
  try {
    const { summary } = insp.diff;
    console.log(`数据库对比结果：`);
    console.log(`  本机现有会话  : ${summary.localTotal} 条`);
    console.log(`  导入包内会话  : ${summary.sourceTotal} 条`);
    console.log(`  将新增合并会话: ${summary.onlySourceCount} 条`);
    console.log(`  已存在自动跳过: ${summary.sourceTotal - summary.onlySourceCount} 条\n`);

    const workspaceRemap = new Map();
    if (
      !opts.dryRun &&
      !opts.noPrompt &&
      rl &&
      summary.onlySourceCount > 0 &&
      insp.dstWorkspaces.length > 0
    ) {
      const unmatched = insp.workspaceMappings.filter((m) => m.matchType !== "exact");
      if (unmatched.length > 0) {
        console.log(`检测到导入会话中有 ${unmatched.length} 个工作区与本机现有项目路径/ID 不同：`);
        const wantMap = (
          await rl.question("是否要将这些导入会话重新归类到本机已有项目下？(y/N，默认 N 保留原路径): ")
        )
          .trim()
          .toLowerCase();

        if (wantMap === "y" || wantMap === "yes") {
          console.log("\n本机已有项目列表：");
          insp.dstWorkspaces.forEach((w, idx) => {
            console.log(
              `  [${idx + 1}] ${w.displayPath || w.workspace_uris}  (project_id: ${w.project_id || "无"}, 现有 ${w.count} 条)`
            );
          });
          console.log("  [0] 保持原样不映射\n");

          for (const u of unmatched) {
            const recHint = u.recommendedTarget
              ? ` [推荐: ${u.recommendedTarget.projectName}]`
              : "";
            const ans = (
              await rl.question(
                `源工作区 ${u.displayPath || u.workspace_uris} (${u.count} 条)${recHint} -> 映射到本机项目编号 [0-${insp.dstWorkspaces.length}] (默认 0): `
              )
            ).trim();
            const num = Number(ans);
            if (num >= 1 && num <= insp.dstWorkspaces.length) {
              const target = insp.dstWorkspaces[num - 1];
              workspaceRemap.set(u.sourceKey, {
                workspace_uris: target.workspace_uris,
                project_id: target.project_id,
              });
            }
          }
          console.log("");
        }
      }
    }

    const res = applyImportFromDir(
      insp.workDir,
      paths,
      { workspaceRemap },
      { dryRun: opts.dryRun, skipProcessCheck: opts.skipProcessCheck }
    );

    if (opts.dryRun) {
      console.log(`[1/4] (预演) 正式执行时将自动备份本机索引库与缓存文件`);
    } else {
      console.log(`[1/4] 已备份本机索引与缓存至：${res.backupDir}`);
    }

    const s = res.newFileStats;
    console.log(
      `[2/4] 目录增量合并${opts.dryRun ? "（预演）" : ""}：\n` +
        `      conversations/: 新增 ${s.conversations.copied} 个，跳过 ${s.conversations.skipped} 个 (${formatBytes(s.conversations.bytes)})\n` +
        `      brain/        : 新增 ${s.brain.copied} 个，跳过 ${s.brain.skipped} 个 (${formatBytes(s.brain.bytes)})\n` +
        `      annotations/  : 新增 ${s.annotations.copied} 个，跳过 ${s.annotations.skipped} 个 (${formatBytes(s.annotations.bytes)})`
    );

    if (opts.dryRun) {
      console.log(`[3/4] (预演) 将在事务内合并 ${res.dbResult.newIds.length} 条记录到 conversation_summaries.db`);
      console.log(`[4/4] (预演) 将移走 agyhub_summaries_proto.pb 缓存，以便下次启动自动刷新列表`);
      console.log(`\n[预演完成] 未修改任何文件。确认无误后去掉 --dry-run 即可正式合并。\n`);
      return;
    }

    console.log(
      `[3/4] 数据库合并完成：新增会话摘要 ${res.dbResult.sumInserted} 条，搜索索引 ${res.dbResult.ftsInserted} 条，父子关系 ${res.dbResult.parInserted} 条` +
        (res.dbResult.remappedRows > 0 ? `，工作区重映射 ${res.dbResult.remappedRows} 条` : "")
    );
    console.log(`[4/4] 已清理旧侧边栏缓存 agyhub_summaries_proto.pb（备份已保存，重启后自动重建）`);
    console.log(`\n[全部完成] 现在可以重新打开 Antigravity 查看合并后的历史会话！`);
    console.log(`如需恢复到合并前状态，可使用 Web UI 一键回滚或拷回备份：\n  ${res.backupDir}\n`);
  } finally {
    if (insp.isTemp) {
      removePathSafe(insp.workDir);
    }
  }
}

function parseArgs(argv) {
  const args = argv.slice(2);
  const cmd = args[0] && !args[0].startsWith("-") ? args[0] : "interactive";
  const opts = {
    cmd,
    out: null,
    from: null,
    agyDir: null,
    dryRun: false,
    noPrompt: false,
    skipProcessCheck: false,
  };

  for (let i = cmd === "interactive" ? 0 : 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--out" && args[i + 1]) {
      opts.out = args[++i];
    } else if (a === "--from" && args[i + 1]) {
      opts.from = args[++i];
    } else if (a === "--agy-dir" && args[i + 1]) {
      opts.agyDir = args[++i];
    } else if (a === "--dry-run") {
      opts.dryRun = true;
    } else if (a === "--no-prompt") {
      opts.noPrompt = true;
    } else if (a === "--skip-process-check") {
      opts.skipProcessCheck = true;
    } else if (a === "-v" || a === "--version") {
      opts.cmd = "version";
    } else if (a === "-h" || a === "--help") {
      opts.cmd = "help";
    }
  }
  return opts;
}

function printHelp() {
  console.log(`
Antigravity 历史会话跨电脑迁移 & 安全合并工具 (CLI) v${APP_VERSION}

用法：
  node agy-sync.mjs                                    交互式菜单
  node agy-sync.mjs export [--out <导出目录>]          导出本机历史会话包
  node agy-sync.mjs import --from <导出目录或.zip> [选项]  安全合并导入到本机
  node agy-sync-ui.mjs                                 启动本地 Web UI 管理与远程同步

常用选项：
  -v, --version         显示当前版本号
  --dry-run             仅预演统计，不修改任何文件或数据库
  --no-prompt           非交互模式，跳过工作区重映射询问
  --agy-dir <目录>      手动指定 .gemini/antigravity 目录（默认自动探测）
  --skip-process-check  跳过 Antigravity 运行中进程检查（不建议）
`);
}

async function runInteractive() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log("==================================================");
    console.log(`  Antigravity 历史会话 跨电脑迁移 & 安全合并工具 v${APP_VERSION}`);
    console.log("==================================================");
    console.log("操作前请确保 Antigravity 客户端已完全退出。\n");
    console.log("  [1] 导出本机历史会话（在旧电脑上执行）");
    console.log("  [2] 合并导入会话包  （在新电脑上执行，不覆盖已有会话）");
    console.log("  [3] 预演合并导入    （Dry-Run，只统计不修改任何文件）");
    console.log("  [0] 退出\n");

    const choice = (await rl.question("请选择操作 [0-3]: ")).trim();
    if (choice === "1") {
      const defaultOut = path.join(process.cwd(), `agy_export_${formatTimestamp()}`);
      const outInput = (await rl.question(`请输入导出目录（直接回车使用默认 ${defaultOut}）: `)).trim();
      await runExport({ out: outInput || defaultOut, skipProcessCheck: false });
    } else if (choice === "2" || choice === "3") {
      const fromInput = (
        await rl.question("请拖入或粘贴导入包路径（支持 .zip 或包含 conversation_summaries.db 的文件夹）: ")
      )
        .trim()
        .replace(/^["']|["']$/g, "");
      if (!fromInput) {
        console.error("[错误] 未提供导入包路径。");
        process.exit(1);
      }
      await runImport({ from: fromInput, dryRun: choice === "3", noPrompt: false, skipProcessCheck: false }, rl);
    } else {
      console.log("已退出。");
    }
  } finally {
    rl.close();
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

  if (opts.cmd === "version") {
    console.log(`v${APP_VERSION}`);
  } else if (opts.cmd === "help") {
    printHelp();
  } else if (opts.cmd === "export") {
    await runExport(opts);
  } else if (opts.cmd === "import") {
    if (!opts.from) {
      console.error("[错误] import 命令必须提供 --from <导出目录或.zip>");
      printHelp();
      process.exit(1);
    }
    const rl = opts.noPrompt || opts.dryRun ? null : readline.createInterface({ input, output });
    try {
      await runImport(opts, rl);
    } finally {
      if (rl) rl.close();
    }
  } else {
    await runInteractive();
  }
}

main().catch((err) => {
  console.error("[未预期错误]", err);
  process.exit(1);
});
