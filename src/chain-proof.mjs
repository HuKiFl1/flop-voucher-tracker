// Storage-proof citations for on-chain reads, and their verifier.
//
// A citation pins a read to one FINALIZED block:
//   block header fields  --blake2_256(SCALE header)-->  block hash
//   header.state_root    --state_getReadProof nodes-->  each storage value
// so anyone holding the JSON can check it offline (header hash + trie proof),
// and online re-fetch the header by hash and confirm the block is canonical
// and finalized on a node of their choosing.
//
// What is proven: FLOP balances and account nonce (System::Account) and the
// block's own timestamp (Timestamp::Now). Everything this tracker reads from
// indexers (voucher totals, faucet, explorer, miner lists) is NOT proven and
// is labelled that way; see UNPROVEN_SOURCES.
//
// Finality: FLOP Testnet authors blocks with BABE and finalizes them with
// AlephBFT (pallet_aleph), not GRANDPA. This module only ever reads at the
// node's finalized head (chain_getFinalizedHead) and never falls back to the
// best head, so the reorg depth it assumes is 0: a finalized block is not
// reverted. Finality itself is taken from the RPC node you verify against;
// AlephBFT justifications are not checked here.
//
// Read-only and keyless: only public JSON-RPC reads, never a signature or a key.
import { Buffer } from "node:buffer";
import { blake2_256, blake2_128Concat, twox128, fromHex, toHex } from "./hashing.mjs";
import { decodeCompact, encodeCompact, proofDb, lookup, ProofError } from "./trie.mjs";
import { decodeSs58 } from "./ss58.mjs";

export const CITATION_SCHEMA = "flop-voucher-tracker/citation@1";
export const DEFAULT_RPC_URL = "https://testnet.flop.network";
export const TOKEN_DECIMALS = 18;
export const MAX_ADDRESSES = 16;

export const FINALITY = Object.freeze({
  rule: "finalized-only",
  head: "finalized",
  gadget: "AlephBFT (pallet_aleph); blocks are authored by BABE",
  reorg_depth_assumed: 0,
  note: "Reads are pinned to the node's finalized head (chain_getFinalizedHead); the best head is never used for a citation. A finalized AlephBFT block is not reverted, so no confirmation depth is added. Finality is confirmed by the RPC node the verifier asks; AlephBFT justifications are not checked by this tool.",
});

export const UNPROVEN_SOURCES = Object.freeze({
  vouchers: "voucher index (flopmesh /api/vouchers): per-account totals aggregated from Ledger::Credits/Holds, which are keyed by receipt, so one storage proof cannot show a per-account total",
  faucet: "faucet HTTP API (/limits, /health): off-chain service state",
  miners: "miner lists: off-chain HTTP",
  slots: "miner terms, pick probes and session offers: off-chain HTTP",
  reports: "GitHub issues: off-chain",
  txs: "explorer API: an indexer, not chain storage",
  network: "network leaderboard API: an indexer",
  explorerPages: "explorer API pages: an indexer",
  alertState: "this tracker's own stored state",
  leaderboardSnap: "this tracker's own stored state",
  referralEvents: "local agentwork event log",
  claims: "local claim records",
});

const HASH_RE = /^0x[0-9a-f]{64}$/;
const HEX_RE = /^0x([0-9a-f]{2})*$/;

/* ------------------------------ storage keys ----------------------------- */
const PREFIX = {
  systemAccount: Buffer.concat([twox128("System"), twox128("Account")]),
  timestampNow: Buffer.concat([twox128("Timestamp"), twox128("Now")]),
};
export const TIMESTAMP_NOW_KEY = toHex(PREFIX.timestampNow);
export const systemAccountKey = (accountIdHex) => {
  const id = fromHex(accountIdHex);
  if (id.length !== 32) throw new TypeError("account id must be 32 bytes");
  return toHex(Buffer.concat([PREFIX.systemAccount, blake2_128Concat(id)]));
};

/* -------------------------------- decoders ------------------------------- */
const u128 = (b, o) => (b.readBigUInt64LE(o + 8) << 64n) | b.readBigUInt64LE(o);
export function formatUnits(v, decimals = TOKEN_DECIMALS) {
  const s = v.toString().padStart(decimals + 1, "0");
  const int = s.slice(0, -decimals);
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}

