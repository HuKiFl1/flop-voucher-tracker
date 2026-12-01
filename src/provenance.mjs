// Provenance for every MCP tool result and CLI JSON output.
//
// Each answer carries the chain head it was read against, so a verdict can be
// cited and rerun later by block hash and time. The head comes from the public
// FLOP Testnet JSON-RPC (Substrate): the finalized head when the node offers
// one, otherwise the best head, and the response says which.
//
// The head is cached for a short interval so a burst of tool calls does not
// hammer the public node. A cached head is labelled `source: "cache"` with its
// age. If the RPC fails, the last good head is returned with `status: "stale"`
// and the error; with no prior head every block field is null and
// `status: "unknown"`. A head is never invented.
//
// Note: the tool payloads themselves come from public indexers (voucher index,
// explorer, faucet, miner lists) or local state, not from this RPC. The
// `data_path` block lists those sources and when each was last fetched.

export const DEFAULT_RPC_URL = "https://testnet.flop.network";
export const DEFAULT_HEAD_CACHE_MS = 6_000;
// pallet_timestamp `Timestamp::Now` storage key: twox128("Timestamp") ++ twox128("Now").
export const TIMESTAMP_NOW_KEY = "0xf0c365c3cf59d671eb72da0e7a4113c49f1f0515f462cdcf84e0f1d6045dfcbb";

const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

const iso = (ms) => new Date(ms).toISOString();
const secs = (ms) => Math.max(0, Math.round(ms / 100) / 10);

/** Decodes a SCALE little-endian u64 hex string (Timestamp::Now) to a number of ms. */
export function decodeU64Le(hex) {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]{16}$/.test(hex)) return null;
  let v = 0n;
  for (let i = 16; i >= 2; i -= 2) v = (v << 8n) | BigInt(parseInt(hex.slice(i, i + 2), 16));
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

function parseBlockNumber(n) {
  if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return n;
  if (typeof n === "string" && /^0x[0-9a-fA-F]+$/.test(n)) return parseInt(n, 16);
  return null;
}

/**
 * Creates a cached chain-head reader.
 * read() resolves to a provenance object and never throws.
 */
