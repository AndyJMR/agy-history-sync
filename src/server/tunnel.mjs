import fs from "node:fs";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function mapNodeArchToCloudflaredArch(arch) {
  if (arch === "x64") return "amd64";
  if (arch === "ia32") return "386";
  return arch;
}

function isRegularFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findCloudflaredInDir(dir, platform, arch) {
  const cfArch = mapNodeArchToCloudflaredArch(arch);
  const exactCandidates =
    platform === "win32"
      ? [
          "cloudflared.exe",
          `cloudflared-windows-${cfArch}.exe`,
          "cloudflared-windows-amd64.exe",
          "cloudflared-windows-386.exe",
          "cloudflared-windows-arm64.exe",
        ]
      : platform === "darwin"
        ? ["cloudflared", `cloudflared-darwin-${cfArch}`, "cloudflared-darwin-arm64", "cloudflared-darwin-amd64"]
        : ["cloudflared", `cloudflared-linux-${cfArch}`, "cloudflared-linux-amd64", "cloudflared-linux-arm64"];

  for (const name of new Set(exactCandidates)) {
    const full = path.join(dir, name);
    if (isRegularFile(full)) return full;
  }

  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }

  const pattern =
    platform === "win32"
      ? /^cloudflared[-_].+\.exe$/i
      : platform === "darwin"
        ? /^cloudflared[-_]darwin[-_][a-z0-9_.-]+$/i
        : /^cloudflared[-_]linux[-_][a-z0-9_.-]+$/i;
  const archiveExt = /\.(zip|tgz|tar\.gz|gz|msi|pkg|deb|rpm|sha256|txt|md)$/i;

  for (const entry of entries.sort()) {
    if (!pattern.test(entry)) continue;
    if (platform !== "win32" && archiveExt.test(entry)) continue;
    const full = path.join(dir, entry);
    if (isRegularFile(full)) return full;
  }
  return null;
}

export function findCloudflaredBinary(options = {}) {
  const platform = options.platform || process.platform;
  const arch = options.arch || process.arch;
  const searchDirs = options.searchDirs || [
    REPO_ROOT,
    path.join(REPO_ROOT, "bin"),
    process.cwd(),
    path.join(process.cwd(), "bin"),
  ];

  for (const dir of new Set(searchDirs.filter(Boolean))) {
    const found = findCloudflaredInDir(dir, platform, arch);
    if (found) return found;
  }

  if (options.skipPathLookup) return null;

  try {
    const cmd = platform === "win32" ? "where cloudflared" : "which cloudflared";
    const out = execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && isRegularFile(first)) return first;
  } catch {
    // not in PATH
  }
  return null;
}

export class CloudflaredTunnelManager {
  constructor() {
    this.child = null;
    this.publicUrl = null;
    this.startedAt = null;
    this.lastError = null;
    this.targetPort = null;
  }

  getStatus() {
    const binaryPath = findCloudflaredBinary();
    return {
      available: Boolean(binaryPath),
      binaryPath,
      running: Boolean(this.child && !this.child.killed),
      publicUrl: this.publicUrl,
      startedAt: this.startedAt,
      targetPort: this.targetPort,
      error: this.lastError,
      installGuide:
        process.platform === "win32"
          ? "未检测到 cloudflared。可通过 winget install Cloudflare.cloudflared 安装，或下载 cloudflared.exe 放置到本工具根目录。"
          : process.platform === "darwin"
            ? "未检测到 cloudflared。可通过 brew install cloudflared 安装，或将可执行文件放置到本工具根目录。"
            : "未检测到 cloudflared。请安装 cloudflared 或将其放置到本工具根目录。",
    };
  }

  async start(targetPort) {
    const binaryPath = findCloudflaredBinary();
    if (!binaryPath) {
      const err = new Error(this.getStatus().installGuide);
      err.statusCode = 400;
      throw err;
    }

    if (this.child && !this.child.killed && this.publicUrl && this.targetPort === targetPort) {
      return this.getStatus();
    }
    await this.stop();

    this.lastError = null;
    this.publicUrl = null;
    this.targetPort = targetPort;

    return new Promise((resolve, reject) => {
      const child = spawn(
        binaryPath,
        ["tunnel", "--url", `http://127.0.0.1:${targetPort}`, "--no-autoupdate"],
        { stdio: ["ignore", "pipe", "pipe"] }
      );
      this.child = child;
      this.startedAt = new Date().toISOString();

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.lastError = "等待 cloudflared 分配临时公网地址超时（25秒）";
          this.stop().finally(() => reject(new Error(this.lastError)));
        }
      }, 25000);

      const handleChunk = (chunk) => {
        const text = chunk.toString("utf8");
        const match = text.match(/https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          this.publicUrl = match[0];
          resolve(this.getStatus());
        }
      };

      child.stdout.on("data", handleChunk);
      child.stderr.on("data", handleChunk);

      child.on("error", (err) => {
        this.lastError = err.message;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on("exit", (code) => {
        this.child = null;
        this.publicUrl = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const msg = `cloudflared 提前退出 (code=${code})`;
          this.lastError = msg;
          reject(new Error(msg));
        }
      });
    });
  }

  async stop() {
    const child = this.child;
    this.child = null;
    this.publicUrl = null;
    this.startedAt = null;
    this.targetPort = null;

    if (child && !child.killed) {
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
        try {
          child.kill("SIGTERM");
        } catch {
          clearTimeout(killTimer);
          resolve();
        }
      });
    }
  }
}
