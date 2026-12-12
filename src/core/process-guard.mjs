import { execSync } from "node:child_process";
import { t } from "./i18n.mjs";

export class AntigravityRunningError extends Error {
  constructor(processes) {
    super(t("core.antigravityRunning", { processes: processes.join(", ") }));
    this.name = "AntigravityRunningError";
    this.code = "ANTIGRAVITY_RUNNING";
    this.statusCode = 409;
    this.processes = processes;
  }
}

/**
 * Detect whether any Antigravity / language_server process is currently running locally
 */
export function detectRunningAntigravity() {
  if (process.env.AGY_SYNC_MOCK_RUNNING === "1") {
    return ["Antigravity (mock)"];
  }
  if (process.env.AGY_SYNC_MOCK_RUNNING === "0") {
    return [];
  }
  try {
    if (process.platform === "win32") {
      const cmd =
        'powershell -NoProfile -Command "Get-Process | Where-Object { $_.ProcessName -eq \'Antigravity\' -or ($_.ProcessName -eq \'language_server\' -and $_.Path -like \'*antigravity*\') } | Select-Object -ExpandProperty ProcessName -Unique"';
      const out = execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      return out ? out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    } else {
      const out = execSync("ps -ax -o comm=", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      const lines = out.split(/\r?\n/);
      const matched = new Set();
      for (const line of lines) {
        const name = line.trim();
        if (/antigravity/i.test(name) || /language_server/i.test(name)) {
          matched.add(name);
        }
      }
      return [...matched];
    }
  } catch {
    return [];
  }
}

export function getProcessStatus() {
  const processes = detectRunningAntigravity();
  return {
    running: processes.length > 0,
    processes,
    checkedAt: new Date().toISOString(),
  };
}

export function assertCanWrite(options = {}) {
  if (options.skipProcessCheck) {
    return { running: false, processes: [] };
  }
  const processes = detectRunningAntigravity();
  if (processes.length > 0) {
    throw new AntigravityRunningError(processes);
  }
  return { running: false, processes: [] };
}