/** frame_system::AccountInfo<u32, pallet_balances::AccountData<u128>> — exactly 80 bytes. */
export function decodeAccountInfo(buf) {
  if (buf.length !== 80) throw new ProofError(`AccountInfo must be 80 bytes, got ${buf.length}`, "bad_value");
  const free = u128(buf, 16), reserved = u128(buf, 32), frozen = u128(buf, 48), flags = u128(buf, 64);
  return {
    nonce: buf.readUInt32LE(0), consumers: buf.readUInt32LE(4), providers: buf.readUInt32LE(8), sufficients: buf.readUInt32LE(12),
    free: free.toString(), reserved: reserved.toString(), frozen: frozen.toString(), flags: "0x" + flags.toString(16),
    free_flop: formatUnits(free), reserved_flop: formatUnits(reserved), frozen_flop: formatUnits(frozen),
  };
}
export function decodeMoment(buf) {
  if (buf.length !== 8) throw new ProofError(`Timestamp::Now must be 8 bytes, got ${buf.length}`, "bad_value");
  const ms = Number(buf.readBigUInt64LE(0));
  return { ms, iso: new Date(ms).toISOString() };
}

/* --------------------------------- header -------------------------------- */
/** SCALE-encodes a Substrate header (u32 compact number, DigestItems already encoded). */
export function encodeHeader(b) {
  const logs = b.digest_logs ?? [];
  return Buffer.concat([
    fromHex(b.parent_hash), encodeCompact(b.number), fromHex(b.state_root), fromHex(b.extrinsics_root),
    encodeCompact(logs.length), ...logs.map((l) => fromHex(l)),
  ]);
}
export const headerHash = (b) => toHex(blake2_256(encodeHeader(b)));

export function blockFromRpcHeader(h) {
  if (!h || typeof h !== "object") throw new Error("chain_getHeader: empty header");
  const number = typeof h.number === "string" ? parseInt(h.number, 16) : h.number;
  if (!Number.isSafeInteger(number) || number < 0) throw new Error("chain_getHeader: bad block number");
  return {
    number,
    parent_hash: String(h.parentHash).toLowerCase(),
    state_root: String(h.stateRoot).toLowerCase(),
    extrinsics_root: String(h.extrinsicsRoot).toLowerCase(),
    digest_logs: (h.digest?.logs ?? []).map((l) => String(l).toLowerCase()),
  };
}

/* ------------------------------- item specs ------------------------------ */
// Each item kind says how its key is derived and how its value decodes. The
// verifier derives the key itself; it never trusts a key from the citation.
const KINDS = {
  timestamp_now: {
    key: () => TIMESTAMP_NOW_KEY,
    decode: decodeMoment,
    storage: "Timestamp::Now",
  },
  system_account: {
    key: (item) => systemAccountKey(item.account_id),
    decode: decodeAccountInfo,
    storage: "System::Account",
  },
};

function accountItem(address) {
  const d = decodeSs58(address);
  if (!d.ok) throw new Error(`not a valid SS58 address (${d.reason})`);
  const account_id = "0x" + d.publicKey;
  return { kind: "system_account", storage: KINDS.system_account.storage, address, account_id, key: systemAccountKey(account_id) };
}

