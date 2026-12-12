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
import { setDefaultLang, t } from "./src/core/i18n.mjs";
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
      console.error(t("cli.guardBlocked", { processes: err.processes.join(", ") }));
      console.error(t("cli.guardHintHeader"));
      console.error(t("cli.guardStep1"));
      console.error(t("cli.guardStep2"));
      console.error(t("cli.guardStep3"));
      process.exit(2);
    }
    throw err;
  }
}

async function runExport(opts) {
  handleWriteGuard(opts.skipProcessCheck);
  const paths = resolveDataPaths({ agyDir: opts.agyDir });

  if (!fs.existsSync(paths.summariesDb)) {
    console.error(t("cli.exportDbNotFound", { path: paths.summariesDb }));
    process.exit(1);
  }

  const outDir = path.resolve(
    opts.out || path.join(process.cwd(), `agy_export_${formatTimestamp()}`)
  );

  console.log(t("cli.exportStarting"));
  console.log(t("cli.exportSrcDir", { dir: paths.agyDir }));
  console.log(t("cli.exportOutDir", { dir: outDir }));

  const res = exportBundleToDir(paths, outDir);
  console.log(t("cli.exportStep1"));
  console.log(
    t("cli.exportStep2", {
      count: res.stats.convStats.copied,
      size: formatBytes(res.stats.convStats.bytes),
    })
  );
  console.log(
    t("cli.exportStep3", {
      count: res.stats.brainStats.copied,
      size: formatBytes(res.stats.brainStats.bytes),
    })
  );
  console.log(
    t("cli.exportStep4", {
      count: res.stats.annoStats.copied,
      size: formatBytes(res.stats.annoStats.bytes),
    })
  );

  console.log(t("cli.exportDone", { count: res.meta.totalConversations }));
  console.log(t("cli.exportCopyHint", { dir: outDir }));
}

