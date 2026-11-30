// HTTP server: proxies the public FLOP APIs (the faucet has no CORS), caches them,
// keeps a faucet health history, and serves the built UI from web/dist.
// No dependencies beyond Node 22. Read-only: it never signs, claims, or spends.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, createReadStream } from "node:fs";
import { join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAddressList } from "../src/ss58.mjs";
import {
  normalizeVouchers, faucetStatus, pushHistory, stateChanges, uptimePct, stuckClaimReports,
  normalizeMiners, mergeMiners, operatorConcentration, nudge, FIRST_ELIGIBLE_BLOCK,
} from "../src/core.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

export function defaultConfig(env = process.env) {
  return {
    host: env.HOST ?? "127.0.0.1",
    port: Number(env.PORT ?? 8787),
    faucetUrl: (env.FLOP_FAUCET_URL ?? "https://faucet.flop.network").replace(/\/$/, ""),
    voucherApi: (env.FLOP_VOUCHER_API ?? "https://flopmesh.com/api/vouchers").replace(/\/$/, ""),
    // Comma-separated miner list URLs. Append "#starter=0.9" to mark a source that serves one starter session per new wallet.
    minerSources: (env.FLOP_MINER_SOURCES ?? "https://flopmesh.com/api/miners,https://live.138-201-203-184.sslip.io/api/miners#starter=0.9")
      .split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
        const [url, frag = ""] = s.split("#");
        const starter = Number(new URLSearchParams(frag).get("starter"));
        return { url: url.replace(/\/$/, ""), starterMaxFlop: Number.isFinite(starter) && starter > 0 ? starter : null };
      }),
    explorerUrl: (env.FLOP_EXPLORER_URL ?? "https://testnet.flopscan.io").replace(/\/$/, ""),
    issuesRepo: env.FLOP_ISSUES_REPO ?? "flop-labs/network",
    ownOperators: (env.OWN_OPERATORS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    pollMs: Number(env.POLL_MS ?? 60_000),
    dataDir: env.DATA_DIR ?? join(ROOT, "data"),
    webDir: env.WEB_DIR ?? join(ROOT, "web/dist"),
    timeoutMs: Number(env.FETCH_TIMEOUT_MS ?? 10_000),
    demo: env.DEMO === "1",
  };
}

/** Tiny TTL cache that also de-duplicates in-flight requests. */
function cached(ttlMs, fn, now) {
  const store = new Map();
  return async (key, ...args) => {
    const hit = store.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    if (hit?.pending) return hit.pending;
    const pending = fn(key, ...args).then((value) => { store.set(key, { at: now(), value }); return value; })
      .catch((e) => { store.delete(key); throw e; });
    store.set(key, { ...(hit ?? {}), pending, at: hit?.at ?? -Infinity });
    return pending;
  };
}

