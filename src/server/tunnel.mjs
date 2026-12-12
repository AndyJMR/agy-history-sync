import fs from "node:fs";
import path from "node:path";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { t } from "../core/i18n.mjs";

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

export function diagnoseCloudflaredExit(code, rawOutput = "") {
  const lines = String(rawOutput || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Pick the most informative error line (prefer explicit error/failed/429 lines)
  const detailLine =
    [...lines]
      .reverse()
      .find((l) => /\b(ERR|ERROR|failed|status\s+\d{3}|429|timeout|refused|no such host|x509|tls)\b/i.test(l)) ||
    lines[lines.length - 1] ||
    "";

  const fullText = lines.join("\n");
  const detailSuffix = detailLine ? t("tunnel.detailSuffix", { detail: detailLine }) : "";
  if (/status\s+429|too many requests|Tunnelstore request failed/i.test(fullText)) {
    return {
      code: "CLOUDFLARED_RATE_LIMITED",
      meta: { exitCode: code, detail: detailLine },
      message: `${t("tunnel.rateLimited")}${detailSuffix}`,
    };
  }
  if (/no such host|dial tcp|i\/o timeout|connection refused|tls|x509|network is unreachable/i.test(fullText)) {
    return {
      code: "CLOUDFLARED_NETWORK_ERROR",
      meta: { exitCode: code, detail: detailLine },
      message: `${t("tunnel.networkError")}${detailSuffix}`,
    };
  }
  return {
    code: "CLOUDFLARED_EXITED",
    meta: { exitCode: code, detail: detailLine },
    message: `${t("tunnel.exited", { code })}${detailSuffix}`,
  };
}

export function formatCloudflaredExitError(code, rawOutput = "") {
  return diagnoseCloudflaredExit(code, rawOutput).message;
}

export class CloudflaredTunnelManager {
  constructor() {
    this.child = null;
    this.publicUrl = null;
    this.startedAt = null;
    this.lastError = null;
    this.lastErrorCode = null;
    this.lastErrorMeta = null;
    this.targetPort = null;
  }

  getStatus() {
    const binaryPath = findCloudflaredBinary();
    return {
      available: Boolean(binaryPath),
      binaryPath,
      platform: process.platform,
      running: Boolean(this.child && !this.child.killed),
      publicUrl: this.publicUrl,
      startedAt: this.startedAt,
      targetPort: this.targetPort,
      error: this.lastError,
      errorCode: this.lastErrorCode,
      errorMeta: this.lastErrorMeta,
      installGuide:
        process.platform === "win32"
          ? t("tunnel.installGuideWin")
          : process.platform === "darwin"
            ? t("tunnel.installGuideMac")
            : t("tunnel.installGuideLinux"),
    };
  }

  async start(targetPort) {
    const binaryPath = findCloudflaredBinary();
    if (!binaryPath) {
      const err = new Error(this.getStatus().installGuide);
      err.statusCode = 400;
      err.code = "CLOUDFLARED_NOT_FOUND";
      err.meta = { platform: process.platform };
      throw err;
    }

    if (this.child && !this.child.killed && this.publicUrl && this.targetPort === targetPort) {
      return this.getStatus();
    }
    await this.stop();

    this.lastError = null;
    this.lastErrorCode = null;
    this.lastErrorMeta = null;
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
      let outputTail = "";
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.lastError = t("tunnel.timeout", { seconds: 25 });
          this.lastErrorCode = "CLOUDFLARED_TIMEOUT";
          this.lastErrorMeta = { seconds: 25 };
          const err = new Error(this.lastError);
          err.code = this.lastErrorCode;
          err.meta = this.lastErrorMeta;
          this.stop().finally(() => reject(err));
        }
      }, 25000);

      const handleChunk = (chunk) => {
        const text = chunk.toString("utf8");
        outputTail = (outputTail + text).slice(-4096);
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
        this.lastErrorCode = "CLOUDFLARED_SPAWN_ERROR";
        this.lastErrorMeta = { detail: err.message };
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          err.code = this.lastErrorCode;
          err.meta = this.lastErrorMeta;
          reject(err);
        }
      });

      child.on("close", (code) => {
        this.child = null;
        this.publicUrl = null;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const diag = diagnoseCloudflaredExit(code, outputTail);
          this.lastError = diag.message;
          this.lastErrorCode = diag.code;
          this.lastErrorMeta = diag.meta;
          const err = new Error(diag.message);
          err.code = diag.code;
          err.meta = diag.meta;
          reject(err);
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
