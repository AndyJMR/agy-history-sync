import { AsyncLocalStorage } from "node:async_hooks";

const langStorage = new AsyncLocalStorage();

export function normalizeLang(raw) {
  if (!raw || typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower.startsWith("zh")) return "zh";
  if (lower.startsWith("en")) return "en";
  return null;
}

export function detectSystemLang() {
  const envCandidates = [
    process.env.AGY_SYNC_LANG,
    process.env.LC_ALL,
    process.env.LC_MESSAGES,
    process.env.LANG,
  ];
  for (const cand of envCandidates) {
    const parsed = normalizeLang(cand);
    if (parsed) return parsed;
  }
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    const parsed = normalizeLang(locale);
    if (parsed) return parsed;
  } catch {
    // ignore
  }
  return "en";
}

let defaultLang = detectSystemLang();

export function getDefaultLang() {
  return defaultLang;
}

export function setDefaultLang(lang) {
  const normalized = normalizeLang(lang);
  if (normalized) {
    defaultLang = normalized;
  }
  return defaultLang;
}

export function getLang() {
  return langStorage.getStore() || defaultLang;
}

export function runWithLang(lang, fn) {
  const normalized = normalizeLang(lang) || getLang();
  return langStorage.run(normalized, fn);
}

export function detectRequestLang(req) {
  const headerLang = normalizeLang(req?.headers?.["x-agy-lang"]);
  if (headerLang) return headerLang;
  const accept = String(req?.headers?.["accept-language"] || "");
  if (accept) {
    for (const part of accept.split(",")) {
      const code = part.split(";")[0]?.trim();
      const parsed = normalizeLang(code);
      if (parsed) return parsed;
    }
  }
  return defaultLang;
}