export function createHeadReader({
  rpcUrl = DEFAULT_RPC_URL,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  cacheMs = DEFAULT_HEAD_CACHE_MS,
  timeoutMs = 10_000,
  demo = false,
} = {}) {
  let last = null; // { at, head, block_number, block_hash, block_time }
  let pending = null;
  let lastFail = null; // { at, error } — failures are also held for cacheMs so a dead RPC is not hammered
  let id = 0;

  async function rpc(body) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(rpcUrl, {
        method: "POST",
        signal: ctl.signal,
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": "flop-voucher-tracker" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`RPC HTTP ${res.status}${text ? `: ${text.slice(0, 80).trim()}` : ""}`);
      let json;
      try { json = JSON.parse(text); } catch { throw new Error(`RPC returned non-JSON: ${text.slice(0, 80).trim()}`); }
      return json;
    } finally { clearTimeout(t); }
  }

  const call = (method, params = []) => ({ jsonrpc: "2.0", id: ++id, method, params });
  const result = (r, label) => {
    if (!r || typeof r !== "object") throw new Error(`${label}: empty RPC reply`);
    if (r.error) throw Object.assign(new Error(`${label}: ${r.error.message ?? JSON.stringify(r.error)}`), { rpcError: true });
    return r.result;
  };

  async function fetchHead() {
    let head = "finalized";
    let hash = null;
    try {
      hash = result(await rpc(call("chain_getFinalizedHead")), "chain_getFinalizedHead");
      if (!HASH_RE.test(String(hash))) throw Object.assign(new Error("chain_getFinalizedHead: not a block hash"), { rpcError: true });
    } catch (e) {
      // Fall back to the best head only when the node answered but has no
      // finalized head. A timeout or HTTP error fails the whole read fast.
      if (!e?.rpcError) throw e;
      head = "best";
      hash = null;
    }
    // One batched round trip for the header and the on-chain timestamp at that block.
    const reqs = hash
      ? [call("chain_getHeader", [hash]), call("state_getStorage", [TIMESTAMP_NOW_KEY, hash])]
      : [call("chain_getHeader", []), null];
    let replies = await rpc(reqs.filter(Boolean));
    if (!Array.isArray(replies)) replies = [replies];
    const byId = new Map(replies.map((r) => [r?.id, r]));
    const header = result(byId.get(reqs[0].id), "chain_getHeader");
    const blockNumber = parseBlockNumber(header?.number);
    if (blockNumber == null) throw new Error("chain_getHeader: no block number");
    let blockTime = null;
    if (reqs[1]) {
      try { blockTime = decodeU64Le(result(byId.get(reqs[1].id), "state_getStorage")); } catch { blockTime = null; }
    }
    if (!hash) {
      // Best head: ask for its hash by number so the citation is exact.
      hash = result(await rpc(call("chain_getBlockHash", [blockNumber])), "chain_getBlockHash");
      if (!HASH_RE.test(String(hash))) throw new Error("chain_getBlockHash: not a block hash");
      try { blockTime = decodeU64Le(result(await rpc(call("state_getStorage", [TIMESTAMP_NOW_KEY, hash])), "state_getStorage")); } catch { blockTime = null; }
    }
    return { head, block_number: blockNumber, block_hash: String(hash).toLowerCase(), block_time: blockTime };
  }

  function shape(entry, { source, status, error = null, t, attemptedAt = t }) {
    return {
      read_at: entry ? iso(entry.at) : null,
      attempted_at: iso(attemptedAt),
      block_number: entry?.block_number ?? null,
      block_hash: entry?.block_hash ?? null,
      block_time: entry?.block_time != null ? iso(entry.block_time) : null,
      head: entry?.head ?? null,
      source,
      status,
      cache_age_s: source === "cache" && entry ? secs(t - entry.at) : null,
      refresh_interval_s: secs(cacheMs),
      rpc: rpcUrl,
      error,
    };
  }

  async function read() {
    const t = now();
    if (demo) {
      return { ...shape(null, { source: "none", status: "unknown", t }), error: "demo mode: no chain read" };
    }
    if (last && t - last.at < cacheMs) return shape(last, { source: "cache", status: "cached", t });
    if (lastFail && t - lastFail.at < cacheMs && (!last || lastFail.at > last.at)) return failed(lastFail, t);
    if (!pending) {
      const startedAt = t;
      pending = fetchHead()
        .then((h) => { last = { ...h, at: now() }; lastFail = null; return { ok: true }; })
        .catch((e) => { lastFail = { at: startedAt, error: String(e?.message ?? e) }; return { ok: false }; })
        .finally(() => { pending = null; });
    }
    const r = await pending;
    const t2 = now();
    if (r.ok) return shape(last, { source: "live-rpc", status: "fresh", t: t2 });
    return failed(lastFail, t2);
  }

  function failed(f, t) {
    if (last) return shape(last, { source: "cache", status: "stale", error: f.error, t, attemptedAt: f.at });
    return shape(null, { source: "none", status: "unknown", error: f.error, t, attemptedAt: f.at });
  }

  return { read, get last() { return last; }, rpcUrl, cacheMs };
}

/* ------------------------------ data paths ------------------------------ */

/**
 * Where each tool's payload comes from. `ttl_s` is the in-process cache for
 * that upstream (a fresh MCP process reads live on its first call). `kind`:
 *   indexer  — public HTTP API, cached in memory for ttl_s
 *   state    — this tracker's own stored state under DATA_DIR
 *   file     — a local file re-read on every call
 *   none     — computed from the arguments; no network
 */
export const SOURCE_SPECS = {
  vouchers: { kind: "indexer", what: "voucher index", configKey: "voucherApi", ttlMs: 30_000 },
  faucet: { kind: "indexer", what: "faucet /limits and /health", configKey: "faucetUrl", ttlMs: 15_000 },
  miners: { kind: "indexer", what: "miner lists", configKey: "minerSources", ttlMs: 15_000 },
  slots: { kind: "indexer", what: "miner terms, pick probes and session offers", configKey: "minerSources", ttlMs: 15_000 },
  reports: { kind: "indexer", what: "GitHub faucet issues", configKey: "issuesRepo", ttlMs: 15 * 60_000 },
  txs: { kind: "indexer", what: "explorer account transactions", configKey: "explorerUrl", ttlMs: 60_000 },
  network: { kind: "indexer", what: "network leaderboard", configKey: "leaderboardApi", ttlKey: "leaderboardCacheMs" },
  explorerPages: { kind: "indexer", what: "explorer /api/sessions and /api/transactions pages (last good page kept on HTTP errors)", configKey: "explorerUrl", ttlKey: "leaderboardCacheMs" },
  alertState: { kind: "state", what: "stored alert snapshots and events (DATA_DIR/alerts.json), refreshed by alert passes", ttlKey: "alertRefreshMs" },
  leaderboardSnap: { kind: "state", what: "previous leaderboard snapshot for deltas (DATA_DIR/leaderboard-snapshot.json)" },
  referralEvents: { kind: "file", what: "agentwork.referral-settled/1 event log (REFERRAL_EVENTS or DATA_DIR/referral-settled.json), re-read every call" },
  claims: { kind: "file", what: "optional referral claim records (REFERRAL_CLAIMS), re-read every call" },
};