async function runImport(opts, rl) {
  if (!opts.dryRun) {
    handleWriteGuard(opts.skipProcessCheck);
  }

  const paths = resolveDataPaths({ agyDir: opts.agyDir });
  if (!fs.existsSync(paths.summariesDb)) {
    console.error(t("cli.importTargetDbNotFound", { path: paths.summariesDb }));
    process.exit(1);
  }

  console.log(opts.dryRun ? t("cli.importDryRunHeader") : t("cli.importStartHeader"));
  console.log(t("cli.importFrom", { path: path.resolve(opts.from) }));
  console.log(t("cli.importLocalDir", { dir: paths.agyDir }));

  const insp = inspectImportSource(opts.from, paths);
  try {
    const { summary } = insp.diff;
    console.log(t("cli.diffHeader"));
    console.log(t("cli.diffLocalTotal", { count: summary.localTotal }));
    console.log(t("cli.diffSourceTotal", { count: summary.sourceTotal }));
    console.log(t("cli.diffWillAdd", { count: summary.onlySourceCount }));
    console.log(t("cli.diffWillSkip", { count: summary.sourceTotal - summary.onlySourceCount }));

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
        console.log(t("cli.remapDetected", { count: unmatched.length }));
        const wantMap = (await rl.question(t("cli.remapAsk"))).trim().toLowerCase();

        if (wantMap === "y" || wantMap === "yes") {
          console.log(t("cli.remapLocalList"));
          insp.dstWorkspaces.forEach((w, idx) => {
            console.log(
              t("cli.remapLocalItem", {
                index: idx + 1,
                display: w.displayPath || w.workspace_uris,
                projectId: w.project_id || t("cli.remapNone"),
                count: w.count,
              })
            );
          });
          console.log(t("cli.remapKeepOriginal"));

          for (const u of unmatched) {
            const recHint = u.recommendedTarget
              ? t("cli.remapRecommended", { name: u.recommendedTarget.projectName })
              : "";
            const ans = (
              await rl.question(
                t("cli.remapPrompt", {
                  display: u.displayPath || u.workspace_uris,
                  count: u.count,
                  rec: recHint,
                  max: insp.dstWorkspaces.length,
                })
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
      console.log(t("cli.importStep1Dry"));
    } else {
      console.log(t("cli.importStep1Done", { dir: res.backupDir }));
    }

    const s = res.newFileStats;
    const dryTag = opts.dryRun ? t("cli.importDryTag") : "";
    console.log(
      [
        t("cli.importStep2Header", { dryTag }),
        t("cli.importStep2Row", {
          label: "conversations/",
          copied: s.conversations.copied,
          skipped: s.conversations.skipped,
          size: formatBytes(s.conversations.bytes),
        }),
        t("cli.importStep2Row", {
          label: "brain/        ",
          copied: s.brain.copied,
          skipped: s.brain.skipped,
          size: formatBytes(s.brain.bytes),
        }),
        t("cli.importStep2Row", {
          label: "annotations/  ",
          copied: s.annotations.copied,
          skipped: s.annotations.skipped,
          size: formatBytes(s.annotations.bytes),
        }),
      ].join("\n")
    );

    if (opts.dryRun) {
      console.log(t("cli.importStep3Dry", { count: res.dbResult.newIds.length }));
      console.log(t("cli.importStep4Dry"));
      console.log(t("cli.importDryDone"));
      return;
    }

    const remapSuffix =
      res.dbResult.remappedRows > 0
        ? t("cli.importRemapSuffix", { count: res.dbResult.remappedRows })
        : "";
    console.log(
      t("cli.importStep3Done", {
        sum: res.dbResult.sumInserted,
        fts: res.dbResult.ftsInserted,
        par: res.dbResult.parInserted,
        remapSuffix,
      })
    );
    console.log(t("cli.importStep4Done"));
    console.log(t("cli.importAllDone"));
    console.log(t("cli.importRollbackHint", { dir: res.backupDir }));
  } finally {
    if (insp.isTemp) {
      removePathSafe(insp.workDir);
    }
  }
}

function parseArgs(argv) {
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--lang" && args[i + 1]) {
      setDefaultLang(args[i + 1]);
      i++;
    }
  }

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
    } else if (a === "--lang" && args[i + 1]) {
      i++;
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
  console.log(t("cli.help", { version: APP_VERSION }));
}

async function runInteractive() {
  const rl = readline.createInterface({ input, output });
  try {
    console.log("==================================================");
    console.log(t("cli.menuTitle", { version: APP_VERSION }));
    console.log("==================================================");
    console.log(t("cli.menuWarn"));
    console.log(t("cli.menuOpt1"));
    console.log(t("cli.menuOpt2"));
    console.log(t("cli.menuOpt3"));
    console.log(t("cli.menuOpt0"));

    const choice = (await rl.question(t("cli.menuPrompt"))).trim();
    if (choice === "1") {
      const defaultOut = path.join(process.cwd(), `agy_export_${formatTimestamp()}`);
      const outInput = (await rl.question(t("cli.menuExportDirPrompt", { defaultOut }))).trim();
      await runExport({ out: outInput || defaultOut, skipProcessCheck: false });
    } else if (choice === "2" || choice === "3") {
      const fromInput = (await rl.question(t("cli.menuImportPathPrompt")))
        .trim()
        .replace(/^["']|["']$/g, "");
      if (!fromInput) {
        console.error(t("cli.menuMissingImportPath"));
        process.exit(1);
      }
      await runImport({ from: fromInput, dryRun: choice === "3", noPrompt: false, skipProcessCheck: false }, rl);
    } else {
      console.log(t("cli.menuExited"));
    }
  } finally {
    rl.close();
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

  if (opts.cmd === "version") {
    console.log(`v${APP_VERSION}`);
  } else if (opts.cmd === "help") {
    printHelp();
  } else if (opts.cmd === "export") {
    await runExport(opts);
  } else if (opts.cmd === "import") {
    if (!opts.from) {
      console.error(t("cli.importMissingFromArg"));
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
  console.error(t("cli.unexpectedErrorPrefix"), err);
  process.exit(1);
});