export const MESSAGES = {
  en: {
    // Core: paths & node version
    "core.nodeVersionTooOld":
      "Current Node.js version is v{current}; requires >= v{minMajor}.{minMinor} (built-in node:sqlite).",
    "core.invalidPathEmpty": "Invalid path: path cannot be empty.",
    "core.invalidPathNullByte": "Invalid path: contains null byte.",
    "core.invalidPathAbsolute": "Invalid path: absolute path is not allowed ({path}).",
    "core.invalidPathTraversal": "Invalid path: directory traversal detected ({path}).",
    "core.invalidPathEscape": "Invalid path: target escapes base directory ({path}).",

    // Core: process guard
    "core.antigravityRunning": "Detected running Antigravity process(es): {processes}",

    // Core: db & workspace & memory & transcript
    "core.uncategorized": "Uncategorized",
    "core.untitledConversation": "(Untitled conversation)",
    "core.unnamedWorkspace": "(Unnamed workspace)",
    "core.sourceSummariesDbNotFound": "Source index database not found: {path}",
    "core.memGroupGlobalMemory": "Global Memory & Knowledge",
    "core.memGroupRulesSkills": "Global Rules & Skills",
    "core.memGroupMcpPrefs": "MCP & Global Preferences",
    "core.transcriptTruncated": "\n... (truncated, original length {length} chars)",
    "core.invalidConversationId": "Invalid conversation ID.",

    // Core: backup
    "core.invalidBackupId": "Invalid backup ID.",
    "core.backupDirNotFound": "Backup directory not found: {id}",
    "core.backupMissingDb": "Backup is missing conversation_summaries.db: {id}",

    // Core: trash
    "core.noConversationsSelected": "No conversations selected for deletion.",
    "core.summariesDbNotFound": "Index database not found: {path}",
    "core.noValidConversationIds": "No valid conversation IDs found.",
    "core.selectedConversationsNotFound": "Selected conversations do not exist in the index database.",
    "core.invalidTrashId": "Invalid trash ID.",
    "core.trashEntryNotFound": "Trash entry not found: {id}",
    "core.trashSnapshotCorrupted": "Trash snapshot is corrupted (missing snapshot.db): {id}",

    // Core: sync engine
    "core.exportDirNotEmpty": "Export target directory already exists and is not empty: {path}",
    "core.importPathNotFound": "Import path does not exist: {path}",
    "core.unsupportedImportFormat": "Unsupported import source format: {path}",
    "core.invalidImportSource": "Invalid import source.",
    "core.importMissingDbOrExtras": "Neither conversation_summaries.db nor extras/ directory was found in the import bundle.",
    "core.targetSummariesDbNotFound":
      "Target machine is missing {path}. Please install and launch Antigravity once to initialize the directory, then close it and run again.",

    // Core: zip
    "core.zipInvalidEntryName": "Invalid ZIP entry name: {name}",
    "core.zipInvalidEntryTraversal": "Invalid ZIP entry name (path traversal): {name}",
    "core.zipTooSmall": "Invalid ZIP file: file is too small.",
    "core.zipMissingEocd": "Invalid ZIP file: End of Central Directory signature not found.",
    "core.zipTooManyEntries": "ZIP entry count exceeds limit ({count} > {max}).",
    "core.zipCdOutOfBounds": "Invalid ZIP file: Central Directory is out of bounds.",
    "core.zipCdHeaderCorrupt": "Invalid ZIP file: Central Directory header is corrupted.",
    "core.zipIllegalPath": "ZIP contains an illegal path: {name}",
    "core.zipPathTraversal": "ZIP contains a path traversal attempt: {name}",
    "core.zipTotalSizeExceeded": "ZIP extracted total size exceeds safety limit ({max} bytes).",
    "core.zipLocalHeaderCorrupt": "ZIP entry local header is corrupted: {name}",
    "core.zipEntryDataOutOfBounds": "ZIP entry data is out of bounds: {name}",
    "core.zipUnsupportedMethod": "Unsupported ZIP compression method ({method}): {name}",
    "core.zipLengthMismatch": "ZIP entry uncompressed length mismatch: {name}",
    "core.zipCrcMismatch": "ZIP entry CRC32 checksum mismatch: {name}",

    // Server: http-utils & index & routes-local
    "server.bodyTooLarge": "Request body exceeds size limit ({max} bytes).",
    "server.invalidJsonBody": "Request body is not valid JSON.",
    "server.remoteApiUnavailable": "Remote sync API is not enabled or route does not exist.",
    "server.unknownEndpoint": "Unknown endpoint: {method} {path}",
    "server.exportFileExpired": "Export file has expired or does not exist. Please generate it again.",
    "server.emptyZipUpload": "Uploaded ZIP file is empty.",
    "server.missingImportPath": "Please provide a local folder or .zip file path.",
    "server.importSessionExpired": "Import session has expired or does not exist. Please reload the import bundle.",

    // Server: routes-remote
    "remote.errConnRefused":
      "Unable to connect to {baseUrl} (connection refused ECONNREFUSED). Verify that the remote Host Mode is active, the port is correct, and the firewall allows it.",
    "remote.errTimeout":
      "Connection to {baseUrl} timed out ({code}). Verify both computers are on the same LAN (or connected via Tailscale / public tunnel) and that port {port} is allowed by the remote firewall.",
    "remote.errUnreachable":
      "Unable to reach {baseUrl} (network unreachable {code}). Verify both computers are on the same LAN or virtual network.",
    "remote.errDns": "Unable to resolve remote address {baseUrl} ({code}). Check the hostname or network connection.",
    "remote.errReset": "Connection to {baseUrl} was unexpectedly closed ({code}).",
    "remote.errGeneric": "Unable to connect to {baseUrl} ({detail}).",
    "remote.errNetworkFallback": "network request failed",
    "remote.errVirtualIpHint":
      " Hint: {hostname} appears to be a Docker / WSL / VM or proxy virtual adapter IP that cannot be reached from another computer. Select a real LAN IP (e.g. 192.168.x.x / 10.x.x.x) on the host or use the public tunnel.",
    "remote.tokenExpired": "Pairing token has expired or Host Mode is not active.",
    "remote.tokenInvalid": "Invalid pairing token.",
    "remote.pushSessionNotFound": "Push session does not exist or has already ended.",
    "remote.unknownPeerEndpoint": "Unknown remote peer endpoint.",
    "remote.requestFailed": "Remote request failed ({status}).",
    "remote.jobCancelled": "Sync job was cancelled.",
    "remote.stageInit": "Initializing sync job...",
    "remote.stagePullMeta": "Pulling index database and memory config...",
    "remote.stagePullBatch": "Pulling conversation batch ({current}/{total})...",
    "remote.stageAnalyzeLarge": "Analyzing file chunks for large conversation {id}...",
    "remote.stagePullLargeChunk": "Pulling large conversation file chunk ({current}/{total})...",
    "remote.stageMergeLocal": "Safely merging locally in a single transaction...",
    "remote.stagePullDone": "Pull & merge completed",
    "remote.stageConnectPeer": "Connecting to remote host and checking process safety...",
    "remote.stagePushMeta": "Pushing index database and memory config...",
    "remote.stagePushBatch": "Pushing conversation batch ({current}/{total})...",
    "remote.stagePushLargeChunk": "Pushing large conversation file chunk ({current}/{total})...",
    "remote.stageMergeRemote": "Safely merging on remote host in a single transaction...",
    "remote.stagePushDone": "Push & merge completed",
    "remote.stageCancelled": "Cancelled",
    "remote.stageFailed": "Sync failed",
    "remote.hostNotActive": "Host Mode is not active.",
    "remote.hostNotActiveForTunnel": "Please start Remote Host Mode before starting the public tunnel.",
    "remote.missingUrlOrToken": "Please provide both Remote URL and Pairing Token.",
    "remote.invalidUrlFormat": "Invalid Remote URL format. Please enter a complete http(s)://IP:port URL.",
    "remote.jobNotFound": "Sync job not found.",

    // Server: tunnel
    "tunnel.rateLimited":
      "Cloudflare temporary tunnel rate-limited (HTTP 429): too many requests from your current egress IP or shared proxy node. Try switching proxy nodes, temporarily disabling a shared proxy for direct connection, retrying later, or connecting via LAN / Tailscale.",
    "tunnel.networkError": "Unable to reach Cloudflare tunnel service. Please check your network or proxy settings.",
    "tunnel.exited": "cloudflared exited unexpectedly (code={code}).",
    "tunnel.detailSuffix": " (Details: {detail})",
    "tunnel.timeout": "Timed out waiting for cloudflared to allocate a temporary public URL ({seconds}s).",
    "tunnel.installGuideWin":
      "cloudflared not detected. Install via `winget install Cloudflare.cloudflared`, or place cloudflared.exe / cloudflared-windows-amd64.exe in the tool root directory.",
    "tunnel.installGuideMac":
      "cloudflared not detected. Install via `brew install cloudflared`, or place the cloudflared binary in the tool root directory.",
    "tunnel.installGuideLinux":
      "cloudflared not detected. Please install cloudflared or place the binary in the tool root directory.",

    // CLI: common & agy-sync-ui
    "cli.errorPrefix": "[Error]",
    "cli.unexpectedErrorPrefix": "[Unexpected Error]",
    "cli.startupFailedPrefix": "[Startup Failed]",
    "cli.uiTitle": "Antigravity History & Memory Sync Tool (Web UI) v{version}",
    "cli.uiHelp": `
Antigravity History & Memory Sync Tool (Web UI) v{version}

Usage:
  node agy-sync-ui.mjs [options]

Options:
  -v, --version         Show version number
  --port <port>         Local listening port (default 37421, auto-increments if busy)
  --no-open             Do not open the system browser automatically
  --agy-dir <dir>       Custom .gemini/antigravity directory
  --gemini-dir <dir>    Custom .gemini root directory
  --lang <en|zh>        CLI output language (default auto-detected)
  --skip-process-check  Skip running Antigravity process check (not recommended)
`,
    "cli.uiLocalUrl": "  Local URL   : {url}",
    "cli.uiDataDir": "  Data Dir    : {dir}",
    "cli.uiPressCtrlC": "  Press Ctrl+C to stop the server\n",
    "cli.uiShuttingDown": "\nShutting down server and temporary tunnel...",

    // CLI: agy-sync
    "cli.guardBlocked": "\n[Safety Guard] Detected running Antigravity process(es): {processes}",
    "cli.guardHintHeader": "To prevent SQLite database locking or WAL corruption, please:",
    "cli.guardStep1": "  1. Completely quit the Antigravity desktop app (including system tray icon);",
    "cli.guardStep2": "  2. Confirm Antigravity.exe and language_server.exe are no longer running;",
    "cli.guardStep3": "  3. Then run this tool again.\n",
    "cli.exportDbNotFound": "[Error] Index database not found: {path}",
    "cli.exportStarting": "\nExporting Antigravity conversation history...",
    "cli.exportSrcDir": "  Source Dir  : {dir}",
    "cli.exportOutDir": "  Output Dir  : {dir}\n",
    "cli.exportStep1": "  [1/4] Exported clean index database conversation_summaries.db",
    "cli.exportStep2": "  [2/4] Exported conversations/: {count} file(s) ({size})",
    "cli.exportStep3": "  [3/4] Exported brain/        : {count} file(s) ({size})",
    "cli.exportStep4": "  [4/4] Exported annotations/  : {count} file(s) ({size})",
    "cli.exportDone": "\n[Done] Exported {count} conversation record(s).",
    "cli.exportCopyHint": "Copy this entire folder along with this script to the target machine:\n  {dir}\n",
    "cli.importTargetDbNotFound":
      "[Error] Target machine is missing {path}.\nPlease install and launch Antigravity once to initialize the directory, then close it and run this tool again.",
    "cli.importDryRunHeader": "\n[Dry-Run Mode - No files will be modified]",
    "cli.importStartHeader": "\nSafely merging Antigravity conversation history...",
    "cli.importFrom": "  Import Source : {path}",
    "cli.importLocalDir": "  Local Dir     : {dir}\n",
    "cli.diffHeader": "Database comparison result:",
    "cli.diffLocalTotal": "  Local conversations  : {count}",
    "cli.diffSourceTotal": "  Bundle conversations : {count}",
    "cli.diffWillAdd": "  New to merge         : {count}",
    "cli.diffWillSkip": "  Already exists (skip): {count}\n",
    "cli.remapDetected": "Detected {count} imported workspace(s) with different path/ID from local projects:",
    "cli.remapAsk": "Remap these imported conversations to existing local projects? (y/N, default N keeps original): ",
    "cli.remapLocalList": "\nExisting local projects:",
    "cli.remapLocalItem": "  [{index}] {display}  (project_id: {projectId}, {count} existing)",
    "cli.remapNone": "none",
    "cli.remapKeepOriginal": "  [0] Keep original without remapping\n",
    "cli.remapRecommended": " [Recommended: {name}]",
    "cli.remapPrompt": "Source workspace {display} ({count}){rec} -> map to local project [0-{max}] (default 0): ",
    "cli.importStep1Dry": "[1/4] (Dry-Run) Would back up local index database and cache files before merging",
    "cli.importStep1Done": "[1/4] Backed up local index and cache to: {dir}",
    "cli.importStep2Header": "[2/4] Incremental directory merge{dryTag}:",
    "cli.importDryTag": " (Dry-Run)",
    "cli.importStep2Row": "      {label}: +{copied} new, {skipped} skipped ({size})",
    "cli.importStep3Dry": "[3/4] (Dry-Run) Would merge {count} record(s) into conversation_summaries.db in one transaction",
    "cli.importStep4Dry": "[4/4] (Dry-Run) Would move agyhub_summaries_proto.pb cache to refresh sidebar on next launch",
    "cli.importDryDone": "\n[Dry-Run Complete] No files were modified. Remove --dry-run to apply the merge.\n",
    "cli.importStep3Done":
      "[3/4] Database merge complete: +{sum} summaries, +{fts} search index, +{par} parent-child links{remapSuffix}",
    "cli.importRemapSuffix": ", {count} remapped",
    "cli.importStep4Done":
      "[4/4] Cleared old sidebar cache agyhub_summaries_proto.pb (backup saved; will rebuild automatically on next launch)",
    "cli.importAllDone": "\n[All Done] You can now reopen Antigravity to view the merged conversation history!",
    "cli.importRollbackHint": "To restore the pre-merge state, use Web UI one-click rollback or copy back from:\n  {dir}\n",
    "cli.help": `
Antigravity History Cross-Machine Migration & Safe Merge Tool (CLI) v{version}

Usage:
  node agy-sync.mjs                                         Interactive menu
  node agy-sync.mjs export [--out <output-dir>]             Export local conversation history bundle
  node agy-sync.mjs import --from <dir-or-.zip> [options]   Safely merge imported bundle locally
  node agy-sync-ui.mjs                                      Start local Web UI & Remote Sync

Common Options:
  -v, --version         Show version number
  --dry-run             Preview stats only; do not modify any files or databases
  --no-prompt           Non-interactive mode; skip workspace remap prompts
  --agy-dir <dir>       Manually specify .gemini/antigravity directory (auto-detected by default)
  --lang <en|zh>        CLI output language (default auto-detected)
  --skip-process-check  Skip running Antigravity process check (not recommended)
`,
    "cli.menuTitle": "  Antigravity History Migration & Safe Merge Tool v{version}",
    "cli.menuWarn": "Please make sure the Antigravity client is completely closed before proceeding.\n",
    "cli.menuOpt1": "  [1] Export local conversation history (run on old machine)",
    "cli.menuOpt2": "  [2] Merge & import bundle             (run on new machine, never overwrites existing)",
    "cli.menuOpt3": "  [3] Dry-run merge & import            (preview stats only, modifies nothing)",
    "cli.menuOpt0": "  [0] Exit\n",
    "cli.menuPrompt": "Choose an action [0-3]: ",
    "cli.menuExportDirPrompt": "Enter output directory (press Enter for default {defaultOut}): ",
    "cli.menuImportPathPrompt": "Drag or paste import path (.zip or folder containing conversation_summaries.db): ",
    "cli.menuMissingImportPath": "[Error] No import path provided.",
    "cli.menuExited": "Exited.",
    "cli.importMissingFromArg": "[Error] import command requires --from <export-dir-or-.zip>",
  },
  zh: {
    // Core: paths & node version
    "core.nodeVersionTooOld":
      "当前 Node.js 版本为 v{current}，需要 >= v{minMajor}.{minMinor}（内置 node:sqlite）。",
    "core.invalidPathEmpty": "非法路径：路径不能为空",
    "core.invalidPathNullByte": "非法路径：包含空字节",
    "core.invalidPathAbsolute": "非法路径：不允许绝对路径 ({path})",
    "core.invalidPathTraversal": "非法路径：检测到目录穿越 ({path})",
    "core.invalidPathEscape": "非法路径：目标越界 ({path})",

    // Core: process guard
    "core.antigravityRunning": "检测到 Antigravity 相关进程仍在运行：{processes}",

    // Core: db & workspace & memory & transcript
    "core.uncategorized": "未分类",
    "core.untitledConversation": "(无标题会话)",
    "core.unnamedWorkspace": "(未命名工作区)",
    "core.sourceSummariesDbNotFound": "未找到源索引数据库：{path}",
    "core.memGroupGlobalMemory": "全局记忆与知识库",
    "core.memGroupRulesSkills": "全局 Rules 与 Skills",
    "core.memGroupMcpPrefs": "MCP 与全局偏好",
    "core.transcriptTruncated": "\n... (已截断，原长 {length} 字符)",
    "core.invalidConversationId": "无效的会话 ID",

    // Core: backup
    "core.invalidBackupId": "无效的备份 ID",
    "core.backupDirNotFound": "备份目录不存在：{id}",
    "core.backupMissingDb": "备份中缺少 conversation_summaries.db：{id}",

    // Core: trash
    "core.noConversationsSelected": "未选择任何要删除的会话",
    "core.summariesDbNotFound": "未找到索引数据库：{path}",
    "core.noValidConversationIds": "未找到有效的会话 ID",
    "core.selectedConversationsNotFound": "所选会话在索引库中不存在",
    "core.invalidTrashId": "无效的回收站 ID",
    "core.trashEntryNotFound": "回收站条目不存在：{id}",
    "core.trashSnapshotCorrupted": "回收站快照损坏，缺少 snapshot.db：{id}",

    // Core: sync engine
    "core.exportDirNotEmpty": "导出目标目录已存在且非空：{path}",
    "core.importPathNotFound": "导入路径不存在：{path}",
    "core.unsupportedImportFormat": "不支持的导入来源格式：{path}",
    "core.invalidImportSource": "无效的导入来源",
    "core.importMissingDbOrExtras": "导入包中未找到 conversation_summaries.db 或 extras/ 目录",
    "core.targetSummariesDbNotFound":
      "目标电脑未找到 {path}。请先在目标电脑安装并启动一次 Antigravity 初始化目录，退出后再运行。",

    // Core: zip
    "core.zipInvalidEntryName": "非法 ZIP 条目名: {name}",
    "core.zipInvalidEntryTraversal": "非法 ZIP 条目名（路径穿越）: {name}",
    "core.zipTooSmall": "无效的 ZIP 文件：文件过小",
    "core.zipMissingEocd": "无效的 ZIP 文件：未找到 End of Central Directory 签名",
    "core.zipTooManyEntries": "ZIP 条目数超限 ({count} > {max})",
    "core.zipCdOutOfBounds": "无效的 ZIP 文件：Central Directory 越界",
    "core.zipCdHeaderCorrupt": "无效的 ZIP 文件：Central Directory 头损坏",
    "core.zipIllegalPath": "ZIP 包含非法路径：{name}",
    "core.zipPathTraversal": "ZIP 包含路径穿越攻击：{name}",
    "core.zipTotalSizeExceeded": "ZIP 解压总大小超过安全限制 ({max} bytes)",
    "core.zipLocalHeaderCorrupt": "ZIP 条目本地头损坏：{name}",
    "core.zipEntryDataOutOfBounds": "ZIP 条目数据越界：{name}",
    "core.zipUnsupportedMethod": "不支持的 ZIP 压缩方式 ({method})：{name}",
    "core.zipLengthMismatch": "ZIP 条目解压长度不匹配：{name}",
    "core.zipCrcMismatch": "ZIP 条目 CRC32 校验失败：{name}",

    // Server: http-utils & index & routes-local
    "server.bodyTooLarge": "请求体超过大小限制 ({max} bytes)",
    "server.invalidJsonBody": "请求体不是合法的 JSON 格式",
    "server.remoteApiUnavailable": "远程同步接口未启用或路径不存在",
    "server.unknownEndpoint": "未知接口：{method} {path}",
    "server.exportFileExpired": "导出文件已过期或不存在，请重新生成",
    "server.emptyZipUpload": "上传的 ZIP 文件为空",
    "server.missingImportPath": "请提供本地文件夹或 .zip 文件路径",
    "server.importSessionExpired": "导入会话已过期或不存在，请重新加载导入包",

    // Server: routes-remote
    "remote.errConnRefused":
      "无法连接到 {baseUrl}（连接被拒绝 ECONNREFUSED）。请确认远端已开启主机模式、端口正确且防火墙未拦截。",
    "remote.errTimeout":
      "连接 {baseUrl} 超时（{code}）。请确认两台电脑在同一局域网（或已连接 Tailscale / 公网隧道），并检查远端防火墙是否放行端口 {port}。",
    "remote.errUnreachable":
      "无法到达 {baseUrl}（网络不可达 {code}）。请确认两台电脑处于同一局域网或组网环境中。",
    "remote.errDns": "无法解析远端地址 {baseUrl}（{code}）。请检查域名或网络连接是否正常。",
    "remote.errReset": "与 {baseUrl} 的连接被意外断开（{code}）。",
    "remote.errGeneric": "无法连接到 {baseUrl}（{detail}）。",
    "remote.errNetworkFallback": "网络请求失败",
    "remote.errVirtualIpHint":
      " 提示：{hostname} 可能是 Docker / WSL / 虚拟机或代理的虚拟网卡地址，无法跨电脑直连；请在主机端「局域网/组网直连地址」中改选真实局域网 IP（如 192.168.x.x / 10.x.x.x）或使用公网隧道。",
    "remote.tokenExpired": "配对令牌已过期或主机模式未开启",
    "remote.tokenInvalid": "配对令牌无效",
    "remote.pushSessionNotFound": "推送会话不存在或已结束",
    "remote.unknownPeerEndpoint": "未知远端接口",
    "remote.requestFailed": "远端请求失败 ({status})",
    "remote.jobCancelled": "同步任务已取消",
    "remote.stageInit": "初始化同步任务...",
    "remote.stagePullMeta": "拉取索引库与记忆配置...",
    "remote.stagePullBatch": "拉取会话批次 ({current}/{total})...",
    "remote.stageAnalyzeLarge": "分析大历史会话 {id} 的文件分片...",
    "remote.stagePullLargeChunk": "按文件分片拉取大历史会话 ({current}/{total})...",
    "remote.stageMergeLocal": "正在本机单事务安全合并...",
    "remote.stagePullDone": "拉取合并完成",
    "remote.stageConnectPeer": "连接远端并检查进程安全状态...",
    "remote.stagePushMeta": "推送索引库与记忆配置...",
    "remote.stagePushBatch": "推送会话批次 ({current}/{total})...",
    "remote.stagePushLargeChunk": "按文件分片推送大历史会话 ({current}/{total})...",
    "remote.stageMergeRemote": "远端单事务安全合并中...",
    "remote.stagePushDone": "推送合并完成",
    "remote.stageCancelled": "已取消",
    "remote.stageFailed": "同步失败",
    "remote.hostNotActive": "主机模式尚未开启",
    "remote.hostNotActiveForTunnel": "请先开启远程同步主机模式，再拉起公网隧道",
    "remote.missingUrlOrToken": "请提供远端地址和配对令牌",
    "remote.invalidUrlFormat": "远端地址格式无效，请检查是否填写了完整的 http(s)://IP:端口",
    "remote.jobNotFound": "任务不存在",

    // Server: tunnel
    "tunnel.rateLimited":
      "Cloudflare 临时隧道限流 (HTTP 429)：当前出口 IP 请求过于频繁或共享代理节点被 Cloudflare 限流。请尝试切换代理节点、临时关闭公共代理改用直连、稍后重试，或使用局域网 / Tailscale 等组网地址直连。",
    "tunnel.networkError": "无法连接 Cloudflare 临时隧道服务，请检查当前网络或代理设置。",
    "tunnel.exited": "cloudflared 提前退出 (code={code})",
    "tunnel.detailSuffix": "（原始信息：{detail}）",
    "tunnel.timeout": "等待 cloudflared 分配临时公网地址超时（{seconds}秒）",
    "tunnel.installGuideWin":
      "未检测到 cloudflared。可通过 winget install Cloudflare.cloudflared 安装，或下载 cloudflared.exe / cloudflared-windows-amd64.exe 放置到本工具根目录。",
    "tunnel.installGuideMac":
      "未检测到 cloudflared。可通过 brew install cloudflared 安装，或将可执行文件放置到本工具根目录。",
    "tunnel.installGuideLinux": "未检测到 cloudflared。请安装 cloudflared 或将其放置到本工具根目录。",

    // CLI: common & agy-sync-ui
    "cli.errorPrefix": "[错误]",
    "cli.unexpectedErrorPrefix": "[未预期错误]",
    "cli.startupFailedPrefix": "[启动失败]",
    "cli.uiTitle": "Antigravity 历史会话与记忆同步工具 (Web UI) v{version}",
    "cli.uiHelp": `
Antigravity 历史会话与记忆同步工具 (Web UI) v{version}

用法：
  node agy-sync-ui.mjs [选项]

选项：
  -v, --version         显示当前版本号
  --port <端口>         指定本地监听端口（默认 37421，被占用自动递增）
  --no-open             启动后不自动打开系统浏览器
  --agy-dir <目录>      自定义 .gemini/antigravity 目录
  --gemini-dir <目录>   自定义 .gemini 根目录
  --lang <en|zh>        指定命令行输出语言（默认自动检测）
  --skip-process-check  跳过 Antigravity 运行中进程检查（不建议）
`,
    "cli.uiLocalUrl": "  本地访问地址: {url}",
    "cli.uiDataDir": "  数据目录    : {dir}",
    "cli.uiPressCtrlC": "  按 Ctrl+C 退出服务\n",
    "cli.uiShuttingDown": "\n正在关闭服务与临时隧道...",

    // CLI: agy-sync
    "cli.guardBlocked": "\n[安全拦截] 检测到 Antigravity 相关进程仍在运行：{processes}",
    "cli.guardHintHeader": "为避免 SQLite 数据库被占用或 WAL 日志未落盘导致损坏，请先：",
    "cli.guardStep1": "  1. 完全退出 Antigravity 桌面端（包括右下角托盘图标）；",
    "cli.guardStep2": "  2. 确认任务管理器中已无 Antigravity.exe 和 language_server.exe；",
    "cli.guardStep3": "  3. 然后重新运行本工具。\n",
    "cli.exportDbNotFound": "[错误] 未找到索引数据库：{path}",
    "cli.exportStarting": "\n开始导出 Antigravity 历史会话...",
    "cli.exportSrcDir": "  源目录  : {dir}",
    "cli.exportOutDir": "  导出目录: {dir}\n",
    "cli.exportStep1": "  [1/4] 已导出干净的索引库 conversation_summaries.db",
    "cli.exportStep2": "  [2/4] 已导出 conversations/: {count} 个文件 ({size})",
    "cli.exportStep3": "  [3/4] 已导出 brain/        : {count} 个文件 ({size})",
    "cli.exportStep4": "  [4/4] 已导出 annotations/  : {count} 个文件 ({size})",
    "cli.exportDone": "\n[完成] 共导出 {count} 条历史会话记录。",
    "cli.exportCopyHint": "请将以下整个文件夹与本脚本一起复制到目标电脑：\n  {dir}\n",
    "cli.importTargetDbNotFound":
      "[错误] 目标电脑未找到 {path}。\n请先在目标电脑安装并启动一次 Antigravity（初始化目录），退出后再运行本工具。",
    "cli.importDryRunHeader": "\n[预演模式 Dry-Run - 不修改任何文件]",
    "cli.importStartHeader": "\n开始安全合并 Antigravity 历史会话...",
    "cli.importFrom": "  导入来源  : {path}",
    "cli.importLocalDir": "  本机目录  : {dir}\n",
    "cli.diffHeader": "数据库对比结果：",
    "cli.diffLocalTotal": "  本机现有会话  : {count} 条",
    "cli.diffSourceTotal": "  导入包内会话  : {count} 条",
    "cli.diffWillAdd": "  将新增合并会话: {count} 条",
    "cli.diffWillSkip": "  已存在自动跳过: {count} 条\n",
    "cli.remapDetected": "检测到导入会话中有 {count} 个工作区与本机现有项目路径/ID 不同：",
    "cli.remapAsk": "是否要将这些导入会话重新归类到本机已有项目下？(y/N，默认 N 保留原路径): ",
    "cli.remapLocalList": "\n本机已有项目列表：",
    "cli.remapLocalItem": "  [{index}] {display}  (project_id: {projectId}, 现有 {count} 条)",
    "cli.remapNone": "无",
    "cli.remapKeepOriginal": "  [0] 保持原样不映射\n",
    "cli.remapRecommended": " [推荐: {name}]",
    "cli.remapPrompt": "源工作区 {display} ({count} 条){rec} -> 映射到本机项目编号 [0-{max}] (默认 0): ",
    "cli.importStep1Dry": "[1/4] (预演) 正式执行时将自动备份本机索引库与缓存文件",
    "cli.importStep1Done": "[1/4] 已备份本机索引与缓存至：{dir}",
    "cli.importStep2Header": "[2/4] 目录增量合并{dryTag}：",
    "cli.importDryTag": "（预演）",
    "cli.importStep2Row": "      {label}: 新增 {copied} 个，跳过 {skipped} 个 ({size})",
    "cli.importStep3Dry": "[3/4] (预演) 将在事务内合并 {count} 条记录到 conversation_summaries.db",
    "cli.importStep4Dry": "[4/4] (预演) 将移走 agyhub_summaries_proto.pb 缓存，以便下次启动自动刷新列表",
    "cli.importDryDone": "\n[预演完成] 未修改任何文件。确认无误后去掉 --dry-run 即可正式合并。\n",
    "cli.importStep3Done":
      "[3/4] 数据库合并完成：新增会话摘要 {sum} 条，搜索索引 {fts} 条，父子关系 {par} 条{remapSuffix}",
    "cli.importRemapSuffix": "，工作区重映射 {count} 条",
    "cli.importStep4Done": "[4/4] 已清理旧侧边栏缓存 agyhub_summaries_proto.pb（备份已保存，重启后自动重建）",
    "cli.importAllDone": "\n[全部完成] 现在可以重新打开 Antigravity 查看合并后的历史会话！",
    "cli.importRollbackHint": "如需恢复到合并前状态，可使用 Web UI 一键回滚或拷回备份：\n  {dir}\n",
    "cli.help": `
Antigravity 历史会话跨电脑迁移 & 安全合并工具 (CLI) v{version}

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
  --lang <en|zh>        指定命令行输出语言（默认自动检测）
  --skip-process-check  跳过 Antigravity 运行中进程检查（不建议）
`,
    "cli.menuTitle": "  Antigravity 历史会话 跨电脑迁移 & 安全合并工具 v{version}",
    "cli.menuWarn": "操作前请确保 Antigravity 客户端已完全退出。\n",
    "cli.menuOpt1": "  [1] 导出本机历史会话（在旧电脑上执行）",
    "cli.menuOpt2": "  [2] 合并导入会话包  （在新电脑上执行，不覆盖已有会话）",
    "cli.menuOpt3": "  [3] 预演合并导入    （Dry-Run，只统计不修改任何文件）",
    "cli.menuOpt0": "  [0] 退出\n",
    "cli.menuPrompt": "请选择操作 [0-3]: ",
    "cli.menuExportDirPrompt": "请输入导出目录（直接回车使用默认 {defaultOut}）: ",
    "cli.menuImportPathPrompt": "请拖入或粘贴导入包路径（支持 .zip 或包含 conversation_summaries.db 的文件夹）: ",
    "cli.menuMissingImportPath": "[错误] 未提供导入包路径。",
    "cli.menuExited": "已退出。",
    "cli.importMissingFromArg": "[错误] import 命令必须提供 --from <导出目录或.zip>",
  },
};

export function t(key, params = {}, langOverride = null) {
  const lang = normalizeLang(langOverride) || getLang();
  const dict = MESSAGES[lang] || MESSAGES.en;
  let str = dict[key] ?? MESSAGES.en[key] ?? key;
  for (const [k, v] of Object.entries(params)) {
    str = str.replaceAll(`{${k}}`, String(v ?? ""));
  }
  return str;
}