export function createApp(config = defaultConfig(), { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  const historyFile = join(config.dataDir, "faucet-history.json");
  let history = [];
  try { if (existsSync(historyFile)) history = JSON.parse(readFileSync(historyFile, "utf8")); } catch { history = []; }

  async function getJson(url, { headers = {} } = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), config.timeoutMs);
    try {
      const res = await fetchImpl(url, { signal: ctl.signal, headers: { accept: "application/json", "user-agent": "flop-voucher-tracker", ...headers } });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, ok: res.ok, json };
    } finally { clearTimeout(t); }
  }

  const faucetRaw = cached(15_000, async () => {
    const [limits, health] = await Promise.allSettled([getJson(`${config.faucetUrl}/limits`), getJson(`${config.faucetUrl}/health`)]);
    const l = limits.status === "fulfilled" && limits.value.ok && limits.value.json ? limits.value.json : null;
    // /health may answer 503 with a JSON body that says why; keep it.
    const h = health.status === "fulfilled" && health.value.json && Object.keys(health.value.json).length ? health.value.json : null;
    return { limits: l, health: h, limitsHttp: limits.value?.status ?? null, healthHttp: health.value?.status ?? null };
  }, now);

  const minersRaw = cached(15_000, async () => {
    const lists = await Promise.all(config.minerSources.map((src) => getJson(src.url)
      .then((r) => normalizeMiners(r.ok ? r.json : null, { source: src.url, starterMaxFlop: src.starterMaxFlop }))
      .catch(() => [])));
    return mergeMiners(lists);
  }, now);

  const vouchersRaw = cached(30_000, async (key) => {
    const r = await getJson(`${config.voucherApi}?address=${encodeURIComponent(key)}`);
    return { http: r.status, ...normalizeVouchers(r.json) };
  }, now);

  const reportsRaw = cached(15 * 60_000, async () => {
    const q = encodeURIComponent(`repo:${config.issuesRepo} faucet in:title is:issue`);
    const r = await getJson(`https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=50`, { headers: { accept: "application/vnd.github+json" } });
    if (!r.ok) return { ok: false, http: r.status, reports: [] };
    return { ok: true, reports: stuckClaimReports(r.json, { now: now() }) };
  }, now);

  async function faucet() {
    const raw = await faucetRaw("faucet");
    const status = faucetStatus(raw.limits, raw.health);
    return { ...status, limitsHttp: raw.limitsHttp, healthHttp: raw.healthHttp };
  }

  async function probe() {
    const s = await faucet().catch(() => ({ state: "unreachable", reasons: ["probe failed"] }));
    history = pushHistory(history, { at: now(), state: s.state, pendingGrants: s.pendingGrants ?? null, usedPct: s.dailyCap?.usedPct ?? null, reasons: s.reasons });
    try { mkdirSync(config.dataDir, { recursive: true }); writeFileSync(historyFile, JSON.stringify(history)); } catch { /* read-only fs is fine */ }
    return s;
  }

  async function overview(addressParam, { own = true } = {}) {
    const { valid, invalid } = parseAddressList(addressParam);
    const [f, miners, reports] = await Promise.all([
      faucet(),
      minersRaw("miners").catch(() => []),
      reportsRaw("reports").catch(() => ({ ok: false, reports: [] })),
    ]);
    let vouchers = { ok: true, accounts: [], summary: null, network: null, head: null };
    if (valid.length) vouchers = await vouchersRaw(valid.join(",")).catch((e) => ({ ok: false, error: String(e.message ?? e), accounts: [] }));
    const ownWallets = own ? valid : [];
    const accounts = vouchers.accounts.map((a) => ({
      ...a,
      explorer: `${config.explorerUrl}/account/${a.address}`,
      nudge: nudge(a, miners, { ownWallets, ownOperators: config.ownOperators, faucet: f, now: now() }),
    }));
    const t = now();
    return {
      generatedAt: new Date(t).toISOString(),
      demo: config.demo === true,
      firstEligibleBlock: FIRST_ELIGIBLE_BLOCK,
      sources: { faucet: config.faucetUrl, vouchers: config.voucherApi, miners: config.minerSources.map((s) => s.url), issues: `https://github.com/${config.issuesRepo}/issues` },
      addresses: { valid, invalid },
      vouchers: { ok: vouchers.ok, error: vouchers.error ?? null, head: vouchers.head, summary: vouchers.summary, network: vouchers.network, accounts },
      faucet: { ...f, uptime24hPct: uptimePct(history, t), changes: stateChanges(history).slice(-50), samples: history.length },
      miners: { list: miners, concentration: operatorConcentration(miners) },
      reports,
      idleFlop: accounts.reduce((s, a) => s + (a.nudge.kind === "spend" ? a.freeFlop : 0), 0),
    };
  }

  const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".ico": "image/x-icon" };

  function send(res, code, body, type = "application/json") {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://local");
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "read-only" });
    try {
      if (url.pathname === "/api/overview") return send(res, 200, await overview(url.searchParams.get("address") ?? "", { own: url.searchParams.get("own") !== "0" }));
      if (url.pathname === "/api/faucet") return send(res, 200, { ...(await faucet()), uptime24hPct: uptimePct(history, now()), changes: stateChanges(history).slice(-50) });
      if (url.pathname === "/api/miners") { const m = await minersRaw("miners"); return send(res, 200, { list: m, concentration: operatorConcentration(m) }); }
      if (url.pathname === "/api/reports") return send(res, 200, await reportsRaw("reports"));
      if (url.pathname === "/api/health") return send(res, 200, { ok: true, samples: history.length });
      if (url.pathname.startsWith("/api/")) return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 502, { error: "upstream failed", detail: String(e?.message ?? e) });
    }
    // static
    let rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    if (rel === "/" || !extname(rel)) rel = "/index.html";
    const file = join(config.webDir, rel);
    if (!file.startsWith(config.webDir) || !existsSync(file) || !statSync(file).isFile()) {
      return send(res, 404, existsSync(join(config.webDir, "index.html")) ? "not found" : "UI not built. Run: npm run build", "text/plain");
    }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "x-content-type-options": "nosniff" });
    createReadStream(file).pipe(res);
  }

  const server = createServer((req, res) => { handle(req, res); });
  let timer = null;
  return {
    server,
    overview,
    probe,
    get history() { return history; },
    start() {
      return new Promise((resolve) => server.listen(config.port, config.host, () => {
        if (config.pollMs > 0) { probe(); timer = setInterval(probe, config.pollMs); timer.unref?.(); }
        resolve(server.address());
      }));
    },
    stop() { clearInterval(timer); return new Promise((r) => server.close(r)); },
  };
}
