import fs from "node:fs";
import path from "node:path";
import { safeResolveInside } from "../core/paths.mjs";
import { AntigravityRunningError } from "../core/process-guard.mjs";
import { t } from "../core/i18n.mjs";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

export function sendError(res, err, fallbackStatus = 500) {
  if (err instanceof AntigravityRunningError || err?.code === "ANTIGRAVITY_RUNNING") {
    return sendJson(res, 409, {
      error: err.message,
      code: "ANTIGRAVITY_RUNNING",
      processes: err.processes || [],
    });
  }
  const status = err?.statusCode || fallbackStatus;
  const payload = {
    error: err?.message || String(err),
    code: err?.code || "ERROR",
  };
  if (err?.meta && typeof err.meta === "object") {
    payload.meta = err.meta;
  }
  return sendJson(res, status, payload);
}

export function readRawBody(req, maxBytes = 500 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let aborted = false;

    req.on("data", (chunk) => {
      if (aborted) return;
      total += chunk.length;
      if (total > maxBytes) {
        aborted = true;
        const err = new Error(t("server.bodyTooLarge", { max: maxBytes }));
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!aborted) resolve(Buffer.concat(chunks));
    });
    req.on("error", (err) => {
      if (!aborted) reject(err);
    });
  });
}

export async function readJsonBody(req, maxBytes = 10 * 1024 * 1024) {
  const buf = await readRawBody(req, maxBytes);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    const err = new Error(t("server.invalidJsonBody"));
    err.statusCode = 400;
    throw err;
  }
}

export function serveStaticFile(req, res, webRootDir, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let filePath;
  try {
    filePath = safeResolveInside(webRootDir, rel);
  } catch {
    res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Forbidden");
    return true;
  }

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    return false;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const content = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": content.length,
    "Cache-Control": "no-cache",
  });
  res.end(content);
  return true;
}

export function listenWithFallback(server, host, startPort, maxTries = 25) {
  return new Promise((resolve, reject) => {
    let port = startPort;
    let tries = 0;

    const onError = (err) => {
      if (err.code === "EADDRINUSE" && tries < maxTries) {
        tries += 1;
        port = startPort === 0 ? 0 : port + 1;
        server.listen(port, host);
      } else {
        server.off("listening", onListening);
        reject(err);
      }
    };

    const onListening = () => {
      server.off("error", onError);
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : port);
    };

    server.on("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}
