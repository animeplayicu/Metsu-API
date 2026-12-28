import "dotenv/config";
import { episodeTransfer } from "./core/episode-transfer.js";
import { timingSafeEqual } from "node:crypto";
import { serveRequest, sendBody } from "./core/media-delivery.js";
import { createPlaybackLimit } from "./core/playback-limit.js";
import { proxyDiagnostic } from "./proxy/_worker.js";
import http from "node:http";
import worker from "./index.js";
import { validateRequestOrigin } from "./core/auth-origins.js";
import { runAutoSync } from "./scripts/anikoto_auto_sync.js";

const PORT  = Number(process.env.PORT) || 4000;
const BASE  = process.env.BASE_PATH ?? "";

async function nodeToRequest(req, signal) {
  const host     = req.headers["host"] ?? `localhost:${PORT}`;
  const proto    = req.headers["x-forwarded-proto"] || (req.socket?.encrypted ? "https" : "http");
  const stripped = BASE && req.url.startsWith(BASE) ? req.url.slice(BASE.length) || "/" : req.url;
  const url      = `${proto}://${host}${stripped}`;

  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length ? Buffer.concat(chunks) : null;

  return new Request(url, {
    signal,
    method:  req.method,
    headers: req.headers,
    body:    body?.length ? body : undefined,
    duplex:  "half",
  });
}

// Count origin traffic only. Edge hits never reach this process.
const proxyStats = new Map();
const cacheReasons = new Map();
const playbackLimit = createPlaybackLimit(process.env);
setInterval(() => {
  const playback = playbackLimit.report();
  if (Object.keys(playback).length) console.log("[playback/min]", JSON.stringify(playback));
  if (!proxyStats.size) return;
  console.log("[proxy/min]", JSON.stringify(Object.fromEntries(proxyStats)));
  proxyStats.clear();
  console.log("[proxy-cache/min]", JSON.stringify(Object.fromEntries(cacheReasons)));
  cacheReasons.clear();
}, 60000).unref();

const server = http.createServer(async (req, res) => {
  let diagnostic;
  const pathname = req.url.split("?")[0];
  // Proxy queries can contain signed media URLs and playlist keys.
  if (pathname === "/proxy" || pathname.startsWith("/proxy/")) {
    res.once("finish", () => {
      const type = String(res.getHeader("content-type") || "");
      const kind = /mpegurl/i.test(type) ? "playlist" : /^video\//i.test(type) ? "video" : "other";
      const key = kind + "/" + res.statusCode + (/s-maxage=/i.test(res.getHeader("cache-control") || "") ? "/eligible" : "/other");
      proxyStats.set(key, (proxyStats.get(key) || 0) + 1);
      const reason = diagnostic?.reason || (key.endsWith("/eligible") ? "eligible" : "unclassified");
      const bucket = [diagnostic?.provider || "other", kind, reason].join("/");
      cacheReasons.set(bucket, (cacheReasons.get(bucket) || 0) + 1);
    });
  } else {
    console.log(`→ ${req.method} ${pathname}`);
  }
  if (pathname === "/sync/anikoto") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json");
    const secret = process.env.ANIKOTO_SYNC_TOKEN;
    const actual = Buffer.from(req.headers.authorization || "");
    const expected = Buffer.from("Bearer " + secret);
    if (!secret || req.method !== "POST" || expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      res.statusCode = 403;
      return res.end(JSON.stringify({ error: "Forbidden" }));
    }
    try {
      const result = await runAutoSync(15);
      return res.end(JSON.stringify(result));
    } catch {
      res.statusCode = 500;
      return res.end(JSON.stringify({ error: "Sync failed" }));
    }
  }

  if (pathname === "/" || pathname === "/docs" || pathname === "/index.html") {
    res.writeHead(404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "Not found" }));
  }

  try {
    const client = new AbortController();
    res.once("close", () => { if (!res.writableFinished) client.abort(); });
    const request = await nodeToRequest(req, client.signal);
    client.signal.throwIfAborted();

    // Whitelist domain validation (Origin & Referer check)
    if (!validateRequestOrigin(request)) {
      res.writeHead(403, {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "null",
      });
      return res.end(JSON.stringify({ error: "Forbidden: Unauthorized domain" }));
    }

    const limited = playbackLimit.check(request, req.socket.remoteAddress);
    if (limited) {
      res.writeHead(limited.status, Object.fromEntries(limited.headers));
      return res.end(await limited.text());
    }

    const measure = req.method === "GET" &&
      /^\/(?:health$|(?:v2\/)?api\/anime\/(?:home|recent|info|eps|search|schedule|audio|servers|[^/]+\/episodes)(?:\/|$))/.test(pathname);
    const started = measure ? performance.now() : 0;
    const result = await serveRequest(request, r => worker.fetch(r, process.env));
    diagnostic = proxyDiagnostic(result);
    const response = await episodeTransfer(request, result);
    if (res.destroyed) return response.body?.cancel().catch(() => {});

    res.statusCode = response.status;
    for (const [k, v] of response.headers) res.setHeader(k, v);
    if (measure) {
      res.appendHeader("Server-Timing", `origin;dur=${(performance.now() - started).toFixed(1)}`);
    }

    await sendBody(response.body, res, client.signal);
  } catch (err) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy();
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: err.message }));
    }
  }
});

process.on("uncaughtException", (err) => {
  if (err?.code === "ECONNRESET" || err?.code === "EPIPE") return;
  console.error("Uncaught exception:", err);
});

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection:", reason);
});

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const syncEnabled = process.env.ANIKOTO_AUTO_SYNC?.trim().toLowerCase() === "true";
if (syncEnabled) setInterval(() => {
  console.log("[Scheduler] ⏰ Running 6-hour scheduled Anikoto Auto-Sync on VPS...");
  runAutoSync(25).catch((err) => console.error("[Scheduler] Sync error:", err.message));
}, SIX_HOURS_MS);

server.listen(PORT, () => {
  console.log(`Metsu dev server → http://localhost:${PORT}`);
  console.log("[Scheduler] 6-hour Anikoto Auto-Sync", syncEnabled ? "active" : "disabled");
});
