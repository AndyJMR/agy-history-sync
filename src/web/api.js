import { getLang, t } from "./i18n.js";

let onProcessBlockedHandler = null;

export function setProcessBlockedHandler(fn) {
  onProcessBlockedHandler = fn;
}

export async function apiRequest(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (!headers.has("X-Agy-Lang")) {
    headers.set("X-Agy-Lang", getLang());
  }

  let resp;
  try {
    resp = await fetch(url, { ...options, headers });
  } catch (networkErr) {
    const err = new Error(
      t("apiNetworkError", { detail: networkErr.message || t("apiNetworkDisconnected") })
    );
    err.code = "NETWORK_ERROR";
    throw err;
  }
  const contentType = resp.headers.get("content-type") || "";
  let data = null;

  if (contentType.includes("application/json")) {
    data = await resp.json();
  } else if (contentType.includes("application/zip")) {
    data = await resp.blob();
  } else {
    data = await resp.text();
  }

  if (!resp.ok) {
    const err = new Error(data?.error || t("apiRequestFailed", { status: resp.status }));
    err.status = resp.status;
    err.code = data?.code || "ERROR";
    err.meta = data?.meta || null;
    err.processes = data?.processes || [];
    if (err.code === "ANTIGRAVITY_RUNNING" && onProcessBlockedHandler) {
      onProcessBlockedHandler(err.processes);
    }
    throw err;
  }
  return { data, headers: resp.headers };
}

export async function apiGet(url) {
  const { data } = await apiRequest(url);
  return data;
}

export async function apiPost(url, body = {}) {
  const { data } = await apiRequest(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  return data;
}

export async function apiDelete(url) {
  const { data } = await apiRequest(url, { method: "DELETE" });
  return data;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatTime(isoOrStr) {
  if (!isoOrStr) return "-";
  const d = new Date(isoOrStr);
  if (Number.isNaN(d.getTime())) return String(isoOrStr);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
