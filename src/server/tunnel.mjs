import fs from "node:fs";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export function findCloudflaredBinary() {
  const exeName = process.platform === "win32" ? "cloudflared.exe" : "cloudflared";
  const localCandidates = [
    path.join(REPO_ROOT, exeName),
    path.join(REPO_ROOT, "bin", exeName),
    path.join(process.cwd(), exeName),
  ];
  for (const p of localCandidates) {
    if (fs.existsSync(p)) return p;
  }

  try {
    const cmd = process.platform === "win32" ? "where cloudflared" : "which cloudflared";
    const out = execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const first = out.split(/\r?\n/)[0]?.trim();
    if (first && fs.existsSync(first)) return first;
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