/* ------------------------------- RPC client ------------------------------ */
export function createRpc({ rpcUrl = DEFAULT_RPC_URL, fetchImpl = globalThis.fetch, timeoutMs = 15_000 } = {}) {
  let id = 0;
  async function post(body) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(rpcUrl, {
        method: "POST", signal: ctl.signal,
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": "flop-voucher-tracker" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) throw Object.assign(new Error(`RPC HTTP ${res.status}${text ? `: ${text.slice(0, 80).trim()}` : ""}`), { transient: true });
      try { return JSON.parse(text); } catch { throw Object.assign(new Error(`RPC returned non-JSON: ${text.slice(0, 80).trim()}`), { transient: true }); }
    } catch (e) {
      if (e?.name === "AbortError") throw Object.assign(new Error("RPC timeout"), { transient: true });
      throw e;
    } finally { clearTimeout(t); }
  }
  const unwrap = (r, method) => {
    if (!r || typeof r !== "object") throw Object.assign(new Error(`${method}: empty reply`), { transient: true });
    if (r.error) throw Object.assign(new Error(`${method}: ${r.error.message ?? JSON.stringify(r.error)}`), { rpcError: true });
    return r.result;
  };
  /** Calls [[method, params], ...] in one batch; results in the same order. */
  async function batch(calls) {
    const reqs = calls.map(([method, params = []]) => ({ jsonrpc: "2.0", id: ++id, method, params }));
    let replies = await post(reqs);
    if (!Array.isArray(replies)) replies = [replies];
    const byId = new Map(replies.map((r) => [r?.id, r]));
    return reqs.map((q) => unwrap(byId.get(q.id), q.method));
  }
  const call = async (method, params = []) => (await batch([[method, params]]))[0];
  return { rpcUrl, call, batch };
}

/* -------------------------------- citing --------------------------------- */
/**
 * Reads System::Account for each address (plus Timestamp::Now) with a storage
 * proof at the finalized head, checks the proof locally, and returns a
 * citation. Throws if the node has no finalized head or the proof does not
 * verify; it never returns an unverified or best-head citation.
 */
export async function citeAccounts(addresses, { rpc = createRpc(), now = () => Date.now() } = {}) {
  const list = [...new Set((addresses ?? []).map((a) => String(a).trim()).filter(Boolean))];
  if (!list.length) throw new Error("give at least one SS58 address");
  if (list.length > MAX_ADDRESSES) throw new Error(`at most ${MAX_ADDRESSES} addresses per citation`);
  const accounts = list.map(accountItem);
  const items = [{ kind: "timestamp_now", storage: KINDS.timestamp_now.storage, key: TIMESTAMP_NOW_KEY }, ...accounts];

  const finalized = String(await rpc.call("chain_getFinalizedHead")).toLowerCase();
  if (!HASH_RE.test(finalized)) throw new Error("chain_getFinalizedHead: not a block hash (no finalized head, refusing to cite the best head)");
  const [header, readProof, genesis, runtime] = await rpc.batch([
    ["chain_getHeader", [finalized]],
    ["state_getReadProof", [items.map((i) => i.key), finalized]],
    ["chain_getBlockHash", [0]],
    ["state_getRuntimeVersion", [finalized]],
  ]);
  const block = blockFromRpcHeader(header);
  const hash = headerHash(block);
  if (hash !== finalized) throw new Error(`header for ${finalized} hashes to ${hash}; refusing to cite it`);
  if (String(readProof?.at ?? finalized).toLowerCase() !== finalized) throw new Error("state_getReadProof answered for a different block");
  const proof = [...new Set((readProof?.proof ?? []).map((p) => String(p).toLowerCase()))].sort();

  // Values come out of the proof itself, not a separate state_getStorage call,
  // so the value and its proof cannot come from two different reads.
  const db = proofDb(proof);
  for (const it of items) {
    const r = lookup(block.state_root, it.key, db);
    it.value = r.found ? toHex(r.value) : null;
    it.decoded = r.found ? KINDS[it.kind].decode(r.value) : null;
  }
  const time = items[0].decoded;
  return {
    schema: CITATION_SCHEMA,
    claim: `Storage values below are the state of finalized block #${block.number} (${hash}).`,
    chain: {
      genesis_hash: String(genesis).toLowerCase(),
      spec_name: runtime?.specName ?? null,
      spec_version: runtime?.specVersion ?? null,
      state_version: runtime?.stateVersion ?? null,
      rpc: rpc.rpcUrl ?? null,
    },
    finality: { ...FINALITY },
    block: { hash, ...block, time: time ? time.iso : null },
    read_at: new Date(now()).toISOString(),
    items,
    proof,
  };
}

