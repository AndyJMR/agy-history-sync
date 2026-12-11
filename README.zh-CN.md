[English](./README.md) | **简体中文**

# Antigravity 历史会话与记忆同步工具（Web UI + CLI）

**零外部依赖、开箱即用**（需 Node.js `>= 22.5`，使用内置 `node:sqlite`、`node:zlib`、`node:http`），无需 `npm install`，无需第三方云盘或 VPS，支持可视化管理本机 Antigravity 历史会话、分层同步记忆与配置，以及跨电脑双向增量同步。

---

## 快速开始（Web UI 版）

- **Windows**：双击 `agy-sync-ui.bat`
- **macOS / Linux**：双击 `agy-sync-ui.command` 或终端执行：
  ```bash
  node agy-sync-ui.mjs
  ```

启动后自动在默认浏览器打开 `http://127.0.0.1:37421`（端口被占用时自动递增）。支持命令行参数 `--port <端口>`、`--no-open`、`--agy-dir <自定义目录>`。

---

## 核心功能

### 1. 历史会话管理与预览
- 支持按标题、关键词（FTS5 全文索引）、工作区/项目、时间范围筛选与排序。
- **父子会话自动联动**：自动识别子代理会话，勾选、导出、同步或删除父会话时自动带上所有子会话，避免孤儿记录。
- **对话内容预览**：点击任意会话在右侧抽屉查看 `transcript.jsonl` 完整可读对话（支持折叠/显示工具调用）。

### 2. 安全回收站与合并回滚
- **安全回收站**：删除会话时先将记录以完整 SQLite 快照（含原始二进制 `BLOB` 与 FTS 索引）及关联文件移入 `_agy_sync_trash/`，随时可**一键无损恢复**或彻底清空释放空间。
- **合并自动备份**：每次导入合并或远程写入前自动备份索引库、被覆盖旧会话文件与受影响配置至 `_merge_backup_<时间戳>/`，支持在 UI 中**一键回滚**。

### 3. 选择性导出（`.zip`）与导入
- **单文件 `.zip` 导出**：支持勾选部分或全部会话，叠加分层记忆/配置模块（`GEMINI.md`、`knowledge/`、`rules/`、`skills/`、`mcp_config.json`、可迁移 `userSettings`、`browserAllowlist.txt`），浏览器直接下载。
- **差异导入与预演**：拖拽上传 `.zip`（同时兼容旧版 CLI 导出的 `agy_export_*` 文件夹），自动识别「新增」「源包较新」「一致」，自动推荐跨机同名项目工作区映射，支持先 **Dry-Run 预演**再正式合并。

### 4. 无 VPS / 无云盘的远程双向同步
- **双端口安全隔离**：本地管理界面永远仅绑定 `127.0.0.1`；开启「主机模式」时仅在独立端口暴露带 256-bit `X-Agy-Token` 鉴权与自动过期的 `/api/remote/peer/*` 接口。
- **局域网 / 组网直连**：支持局域网 IP、Tailscale、ZeroTier 直连，一键复制「连接凭据串（地址|令牌）」。
- **内置免账号公网隧道（`cloudflared`）**：若本机已安装 `cloudflared`（或将 `cloudflared.exe` 放在本工具目录），可一键拉起 `https://*.trycloudflare.com` 临时公网地址，跨公网直连双向同步。
- **自动分批流式传输**：单批自动控制在安全体积内（默认 25 MB），超大单条会话（> 60 MB）自动降级为按文件分片传输并组装，规避 Cloudflare 100 MB 单请求限制。

---

## 安全机制（读写分离）
- **只读不阻塞**：Antigravity 运行期间，可正常浏览会话列表、搜索预览、对比差异。
- **写前强检**：执行删除、恢复、导入合并、回滚、远程同步写入时，若检测到 `Antigravity` 或 `language_server` 进程仍在运行，自动弹出安全拦截提示并引导完全退出后「重新检测」，防止损坏 SQLite 数据库。

---

## CLI 命令行工具

原有的命令行与批处理脚本完全保留，底层已复用统一核心引擎：
- Windows 双击 `agy-sync.bat` 进入交互菜单；
- 命令行导出：`node agy-sync.mjs export [--out <导出目录>]`
- 命令行导入（支持旧版目录及 `.zip`）：`node agy-sync.mjs import --from <路径> [--dry-run] [--no-prompt]`

---

## 运行自动化测试

所有测试均在独立临时沙盒目录运行，不触碰本机真实数据：
```bash
node --test test/*.test.mjs
```