export const TOOL_DATA_PATHS = {
  check_wallet: ["vouchers", "faucet", "txs", "miners", "slots", "reports", "alertState", "referralEvents"],
  get_vouchers: ["vouchers", "faucet", "miners", "slots", "reports"],
  refill_status: ["alertState", "faucet", "vouchers", "txs"],
  recent_alerts: ["alertState"],
  sponsored_sessions: ["referralEvents"],
  starter_slots: ["slots", "miners", "vouchers", "faucet"],
  leaderboard: ["network", "explorerPages", "vouchers", "txs", "leaderboardSnap"],
  referral_link: [],
  referrals: ["txs", "vouchers", "claims"],
  // CLI-only commands.
  alerts: ["alertState", "faucet", "vouchers", "txs"],
};

export const TOOL_NOTES = {
  refill_status: "A wallet the tracker already watches (ALERT_ADDRESSES) is answered from its stored alert snapshot, refreshed every ALERT_POLL_MS by the HTTP server or by each `alerts` CLI run; the stdio MCP server never polls. An unwatched wallet gets a live preview from the faucet, voucher index and explorer.",
  recent_alerts: "Stored events only. They appear after an alert pass (server ALERT_POLL_MS, default 300 s, or an `alerts` cron run).",
  sponsored_sessions: "No network. The event log is re-read on every call; fail closed when missing or malformed.",
  referral_link: "No network; built from the arguments.",
};

function publicUrl(config, key) {
  const v = config?.[key];
  if (key === "minerSources") return Array.isArray(v) ? v.map((s) => s.url) : [];
  if (key === "issuesRepo") return v ? `https://github.com/${v}/issues` : null;
  return typeof v === "string" ? v : null;
}

/**
 * Builds the `data_path` block for a tool.
 * `fetches` is the app's map of { sourceName: lastSuccessfulFetchMs }.
 */
export function dataPathFor(tool, { config = {}, fetches = {}, now = Date.now() } = {}) {
  const names = TOOL_DATA_PATHS[tool] ?? [];
  const sources = names.map((name) => {
    const s = SOURCE_SPECS[name];
    const ttlMs = s.ttlMs ?? (s.ttlKey ? Number(config[s.ttlKey]) : NaN);
    const at = fetches[name];
    const out = { name, kind: s.kind, what: s.what };
    if (s.configKey) out.url = publicUrl(config, s.configKey);
    out.refresh_interval_s = Number.isFinite(ttlMs) && ttlMs > 0 ? secs(ttlMs) : null;
    if (s.kind === "indexer") {
      out.fetched_at = Number.isFinite(at) ? iso(at) : null;
      out.age_s = Number.isFinite(at) ? secs(now - at) : null;
    }
    return out;
  });
  const out = { tool, live: names.some((n) => SOURCE_SPECS[n].kind === "indexer"), sources };
  if (TOOL_NOTES[tool]) out.note = TOOL_NOTES[tool];
  return out;
}

/** Attaches `provenance` to a JSON object result without overwriting the payload. */
export function withProvenance(payload, provenance) {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) return { ...payload, provenance };
  return { result: payload, provenance };
}

export const unknownHead = (error) => ({ read_at: null, attempted_at: new Date().toISOString(), block_number: null, block_hash: null, block_time: null, head: null, source: "none", status: "unknown", cache_age_s: null, refresh_interval_s: null, rpc: null, error });

/**
 * Provenance for one tool answer: the chain head (read alongside the tool call
 * when `headRead` is given) plus the tool's data path. Never throws; a failed
 * head read is reported as stale or unknown rather than invented.
 */
export async function provenanceFor(app, tool, payload, headRead) {
  if (typeof app?.provenance !== "function") return { ...unknownHead("app has no provenance reader"), data_path: { tool, live: false, sources: [] } };
  let head;
  try { head = await (headRead ?? app.provenance()); } catch (e) { head = unknownHead(String(e?.message ?? e)); }
  head ??= unknownHead("head read failed");
  let dataPath;
  try { dataPath = typeof app.dataPath === "function" ? app.dataPath(tool) : (await app.provenance(tool)).data_path; } catch { dataPath = { tool, live: false, sources: [] }; }
  const indexHead = typeof payload?.head === "number" ? payload.head
    : typeof payload?.vouchers?.head === "number" ? payload.vouchers.head : null;
  if (indexHead != null && dataPath) {
    dataPath = { ...dataPath, index_head: indexHead, index_lag_blocks: Number.isInteger(head.block_number) ? head.block_number - indexHead : null };
  }
  const { data_path: _ignored, ...h } = head;
  return { ...h, data_path: dataPath };
}