/* ------------------------------- verifying ------------------------------- */
/**
 * Checks a citation. Offline checks always run:
 *   shape · header hash · per-item key derivation · trie proof against
 *   state_root · stored value · decoded fields · block time
 * Online checks (unless offline) re-fetch the header BY HASH from `rpc` and
 * confirm genesis, state root, canonical hash at that height, and finality.
 *
 * verdict:
 *   "valid"                            all offline + online checks pass (terminal)
 *   "invalid"                          any check failed (terminal; a later RPC answer cannot flip it)
 *   "proof_valid_finality_unchecked"   offline checks pass; finality not confirmed (offline, or RPC error) — retry later
 *   "not_finalized_on_node"            offline checks pass, but the node has not finalized that height yet — retry later
 * The answer is always "as of" the cited block, never the current state.
 */
export async function verifyCitation(citation, { rpc = null, offline = false } = {}) {
  const checks = [];
  const check = (name, ok, detail = null) => { checks.push({ name, ok: !!ok, ...(detail ? { detail } : {}) }); return !!ok; };
  const done = (verdict, extra = {}) => ({
    valid: verdict === "valid",
    verdict,
    terminal: verdict === "valid" || verdict === "invalid",
    as_of: citation?.block ? { block_number: citation.block.number ?? null, block_hash: citation.block.hash ?? null, block_time: citation.block.time ?? null } : null,
    checks,
    note: "About the cited block only. It says nothing about the state now; prove again to cite the current state.",
    ...extra,
  });

  // 1. Shape.
  const shapeErr = shapeError(citation);
  if (!check("shape", !shapeErr, shapeErr)) return done("invalid");
  const b = citation.block;

  // 2. Header fields hash to the cited block hash (binds state_root to the hash).
  let h;
  try { h = headerHash(b); } catch (e) { h = `error: ${e.message}`; }
  if (!check("header_hash", h === b.hash, h === b.hash ? null : `header fields hash to ${h}, not ${b.hash}`)) return done("invalid");

  // 3. Proof → values.
  let db;
  try { db = proofDb(citation.proof); } catch (e) { check("proof_nodes", false, e.message); return done("invalid"); }
  check("proof_nodes", true, `${db.size} distinct nodes`);
  const seen = new Set();
  const items = [];
  for (const [i, it] of citation.items.entries()) {
    const label = `items[${i}] ${it.kind}${it.address ? ` ${it.address}` : ""}`;
    const spec = KINDS[it.kind];
    if (!check(`${label}: kind`, !!spec, spec ? null : `unknown item kind ${it.kind}`)) return done("invalid");
    if (it.kind === "system_account") {
      const d = decodeSs58(String(it.address ?? ""));
      const ok = d.ok && "0x" + d.publicKey === String(it.account_id).toLowerCase();
      if (!check(`${label}: address`, ok, ok ? null : "address does not decode to account_id")) return done("invalid");
    }
    let key;
    try { key = spec.key(it); } catch (e) { key = null; }
    if (!check(`${label}: key`, key && key === String(it.key).toLowerCase(), key === it.key ? null : `expected key ${key}`)) return done("invalid");
    if (!check(`${label}: distinct`, !seen.has(key), seen.has(key) ? "duplicate key" : null)) return done("invalid");
    seen.add(key);
    let r;
    try { r = lookup(b.state_root, key, db); } catch (e) {
      check(`${label}: proof`, false, `${e.code ?? "error"}: ${e.message}`);
      return done("invalid");
    }
    const proven = r.found ? toHex(r.value) : null;
    if (!check(`${label}: value`, proven === (it.value === null ? null : String(it.value).toLowerCase()), proven === it.value ? (r.found ? "present" : "proven absent") : `proof gives ${proven ?? "absent"}`)) return done("invalid");
    let decoded = null;
    try { decoded = r.found ? spec.decode(r.value) : null; } catch (e) { check(`${label}: decode`, false, e.message); return done("invalid"); }
    if (!check(`${label}: decoded`, sameJson(decoded, it.decoded), sameJson(decoded, it.decoded) ? null : "decoded fields do not match the proven value")) return done("invalid");
    items.push({ kind: it.kind, storage: spec.storage, ...(it.address ? { address: it.address } : {}), found: r.found, decoded });
  }
  // block.time is only trusted when it is the proven Timestamp::Now of that block.
  const ts = items.find((x) => x.kind === "timestamp_now");
  if (b.time != null) {
    const ok = ts?.found === true && ts.decoded?.iso === b.time;
    if (!check("block_time", ok, ok ? null : ts ? `proven Timestamp::Now is ${ts.decoded?.iso ?? "absent"}` : "block.time given without a Timestamp::Now item")) return done("invalid", { items });
  }

  // 4. Online: the cited block exists on a node, is canonical and finalized.
  if (offline || !rpc) {
    check("finality", false, offline ? "skipped (offline)" : "skipped (no RPC)");
    return done("proof_valid_finality_unchecked", { items });
  }
  try {
    const [hdr, genesis, finalized] = await rpc.batch([
      ["chain_getHeader", [b.hash]],
      ["chain_getBlockHash", [0]],
      ["chain_getFinalizedHead", []],
    ]);
    if (!check("genesis", String(genesis).toLowerCase() === citation.chain.genesis_hash, `node genesis ${genesis}`)) return done("invalid", { items });
    const [canon, finHdr] = await rpc.batch([["chain_getBlockHash", [b.number]], ["chain_getHeader", [finalized]]]);
    const finNumber = blockFromRpcHeader(finHdr).number;
    // A node that has not finalized this height yet can still be on another
    // fork there, so nothing about canonicality is final until it has.
    if (finNumber < b.number) {
      check("finalized", false, `node finalized head is #${finNumber}, below #${b.number}`);
      return done("not_finalized_on_node", { items });
    }
    if (canon == null) {
      check("canonical", false, `node has no block at #${b.number} (pruned or warp-synced?); ask another node`);
      return done("proof_valid_finality_unchecked", { items });
    }
    // Finalized at or above this height and a different hash there: the cited
    // block was never finalized on this chain. Final.
    if (!check("canonical", String(canon).toLowerCase() === b.hash, `canonical hash at #${b.number} is ${canon}`)) return done("invalid", { items });
    if (!hdr) {
      check("header_by_hash", false, "node returned no header for a hash it lists as canonical");
      return done("proof_valid_finality_unchecked", { items });
    }
    const live = blockFromRpcHeader(hdr);
    const same = live.state_root === b.state_root && live.number === b.number && live.parent_hash === b.parent_hash;
    if (!check("header_by_hash", same, same ? `state_root ${live.state_root}` : "node header for this hash differs")) return done("invalid", { items });
    check("finalized", true, `node finalized head #${finNumber} >= #${b.number}`);
    return done("valid", { items, verified_against: rpc.rpcUrl ?? null });
  } catch (e) {
    check("finality", false, `RPC error: ${e.message}`);
    return done("proof_valid_finality_unchecked", { items, error: e.message });
  }
}

