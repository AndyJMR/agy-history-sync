**English** | [简体中文](./README.zh-CN.md)

# Antigravity History & Memory Sync Tool (Web UI + CLI)

**Zero external dependencies, ready out of the box** (requires Node.js `>= 22.5`, using built-in `node:sqlite`, `node:zlib`, and `node:http`). No `npm install`, no third-party cloud storage, and no VPS required. Manage local Antigravity conversation history visually, sync layered memory and settings, and perform two-way incremental sync across machines.

---

## Quick Start (Web UI)

- **Windows**: Double-click `agy-sync-ui.bat`
- **macOS / Linux**: Double-click `agy-sync-ui.command` or run in a terminal:
  ```bash
  node agy-sync-ui.mjs
  ```

Once started, your default browser opens `http://127.0.0.1:37421` automatically (incrementing the port if it is already in use). Supported CLI flags include `--port <port>`, `--no-open`, and `--agy-dir <custom-dir>`.

---

## Key Features

### 1. Conversation History Management & Preview
- Filter and sort conversations by title, keywords (FTS5 full-text search), workspace/project, and date range.
- **Automatic parent-child linking**: Automatically detects subagent child conversations so selecting, exporting, syncing, or deleting a parent conversation includes all descendants, preventing orphan records.
- **Transcript preview**: Click any conversation to view a readable `transcript.jsonl` conversation log in the right-hand drawer (with a toggle to show/hide tool calls).

### 2. Safe Trash & Merge Rollback
- **Safe Trash**: Deleting conversations moves their records as a complete SQLite snapshot (preserving raw binary `BLOB`s and FTS indexes) along with associated files into `_agy_sync_trash/`. You can **losslessly restore in one click** at any time or permanently purge to free disk space.
- **Automatic Pre-Merge Backup**: Before every import merge or remote write, the index database, overwritten conversation files, and affected config files are backed up to `_merge_backup_<timestamp>/`, with **one-click rollback** in the UI.

### 3. Selective Export (`.zip`) & Import
- **Single-file `.zip` export**: Select specific or all conversations and layer on memory/config modules (`GEMINI.md`, `knowledge/`, `rules/`, `skills/`, `mcp_config.json`, portable `userSettings`, `browserAllowlist.txt`) for direct browser download.
- **Diff import & Dry-Run**: Drag and drop a `.zip` bundle (also compatible with legacy CLI `agy_export_*` directories) to automatically classify items as New, Source Newer, or Identical, get automatic same-name workspace mapping recommendations across machines, and preview changes with **Dry-Run** before committing.

### 4. Two-Way Remote Sync Without VPS or Cloud Storage
- **Dual-port security isolation**: The local Web UI always binds strictly to `127.0.0.1`. Enabling Host Mode opens a separate port exposing only `/api/remote/peer/*` endpoints protected by an auto-expiring 256-bit `X-Agy-Token`.
- **LAN / Mesh direct connection**: Connects directly over LAN IP, Tailscale, or ZeroTier, with one-click copy of the connection string (`URL|Token`).
- **Built-in accountless public tunnel (`cloudflared`)**: If `cloudflared` is installed (or `cloudflared.exe` is placed in the tool directory), launch a temporary `https://*.trycloudflare.com` public URL in one click for direct two-way sync over the internet.
- **Automatic batched streaming transfer**: Keeps each batch within a safe payload size (25 MB by default), and automatically switches oversized single conversations (> 60 MB) to per-file chunked transfer and reassembly to stay under Cloudflare's 100 MB per-request limit.

---

## Safety Guard (Read/Write Separation)
- **Non-blocking read-only operations**: While Antigravity is running, you can freely browse conversations, search, preview transcripts, and compare diffs.
- **Strict pre-write check**: Before any write operation (delete, restore, import merge, rollback, or remote push/pull write), if `Antigravity` or `language_server` is still running, the tool blocks the write and prompts you to fully exit Antigravity and re-check to prevent SQLite database corruption.

---

## CLI Tool

The original CLI and batch scripts remain fully supported and now share the same core engine:
- **Windows**: Double-click `agy-sync.bat` for the interactive menu.
- **CLI Export**: `node agy-sync.mjs export [--out <export-dir>]`
- **CLI Import** (supports legacy directories and `.zip`): `node agy-sync.mjs import --from <path> [--dry-run] [--no-prompt]`

---

## Running Automated Tests

All tests run in isolated temporary sandbox directories without touching your real local data:
```bash
node --test test/*.test.mjs
```
