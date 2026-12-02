// Provenance for every MCP tool result and CLI JSON output.
//
// Each answer carries the chain head it was read against, so a verdict can be
// cited and rerun later by block hash, state root and time. The head is the
// node's FINALIZED head (chain_getFinalizedHead). FLOP Testnet finalizes with
// AlephBFT (blocks are authored by BABE); a finalized block is not reverted,
// so the reorg depth assumed is 0. Since 0.7.0 there is no best-head
// fallback: a node with no finalized head gives `status: "unknown"`.
//
// The header is checked locally: its SCALE encoding must hash (blake2_256) to
// the finalized hash the node named, so `state_root` is bound to `block_hash`.
//
// The head is cached for a short interval so a burst of tool calls does not
// hammer the public node. A cached head is labelled `source: "cache"` with its
// age. If the RPC fails, the last good head is returned with `status: "stale"`
// and the error; with no prior head every block field is null and
// `status: "unknown"`. A head is never invented.
//
// Note: most tool payloads come from public indexers (voucher index,
// explorer, faucet, miner lists) or local state, not from chain storage, and
// are NOT proven: each `data_path` source says `proven: false` and why. On-chain
// balances can be proven with `prove_balance` / `prove`, which return a
// storage-proof citation that `verify_citation` / `verify` checks.

import { headerHash, blockFromRpcHeader, UNPROVEN_SOURCES } from "./chain-proof.mjs";

export const DEFAULT_RPC_URL = "https://testnet.flop.network";
export const DEFAULT_HEAD_CACHE_MS = 6_000;
// pallet_timestamp `Timestamp::Now` storage key: twox128("Timestamp") ++ twox128("Now").
export const TIMESTAMP_NOW_KEY = "0xf0c365c3cf59d671eb72da0e7a4113c49f1f0515f462cdcf84e0f1d6045dfcbb";

const HASH_RE = /^0x[0-9a-f]{64}$/;

