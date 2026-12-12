import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removePathSafe, resolveDataPaths } from "../core/paths.mjs";
import { ImportSessionStore } from "../core/sync-engine.mjs";
import { detectRequestLang, runWithLang, t } from "../core/i18n.mjs";
import { listenWithFallback, sendJson, serveStaticFile } from "./http-utils.mjs";
import { handleLocalApi } from "./routes-local.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..", "web");

/**
 * Create local Web UI server (always binds to 127.0.0.1 only; never exposes unauthenticated local management APIs externally)
 */
export async function createAppServer(options = {}) {
  const {
    port = 37421,
    overrides = {},
    skipProcessCheck = false,
    remoteRouterFactory = null,
  } = options;

  const ctx = {
    overrides,
    paths: resolveDataPaths(overrides),
    skipProcessCheck,
    importSessions: new ImportSessionStore(),
    exportDownloads: new Map(),
    remote: null,
  };

  if (typeof remoteRouterFactory === "function") {
    ctx.remote = remoteRouterFactory(ctx);
  }

  const server = http.createServer((req, res) => {
    const lang = detectRequestLang(req);
    return runWithLang(lang, async () => {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

      if (url.pathname.startsWith("/api/remote/")) {
        if (ctx.remote && (await ctx.remote.handleLocalControl(req, res, url))) {
          return;
        }
        return sendJson(res, 404, { error: t("server.remoteApiUnavailable") });
      }

      if (url.pathname.startsWith("/api/")) {
        const handled = await handleLocalApi(req, res, url, ctx);
        if (handled !== false) return;
        return sendJson(res, 404, { error: t("server.unknownEndpoint", { method: req.method, path: url.pathname }) });
      }

      if (serveStaticFile(req, res, WEB_ROOT, url.pathname)) {
        return;
      }

      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
    });
  });

  // Allow long-running transfers for large imports/exports without hitting the default 5-minute request timeout
  server.requestTimeout = 0;
  server.headersTimeout = 120000;
  server.keepAliveTimeout = 65000;

  const actualPort = await listenWithFallback(server, "127.0.0.1", port);
  const baseUrl = `http://127.0.0.1:${actualPort}`;

  return {
    server,
    port: actualPort,
    url: baseUrl,
    ctx,
    async close() {
      if (ctx.remote && typeof ctx.remote.shutdown === "function") {
        await ctx.remote.shutdown();
      }
      ctx.importSessions.cleanupAll();
      for (const entry of ctx.exportDownloads.values()) {
        removePathSafe(entry.filePath);
      }
      ctx.exportDownloads.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