function shapeError(c) {
  if (!c || typeof c !== "object") return "citation is not an object";
  if (c.schema !== CITATION_SCHEMA) return `schema must be ${CITATION_SCHEMA}`;
  const b = c.block;
  if (!b || typeof b !== "object") return "missing block";
  for (const k of ["hash", "parent_hash", "state_root", "extrinsics_root"]) if (!HASH_RE.test(String(b[k]))) return `block.${k} must be a lowercase 0x hash`;
  if (!Number.isSafeInteger(b.number) || b.number < 0) return "block.number must be a non-negative integer";
  if (!Array.isArray(b.digest_logs) || !b.digest_logs.every((l) => HEX_RE.test(String(l)))) return "block.digest_logs must be lowercase hex";
  if (!c.chain || !HASH_RE.test(String(c.chain.genesis_hash))) return "chain.genesis_hash must be a lowercase 0x hash";
  if (c.finality?.head !== "finalized") return "only finalized-head citations are accepted";
  if (!Array.isArray(c.items) || c.items.length === 0 || c.items.length > MAX_ADDRESSES + 1) return "items must be a non-empty array";
  for (const it of c.items) {
    if (!it || typeof it !== "object") return "item is not an object";
    if (it.value !== null && !HEX_RE.test(String(it.value))) return "item.value must be lowercase hex or null";
  }
  if (!Array.isArray(c.proof)) return "proof must be an array";
  return null;
}

function sameJson(a, b) { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); }

export { ProofError, decodeCompact };