/** Short finality statement carried by every provenance object. */
export const FINALITY_SUMMARY = Object.freeze({ rule: "finalized-only", gadget: "AlephBFT", reorg_depth_assumed: 0 });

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
    // Finalized head only. No best-head fallback: an unfinalized read can be
    // reorged away, and a citation of it could later point at nothing.
    const hash = String(result(await rpc(call("chain_getFinalizedHead")), "chain_getFinalizedHead")).toLowerCase();
    if (!HASH_RE.test(hash)) throw new Error("chain_getFinalizedHead: not a block hash (no finalized head)");
    // One batched round trip for the header and the on-chain timestamp at that block.
    const reqs = [call("chain_getHeader", [hash]), call("state_getStorage", [TIMESTAMP_NOW_KEY, hash])];
    let replies = await rpc(reqs);
    if (!Array.isArray(replies)) replies = [replies];
    const byId = new Map(replies.map((r) => [r?.id, r]));
    const block = blockFromRpcHeader(result(byId.get(reqs[0].id), "chain_getHeader"));
    // Pinned read: the header the node returned must hash to the finalized hash.
    const h = headerHash(block);
    if (h !== hash) throw new Error(`chain_getHeader: header hashes to ${h}, not the finalized hash ${hash}`);
    let blockTime = null;
    try { blockTime = decodeU64Le(result(byId.get(reqs[1].id), "state_getStorage")); } catch { blockTime = null; }
    return { head: "finalized", block_number: block.number, block_hash: hash, state_root: block.state_root, block_time: blockTime };
  }

  function shape(entry, { source, status, error = null, t, attemptedAt = t }) {
    return {
      read_at: entry ? iso(entry.at) : null,
      attempted_at: iso(attemptedAt),
      block_number: entry?.block_number ?? null,
      block_hash: entry?.block_hash ?? null,
      state_root: entry?.state_root ?? null,
      block_time: entry?.block_time != null ? iso(entry.block_time) : null,
      head: entry?.head ?? null,
      finality: FINALITY_SUMMARY,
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
  chainProof: { kind: "chain", what: "System::Account and Timestamp::Now with a storage proof (state_getReadProof) at the finalized head, checked against the header's state_root before it is returned", configKey: "rpcUrl" },
  voucherProof: { kind: "chain", what: "Ledger::Instruments (+ counter), Assets::Asset, Assets::Account, Holder::BalancesOnHold, Ledger::CounterForCredits and any listed Ledger::Credits entries, with one storage proof (state_getReadProof) at the finalized head, checked against the header's state_root before it is returned", configKey: "rpcUrl" },
  claimBasisProof: { kind: "chain", what: "K voucher storage proofs (Assets::Account and the rest of prove_vouchers) at K finalized blocks, plus optional FLOPCLAIM remark extrinsics proven against extrinsics_root, each block cross-checked on any configured extra node, all checked locally before they are returned", configKey: "rpcUrl" },
  windowProof: { kind: "chain", what: "Merkle range proofs of Ledger::Credits and Ledger::Instruments plus the account's Assets::Account, Holder::BalancesOnHold, System::Account and System::LastRuntimeUpgrade at two (or every) finalized blocks, the headers between them, and optional signed extrinsics proven against extrinsics_root, all checked locally before they are returned", configKey: "rpcUrl" },
  claimRemark: { kind: "none", what: "a FLOPCLAIM remark payload built from the arguments; no network, never signs" },
  citationCheck: { kind: "chain", what: "the citation you pass in, checked offline (header hash, trie proof) and then against the RPC (header by hash, canonical hash, finalized head)", configKey: "rpcUrl" },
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
  prove_balance: ["chainProof"],
  prove_vouchers: ["voucherProof"],
  verify_citation: ["citationCheck"],
  prove_claim_basis: ["claimBasisProof"],
  claim_remark: ["claimRemark"],
  prove_window: ["windowProof"],
  // CLI-only commands.
  alerts: ["alertState", "faucet", "vouchers", "txs"],
};

export const TOOL_NOTES = {
  refill_status: "A wallet the tracker already watches (ALERT_ADDRESSES) is answered from its stored alert snapshot, refreshed every ALERT_POLL_MS by the HTTP server or by each `alerts` CLI run; the stdio MCP server never polls. An unwatched wallet gets a live preview from the faucet, voucher index and explorer.",
  recent_alerts: "Stored events only. They appear after an alert pass (server ALERT_POLL_MS, default 300 s, or an `alerts` cron run).",
  sponsored_sessions: "No network. The event log is re-read on every call; fail closed when missing or malformed.",
  referral_link: "No network; built from the arguments.",
  prove_balance: "Proven: the balance fields and nonce come out of a storage proof against the finalized block's state root. For vouchers use prove_vouchers.",
  prove_vouchers: "Proven: per-leg voucher balances (Assets::Account) at the finalized block, complete over the proven instrument set. Listed receipts are proven one by one; receipts.complete says whether every pending credit in state was listed.",
  verify_citation: "The verdict is about the cited block only, never the current state.",
  prove_claim_basis: "Proven: voucher balances at several finalized blocks (the sizing figure is the window minimum), and any listed FLOPCLAIM remark from the account (a signed extrinsic proven against extrinsics_root). Sizing input only: nothing on FLOP locks a voucher, so the account could pledge the same proceeds elsewhere.",
  claim_remark: "No network. Builds the payload; the account holder submits it from their own wallet.",
  prove_window: "Proven: what touched the account's voucher position between two finalized blocks (or at every block with every_block). result.gap is empty only when every block is proven and every signed extrinsic from the account is accounted for; `open` lists what is not ruled out (a credit created and settled inside one block is never in a state root).",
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
    const out = s.kind === "chain"
      ? { name, kind: s.kind, what: s.what, proven: true }
      : { name, kind: s.kind, what: s.what, proven: false, proof: null, proof_reason: UNPROVEN_SOURCES[name] ?? "not chain storage" };
    if (s.configKey) out.url = publicUrl(config, s.configKey);
    out.refresh_interval_s = Number.isFinite(ttlMs) && ttlMs > 0 ? secs(ttlMs) : null;
    if (s.kind === "indexer") {
      out.fetched_at = Number.isFinite(at) ? iso(at) : null;
      out.age_s = Number.isFinite(at) ? secs(now - at) : null;
    }
    return out;
  });
  const out = { tool, live: names.some((n) => ["indexer", "chain"].includes(SOURCE_SPECS[n].kind)), proven: names.length > 0 && names.every((n) => SOURCE_SPECS[n].kind === "chain"), sources };
  if (TOOL_NOTES[tool]) out.note = TOOL_NOTES[tool];
  return out;
}

/** Attaches `provenance` to a JSON object result without overwriting the payload. */
export function withProvenance(payload, provenance) {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) return { ...payload, provenance };
  return { result: payload, provenance };
}

export const unknownHead = (error) => ({ read_at: null, attempted_at: new Date().toISOString(), block_number: null, block_hash: null, state_root: null, block_time: null, head: null, finality: FINALITY_SUMMARY, source: "none", status: "unknown", cache_age_s: null, refresh_interval_s: null, rpc: null, error });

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
