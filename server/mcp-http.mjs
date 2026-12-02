// Optional remote MCP endpoint for a hosted copy (REMOTE_MCP=1).
//
// POST /mcp speaks MCP "streamable HTTP" in stateless mode: every request gets a
// fresh read-only MCP server bound to the same app (same caches, same tools as
// the stdio server) and a plain JSON answer. There are no sessions and no SSE
// streams to hold open, so it fits a free web service that sleeps when idle.
// GET/DELETE /mcp answer 405 (no server-initiated stream).
//
// It is off by default so a local `npm start` stays GET-only. It never signs,
// claims or spends: the tools are the same read-only tools as the stdio server.
//
// A small per-client limiter fronts /mcp and the proof routes (/api/prove,
// /api/prove-vouchers, /api/prove-claim-basis and /api/prove-window; claim basis
// costs 5 hits because it makes about 5 RPC calls per sample, a window proof 10
// because it reads two or more state roots plus linked headers), the routes that make several RPC calls
// per request, so a public URL cannot be used to hammer
// the node (which already answers 429 under load). Everything else, and every
// other method, falls through to the app's own handler untouched.
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createTrackerMcpServer } from "../src/mcp.mjs";

const MAX_BODY_BYTES = 256 * 1024;
/** Proof routes behind the limiter and what one request costs (limiter hits). */
const PROOF_ROUTES = { "/api/prove": 1, "/api/prove-vouchers": 1, "/api/prove-claim-basis": 5, "/api/prove-window": 10 };

/** Sliding-window limiter keyed by client. `limit` hits per `windowMs`. */
export function createLimiter({ limit = 30, windowMs = 60_000, now = () => Date.now(), maxKeys = 5000 } = {}) {
  const hits = new Map();
  return function take(key) {
    const t = now();
    const recent = (hits.get(key) ?? []).filter((at) => t - at < windowMs);
    if (recent.length >= limit) {
      hits.set(key, recent);
      return { ok: false, retryAfterS: Math.max(1, Math.ceil((recent[0] + windowMs - t) / 1000)) };
    }
    recent.push(t);
    hits.delete(key); hits.set(key, recent); // keep Map in recency order
    if (hits.size > maxKeys) hits.delete(hits.keys().next().value);
    return { ok: true, remaining: limit - recent.length };
  };
}

/** Client key behind one trusted proxy hop (Render, Fly, Railway set x-forwarded-for). */
export function clientKey(req, { trustProxy = true } = {}) {
  if (trustProxy) {
    const xff = String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    // The right-most entry is the one our own proxy appended; earlier ones are client-supplied.
    if (xff.length) return xff[xff.length - 1];
  }
  return req.socket?.remoteAddress ?? "unknown";
}

function sendJson(res, code, body, extra = {}) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff", ...extra });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("request body too large"), { status: 413 });
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try { return JSON.parse(text); } catch { throw Object.assign(new Error("body is not valid JSON"), { status: 400 }); }
}

/**
 * Wraps `app.server`'s request listener. Returns { limiter } for tests.
 * @param app   result of createApp()
 * @param opts  { config, remoteMcp, rateLimit, rateWindowMs, trustProxy, now }
 */
export function attachHostedRoutes(app, opts = {}) {
  const { config, remoteMcp = true, rateLimit = 30, rateWindowMs = 60_000, trustProxy = true, now } = opts;
  const limiter = createLimiter({ limit: rateLimit, windowMs: rateWindowMs, now });
  // A public instance must not connect to hosts a caller chooses (rpc_url, rpc_urls): it uses its configured nodes only.
  // ALLOW_USER_RPC_URLS=1 turns that back on.
  if (remoteMcp && process.env.ALLOW_USER_RPC_URLS !== "1") config.allowUserRpcUrls = false;
  const original = app.server.listeners("request");
  app.server.removeAllListeners("request");

  app.server.on("request", async (req, res) => {
    let pathname = "";
    try { pathname = new URL(req.url, "http://local").pathname; } catch { /* fall through */ }
    const cost = PROOF_ROUTES[pathname] ?? (remoteMcp && pathname === "/mcp" ? 1 : 0);
    if (cost > 0 && req.method !== "OPTIONS") {
      let taken = { ok: true };
      for (let i = 0; i < cost && taken.ok; i++) taken = limiter(`${pathname === "/mcp" ? "mcp" : "prove"}:${clientKey(req, { trustProxy })}`);
      if (!taken.ok) return sendJson(res, 429, { error: "rate limited", retry_after_s: taken.retryAfterS }, { "retry-after": String(taken.retryAfterS) });
    }
    if (remoteMcp && pathname === "/mcp") {
      if (req.method !== "POST") return sendJson(res, 405, { jsonrpc: "2.0", error: { code: -32000, message: "Use POST. This endpoint is stateless and has no event stream." }, id: null }, { allow: "POST" });
      let server; let transport;
      try {
        const body = await readBody(req);
        ({ server } = await createTrackerMcpServer({ app, config }));
        transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
        await server.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (e) {
        if (!res.headersSent) sendJson(res, e?.status ?? 500, { jsonrpc: "2.0", error: { code: -32603, message: String(e?.message ?? e) }, id: null });
        else res.end();
      }
      return;
    }
    for (const fn of original) fn.call(app.server, req, res);
  });
  return { limiter };
}
