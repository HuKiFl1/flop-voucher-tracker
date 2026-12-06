// Storage-proof citations for on-chain reads, and their verifier.
//
// A citation pins a read to one FINALIZED block:
//   block header fields  --blake2_256(SCALE header)-->  block hash
//   header.state_root    --state_getReadProof nodes-->  each storage value
// so anyone holding the JSON can check it offline (header hash + trie proof),
// and online re-fetch the header by hash and confirm the block is canonical
// and finalized on a node of their choosing.
//
// What is proven: FLOP balances and account nonce (System::Account), the
// block's own timestamp (Timestamp::Now), and (0.8.0) an account's voucher
// balances per earning leg (Assets::Account under each Ledger instrument, with
// the instrument set, network supply, holds and pending per-receipt credits;
// see voucher-proof.mjs). Everything this tracker reads from indexers (the
// voucher index, faucet, explorer, miner lists) is NOT proven and is labelled
// that way; see UNPROVEN_SOURCES.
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
import { compactCodeProof, citeCodePin, verifyCodePin, storageLayout, headerSignalsRuntimeEnvironmentUpdate } from "./events-proof.mjs";
import { decodeSs58 } from "./ss58.mjs";
import { pinRuntime, checkRuntimeRecord } from "./executed-runtime.mjs";
import { assertChainSpec, chainSpecFor } from "./chain-spec.mjs";
import {
  VOUCHER_CITATION_SCHEMA, VOUCHER_KINDS, MAX_RECEIPTS, MAX_INSTRUMENTS, PREFIXES as VOUCHER_PREFIXES,
  voucherItems, summarizeVouchers, idFromSingleMapKey,
} from "./voucher-proof.mjs";

export const CITATION_SCHEMA = "flop-voucher-tracker/citation@1";
export const DEFAULT_RPC_URL = "https://testnet.flop.network";
export const TOKEN_DECIMALS = 18;
export const MAX_ADDRESSES = 16;
export { VOUCHER_CITATION_SCHEMA, MAX_RECEIPTS };

export const FINALITY = Object.freeze({
  rule: "finalized-only",
  head: "finalized",
  gadget: "AlephBFT (pallet_aleph); blocks are authored by BABE",
  reorg_depth_assumed: 0,
  note: "Reads are pinned to the node's finalized head (chain_getFinalizedHead); the best head is never used for a citation. A finalized AlephBFT block is not reverted, so no confirmation depth is added. Finality is confirmed by the RPC node the verifier asks; AlephBFT justifications are not checked by this tool.",
});

export const UNPROVEN_SOURCES = Object.freeze({
  vouchers: "voucher index (flopmesh /api/vouchers): an indexer's copy of Assets::Account voucher balances. Use prove_vouchers for the same numbers with a storage proof",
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
  claimRemark: "built from the arguments; nothing is read from the chain",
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
  ...VOUCHER_KINDS,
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

  return readAtFinalized(items, { rpc, now, uses: "balance", schema: CITATION_SCHEMA, claim: (n, h) => `Storage values below are the state of finalized block #${n} (${h}).` });
}

/** The node's finalized head hash; refuses (never falls back to best) if there is none. */
async function finalizedHead(rpc) {
  const finalized = String(await rpc.call("chain_getFinalizedHead")).toLowerCase();
  if (!HASH_RE.test(finalized)) throw new Error("chain_getFinalizedHead: not a block hash (no finalized head, refusing to cite the best head)");
  return finalized;
}

/** Confirms `hash` is canonical and at or below the node's finalized head; returns it, or throws. */
export async function finalizedBlock(rpc, hash) {
  const h = String(hash ?? "").toLowerCase();
  if (!HASH_RE.test(h)) throw new Error("block hash must be a 0x 32-byte hash");
  const [hdr, fin] = await rpc.batch([["chain_getHeader", [h]], ["chain_getFinalizedHead", []]]);
  if (!hdr) throw new Error(`node has no header for ${h}`);
  const blk = blockFromRpcHeader(hdr);
  if (headerHash(blk) !== h) throw new Error(`header for ${h} hashes to ${headerHash(blk)}; refusing to cite it`);
  const [canon, finHdr] = await rpc.batch([["chain_getBlockHash", [blk.number]], ["chain_getHeader", [String(fin).toLowerCase()]]]);
  const finNumber = blockFromRpcHeader(finHdr).number;
  if (finNumber < blk.number) throw new Error(`block #${blk.number} is above the node's finalized head #${finNumber}; refusing to cite it`);
  if (String(canon).toLowerCase() !== h) throw new Error(`block ${h} is not the canonical block at #${blk.number}; refusing to cite it`);
  return h;
}

/**
 * Reads `items` (each with a derived key) with one state_getReadProof at the
 * finalized head, checks the header hash, and fills value/decoded from the
 * proof itself. Throws instead of returning anything unverified.
 */
async function readAtFinalized(items, { rpc, now, schema, claim, uses, at = null }) {
  const finalized = at ?? await finalizedHead(rpc);
  const [header, readProof, genesis] = await rpc.batch([
    ["chain_getHeader", [finalized]],
    ["state_getReadProof", [items.map((i) => i.key), finalized]],
    ["chain_getBlockHash", [0]],
  ]);
  // 0.13.0: the chain spec must have no codeSubstitutes (blocks run by wasm
  // that is not in state); refuses otherwise.
  const chainSpec = await assertChainSpec(String(genesis).toLowerCase(), { rpc });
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
  const time = items.find((i) => i.kind === "timestamp_now")?.decoded;
  const code = await pinCodeAt(rpc, { hash, ...block });
  // 0.13.0: the executing runtime is executed locally from the proven :code;
  // its own metadata must have the layout the decoders above read, and the
  // chain label is ITS Core_version (on a set_code block that is the parent's
  // code, not the node's state_getRuntimeVersion(block), which names the new one).
  const { rt, record } = await pinRuntime({ rpc, at: codeStateOf(code, hash), codeHash: code.executing_hash, uses });
  code.runtime = record;
  code.storage_layout = "verified_by_execution";
  return {
    schema,
    claim: claim(block.number, hash),
    chain: {
      genesis_hash: String(genesis).toLowerCase(),
      spec_name: rt.version.spec_name,
      spec_version: rt.version.spec_version,
      transaction_version: rt.version.transaction_version,
      state_version: rt.version.system_version,
      rpc: rpc.rpcUrl ?? null,
    },
    chain_spec: chainSpec,
    finality: { ...FINALITY },
    block: { hash, ...block, time: time ? time.iso : null },
    read_at: new Date(now()).toISOString(),
    items,
    proof,
    code,
  };
}

/** The block whose state holds a pin's executing :code: the parent on a set_code block, the block itself otherwise. */
export const codeStateOf = (pin, blockHash) => (pin.set_code_block ? (pin.parent?.block_hash ?? null) : blockHash);

/**
 * Proves :code at `block` (and at its parent when the header has 0x08).
 * Throws instead of citing storage whose executing layout cannot be pinned
 * (pruned state, missing proof, an inline runtime).
 */
export async function pinCodeAt(rpc, block) {
  const read = async (hash) => {
    const rep = await rpc.call("state_getReadProof", [["0x3a636f6465"], hash]);
    if (String(rep?.at ?? hash).toLowerCase() !== hash) throw new Error("state_getReadProof answered for a different block");
    return rep?.proof ?? [];
  };
  let parent = null;
  if (headerSignalsRuntimeEnvironmentUpdate(block)) {
    const hdr = await rpc.call("chain_getHeader", [block.parent_hash]);
    if (!hdr) throw new Error(`this block's header signals a runtime environment update, but the node has no header for its parent ${block.parent_hash}; cannot pin the executing :code`);
    const pblock = { hash: block.parent_hash, ...blockFromRpcHeader(hdr) };
    if (headerHash(pblock) !== block.parent_hash) throw new Error("the parent header does not hash to this block's parent_hash; refusing to cite it");
    try { parent = { block: pblock, nodes: await read(block.parent_hash) }; }
    catch (e) { throw new Error(`executing :code is in the parent state #${pblock.number}, which could not be proven (${e.message}); refusing to cite a layout we cannot pin`); }
  }
  try {
    const pin = citeCodePin({ block, nodes: await read(block.hash), parent });
    if (parent) pin.parent = { ...pin.parent, parent_hash: parent.block.parent_hash, state_root: parent.block.state_root, extrinsics_root: parent.block.extrinsics_root, digest_logs: parent.block.digest_logs };
    return pin;
  } catch (e) {
    throw new Error(`:code at #${block.number} could not be proven (${e.message}); refusing to cite storage whose layout is not pinned`);
  }
}


/* ------------------------------ voucher cite ------------------------------ */
/**
 * Proves one account's voucher balances at the finalized head:
 *   Ledger::CounterForInstruments + every Ledger::Instruments entry (the leg
 *   set, proven complete), Assets::Asset (network supply and holders),
 *   Assets::Account and Holder::BalancesOnHold for the account under each
 *   instrument, Ledger::CounterForCredits, and Ledger::Credits for each hinted
 *   receipt id (optional; e.g. from an indexer's Credited events).
 * Instrument ids are listed with state_getKeysPaged (unproven), but the
 * citation only verifies if the proven counter equals the number listed.
 * Hinted receipts that are another account's, on an unknown instrument, or a
 * duplicate of one already counted are left out and reported in
 * hints_rejected; they are never summed.
 */
export async function citeVouchers(address, { rpc = createRpc(), now = () => Date.now(), receipts = [], at = null } = {}) {
  const addr = String(address ?? "").trim();
  const d = decodeSs58(addr);
  if (!d.ok) throw new Error(`not a valid SS58 address (${d.reason})`);
  const hints = [...new Set((receipts ?? []).map((r) => String(r).trim().toLowerCase()).filter(Boolean))];
  if (hints.length > MAX_RECEIPTS) throw new Error(`at most ${MAX_RECEIPTS} receipt ids per citation`);
  const badHint = hints.find((h) => !HASH_RE.test(h));
  if (badHint) throw new Error(`receipt id must be a 0x 32-byte hash: ${badHint.slice(0, 80)}`);
  const accountId = "0x" + d.publicKey;

  // `at` (0.9.0) pins the read to an earlier block, but only one that is on the
  // node's canonical chain at or below its finalized head: never a best-head or
  // fork block.
  const finalized = at ? await finalizedBlock(rpc, at) : await finalizedHead(rpc);
  const prefix = VOUCHER_PREFIXES.ledgerInstruments;
  const listedKeys = await rpc.call("state_getKeysPaged", [prefix, MAX_INSTRUMENTS + 1, prefix, finalized]);
  const instruments = [...new Set((listedKeys ?? []).map((k) => idFromSingleMapKey(prefix, k)).filter(Boolean))].sort();
  if (!instruments.length) throw new Error("no Ledger instruments listed at the finalized head");
  if (instruments.length > MAX_INSTRUMENTS) throw new Error(`more than ${MAX_INSTRUMENTS} instruments listed; refusing to cite`);

  const items = [
    { kind: "timestamp_now", storage: KINDS.timestamp_now.storage, key: TIMESTAMP_NOW_KEY },
    ...voucherItems({ accountId, address: addr, instruments, receipts: hints }),
  ];
  const c = await readAtFinalized(items, {
    rpc, now, at: finalized, uses: "vouchers", schema: VOUCHER_CITATION_SCHEMA,
    claim: (n, h) => `Voucher balances of ${addr} in the state of finalized block #${n} (${h}).`,
  });

  // Drop hints that would make the sum wrong, keep the reason.
  const hints_rejected = [];
  for (;;) {
    const s = summarizeVouchers(c.items.map((i) => ({ ...i, found: i.value !== null })), { genesis: c.chain.genesis_hash });
    if (s.ok) { c.vouchers = s.vouchers; break; }
    const m = /^credit (0x[0-9a-f]{64})|^receipt (0x[0-9a-f]{64})|^earning event/.exec(s.error);
    let idx = -1;
    if (m?.[1]) idx = c.items.findIndex((i) => i.kind === "ledger_credit" && i.credit_id === m[1]);
    else if (s.check === "receipt_distinct") {
      // the later of two credits with the same receipt / earning event
      const seen = new Set();
      idx = c.items.findIndex((i) => {
        if (i.kind !== "ledger_credit" || i.value === null) return false;
        const k1 = "r" + i.decoded.receipt, k2 = `e${i.decoded.event.chain}/${i.decoded.event.block}/${i.decoded.event.index}`;
        const dup = seen.has(k1) || seen.has(k2); seen.add(k1); seen.add(k2); return dup;
      });
    }
    if (idx < 0) throw new Error(`voucher state does not check out: ${s.check}: ${s.error}`);
    hints_rejected.push({ credit_id: c.items[idx].credit_id, reason: s.check, detail: s.error });
    c.items.splice(idx, 1);
  }
  c.hints_rejected = hints_rejected;
  return c;
}

/* ------------------------------- verifying ------------------------------- */
/**
 * Checks a citation's `code` object against block `b` (whose header already
 * hashes to b.hash): shape, the parent header (on a set_code block) hashing to
 * b.parent_hash, and the :code proofs. -> { ok, pin } or { ok: false, check, error }.
 */
export function verifyCodeObject(b, cd) {
  const shapeOk = cd && typeof cd === "object" && Array.isArray(cd.proof) && typeof cd.hash === "string" && typeof cd.executing_hash === "string";
  if (!shapeOk) return { ok: false, check: "code: shape", error: "code must have proof, hash and executing_hash" };
  if (cd.parent) {
    const p = cd.parent;
    const fieldsOk = p && HASH_RE.test(String(p.block_hash)) && HASH_RE.test(String(p.state_root)) && HASH_RE.test(String(p.parent_hash)) && HASH_RE.test(String(p.extrinsics_root)) && Array.isArray(p.digest_logs) && Number.isSafeInteger(p.number);
    if (!fieldsOk) return { ok: false, check: "code: parent header", error: "code.parent is missing header fields" };
    const ph = { hash: p.block_hash, number: p.number, parent_hash: p.parent_hash, state_root: p.state_root, extrinsics_root: p.extrinsics_root, digest_logs: p.digest_logs };
    let hh; try { hh = headerHash(ph); } catch (e) { hh = `error: ${e.message}`; }
    if (hh !== p.block_hash) return { ok: false, check: "code: parent header hash", error: `parent header fields hash to ${hh}` };
    if (p.block_hash !== b.parent_hash) return { ok: false, check: "code: parent header hash", error: "parent is not this block's parent" };
  }
  let pin;
  try { pin = verifyCodePin(b, cd); } catch (e) { return { ok: false, check: "code: proof", error: e.message }; }
  if (pin.hash !== String(cd.hash).toLowerCase() || pin.executing_hash !== String(cd.executing_hash).toLowerCase()) return { ok: false, check: "code: proof", error: `proof gives executing :code ${pin.executing_hash}` };
  return { ok: true, pin };
}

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
 *   "chain_spec_unavailable"           no checked chain spec for the genesis (pass --chain-spec), so codeSubstitutes cannot be ruled out — retry with it
 *   "runtime_unavailable"              (0.13 citations) the node could not serve the executing :code to re-execute — retry, or pass --code
 * The answer is always "as of" the cited block, never the current state.
 */
export async function verifyCitation(citation, { rpc = null, offline = false, code: codeBlobs = [] } = {}) {
  const checks = [];
  const extraOut = {};
  const check = (name, ok, detail = null) => { checks.push({ name, ok: !!ok, ...(detail ? { detail } : {}) }); return !!ok; };
  const done = (verdict, extra = {}) => ({
    valid: verdict === "valid",
    verdict,
    terminal: verdict === "valid" || verdict === "invalid",
    as_of: citation?.block ? { block_number: citation.block.number ?? null, block_hash: citation.block.hash ?? null, block_time: citation.block.time ?? null } : null,
    checks,
    ...extraOut,
    note: "About the cited block only. It says nothing about the state now; prove again to cite the current state.",
    ...extra,
  });

  // 1. Shape.
  const shapeErr = shapeError(citation);
  if (!check("shape", !shapeErr, shapeErr)) return done("invalid");
  const b = citation.block;

  // 1a. Chain spec (0.13.0, every citation): a checked spec for this genesis
  // with no codeSubstitutes. A substitute means blocks ran wasm not in state.
  const spec = chainSpecFor(citation.chain.genesis_hash);
  // Missing spec / unserved runtime are retries, returned only after every other check (invalid wins).
  const specMissing = !spec;
  let runtimeUnavailable = null;
  if (!spec) check("chain_spec", false, `no checked chain spec for genesis ${citation.chain.genesis_hash}; pass the raw chain spec (--chain-spec) so codeSubstitutes can be checked`);
  else if (!check("chain_spec", !spec.code_substitutes?.length, spec.code_substitutes?.length ? `codeSubstitutes at block(s) ${spec.code_substitutes.join(", ")}` : `no codeSubstitutes (${spec.source})`)) return done("invalid");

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
    if (it.kind === "system_account" || it.account_id !== undefined) {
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
    const ids = {};
    for (const f of ["instrument", "account_id", "credit_id"]) if (it[f] !== undefined) ids[f] = String(it[f]).toLowerCase();
    items.push({ kind: it.kind, storage: spec.storage, ...(it.address ? { address: it.address } : {}), ...ids, found: r.found, decoded });
  }
  // block.time is only trusted when it is the proven Timestamp::Now of that block.
  const ts = items.find((x) => x.kind === "timestamp_now");
  if (b.time != null) {
    const ok = ts?.found === true && ts.decoded?.iso === b.time;
    if (!check("block_time", ok, ok ? null : ts ? `proven Timestamp::Now is ${ts.decoded?.iso ?? "absent"}` : "block.time given without a Timestamp::Now item")) return done("invalid", { items });
  }

  // 3a. Executing :code (0.12.0). Present on new citations; a pre-0.12 citation
  // has no `code` field and still verifies (storage layout not pinned).
  if (citation.code !== undefined) {
    const cd = citation.code;
    const v = verifyCodeObject(b, cd);
    if (!v.ok) { check(v.check, false, v.error); return done("invalid"); }
    const pin = v.pin;
    if (!check("code: proof", pin.hash === String(cd.hash).toLowerCase() && pin.executing_hash === String(cd.executing_hash).toLowerCase(), `executing :code ${pin.executing_hash}`)) return done("invalid");
    if (cd.runtime !== undefined) {
      // 0.13.0: the layout is verified by executing that :code; re-execute.
      const uses = citation.schema === VOUCHER_CITATION_SCHEMA ? "vouchers" : "balance";
      if (!check("code: storage_layout", cd.storage_layout === "verified_by_execution", `storage_layout is ${cd.storage_layout}`)) return done("invalid");
      const r = await checkRuntimeRecord(cd.runtime, { rpcs: rpc ? [rpc] : [], at: codeStateOf(pin, b.hash), blobs: codeBlobs, uses, offline: offline || !rpc, expectCodeHash: pin.executing_hash });
      if (r.status === "mismatch") { check("code: runtime", false, r.detail); return done("invalid"); }
      const rv = cd.runtime;
      const labelOk = citation.chain.spec_name === rv.spec_name && citation.chain.spec_version === rv.spec_version && (citation.chain.transaction_version ?? null) === (rv.transaction_version ?? null);
      if (!check("code: chain label", labelOk, `chain says ${citation.chain.spec_name}/${citation.chain.spec_version} tx ${citation.chain.transaction_version}, executing runtime ${rv.spec_name}/${rv.spec_version} tx ${rv.transaction_version}`)) return done("invalid");
      if (r.status === "unavailable") { check("code: runtime", false, r.detail); runtimeUnavailable = r.detail; } else check("code: runtime", true, r.detail);
      extraOut.code = { hash: pin.hash, executing_hash: pin.executing_hash, set_code_block: pin.set_code_block, storage_layout: "verified_by_execution", runtime: { ...rv, reexecuted: r.status === "ok" } };
    } else {
      const layout = storageLayout(pin.executing_hash);
      if (!check("code: storage_layout", cd.storage_layout === layout, `storage_layout is ${layout} for executing :code ${pin.executing_hash} (0.12 citation: by known code hash)`)) return done("invalid");
      extraOut.code = { hash: pin.hash, executing_hash: pin.executing_hash, set_code_block: pin.set_code_block, storage_layout: layout };
    }
  } else {
    check("code", true, "not proven (citation predates 0.12.0); storage layout is assumed from LastRuntimeUpgrade / the node's runtime version");
  }

  // 3b. Voucher citations: the summary is recomputed from the proven items only.
  if (citation.schema === VOUCHER_CITATION_SCHEMA) {
    const s = summarizeVouchers(items, { genesis: citation.chain.genesis_hash });
    if (!check(`vouchers: ${s.ok ? "summary" : s.check}`, s.ok, s.ok ? null : s.error)) return done("invalid", { items });
    const same = sameJson(s.vouchers, citation.vouchers);
    if (!check("vouchers: summary", same, same ? `agent ${s.vouchers.agent_vouchers ?? "n/a"} vouchers; receipts ${s.vouchers.receipts.complete ? "complete" : "partial"}` : "the vouchers summary does not match what the proven items add up to")) return done("invalid", { items });
    extraOut.vouchers = s.vouchers;
  }

  // 4. Online: the cited block exists on a node, is canonical and finalized.
  if (offline || !rpc) {
    check("finality", false, offline ? "skipped (offline)" : "skipped (no RPC)");
    if (specMissing) return done("chain_spec_unavailable", { items });
    return done("proof_valid_finality_unchecked", { items });
  }
  const online = await checkBlockOnNode(rpc, b, citation.chain.genesis_hash);
  for (const c of online.checks) checks.push(c);
  if (online.verdict !== "invalid" && specMissing) return done("chain_spec_unavailable", { items });
  if (online.verdict === "valid" && runtimeUnavailable) return done("runtime_unavailable", { items });
  return done(online.verdict, {
    items,
    ...(online.verdict === "valid" ? { verified_against: rpc.rpcUrl ?? null } : {}),
    ...(online.error ? { error: online.error } : {}),
  });
}

/**
 * Asks one RPC node whether a cited block (header fields: hash, number,
 * parent_hash, state_root) is on its canonical chain and finalized, and that the
 * node is on the cited genesis. Used by verifyCitation and by claim-basis
 * verification, so every check says the same thing.
 *   "valid"                          genesis matches, canonical hash at that height is the cited hash, header by hash agrees, finalized head >= height
 *   "invalid"                        wrong genesis, or a different hash is canonical at a height the node has finalized (terminal)
 *   "not_finalized_on_node"          the node's finalized head is below the block (retry later)
 *   "proof_valid_finality_unchecked" the node could not answer (RPC error, pruned) (retry, or ask another node)
 */
export async function checkBlockOnNode(rpc, b, genesisHash) {
  const checks = [];
  const check = (name, ok, detail = null) => { checks.push({ name, ok: !!ok, ...(detail ? { detail } : {}) }); return !!ok; };
  const res = (verdict, extra = {}) => ({ verdict, checks, ...extra });
  try {
    const [hdr, genesis, finalized] = await rpc.batch([
      ["chain_getHeader", [b.hash]],
      ["chain_getBlockHash", [0]],
      ["chain_getFinalizedHead", []],
    ]);
    if (!check("genesis", String(genesis).toLowerCase() === genesisHash, `node genesis ${genesis}`)) return res("invalid");
    const [canon, finHdr] = await rpc.batch([["chain_getBlockHash", [b.number]], ["chain_getHeader", [finalized]]]);
    const finNumber = blockFromRpcHeader(finHdr).number;
    // A node that has not finalized this height yet can still be on another
    // fork there, so nothing about canonicality is final until it has.
    if (finNumber < b.number) {
      check("finalized", false, `node finalized head is #${finNumber}, below #${b.number}`);
      return res("not_finalized_on_node");
    }
    if (canon == null) {
      check("canonical", false, `node has no block at #${b.number} (pruned or warp-synced?); ask another node`);
      return res("proof_valid_finality_unchecked");
    }
    // Finalized at or above this height and a different hash there: the cited
    // block was never finalized on this chain. Final.
    if (!check("canonical", String(canon).toLowerCase() === b.hash, `canonical hash at #${b.number} is ${canon}`)) return res("invalid");
    if (!hdr) {
      check("header_by_hash", false, "node returned no header for a hash it lists as canonical");
      return res("proof_valid_finality_unchecked");
    }
    const live = blockFromRpcHeader(hdr);
    const same = live.state_root === b.state_root && live.number === b.number && live.parent_hash === b.parent_hash;
    if (!check("header_by_hash", same, same ? `state_root ${live.state_root}` : "node header for this hash differs")) return res("invalid");
    check("finalized", true, `node finalized head #${finNumber} >= #${b.number}`);
    return res("valid");
  } catch (e) {
    check("finality", false, `RPC error: ${e.message}`);
    return res("proof_valid_finality_unchecked", { error: e.message });
  }
}

function shapeError(c) {
  if (!c || typeof c !== "object") return "citation is not an object";
  if (c.schema !== CITATION_SCHEMA && c.schema !== VOUCHER_CITATION_SCHEMA) return `schema must be ${CITATION_SCHEMA} or ${VOUCHER_CITATION_SCHEMA}`;
  const b = c.block;
  if (!b || typeof b !== "object") return "missing block";
  for (const k of ["hash", "parent_hash", "state_root", "extrinsics_root"]) if (!HASH_RE.test(String(b[k]))) return `block.${k} must be a lowercase 0x hash`;
  if (!Number.isSafeInteger(b.number) || b.number < 0) return "block.number must be a non-negative integer";
  if (!Array.isArray(b.digest_logs) || !b.digest_logs.every((l) => HEX_RE.test(String(l)))) return "block.digest_logs must be lowercase hex";
  if (!c.chain || !HASH_RE.test(String(c.chain.genesis_hash))) return "chain.genesis_hash must be a lowercase 0x hash";
  if (c.finality?.head !== "finalized") return "only finalized-head citations are accepted";
  const maxItems = c.schema === VOUCHER_CITATION_SCHEMA ? 2 + 4 * MAX_INSTRUMENTS + 1 + MAX_RECEIPTS : MAX_ADDRESSES + 1;
  if (!Array.isArray(c.items) || c.items.length === 0 || c.items.length > maxItems) return "items must be a non-empty array";
  if (c.schema === VOUCHER_CITATION_SCHEMA && (!c.vouchers || typeof c.vouchers !== "object")) return "voucher citation has no vouchers summary";
  if (c.schema === CITATION_SCHEMA && c.items.some((it) => it && VOUCHER_KINDS[it.kind])) return "voucher items need the voucher citation schema";
  for (const it of c.items) {
    if (!it || typeof it !== "object") return "item is not an object";
    if (it.value !== null && !HEX_RE.test(String(it.value))) return "item.value must be lowercase hex or null";
  }
  if (!Array.isArray(c.proof)) return "proof must be an array";
  if (c.code !== undefined) {
    const d = c.code;
    if (!d || typeof d !== "object" || !Array.isArray(d.proof)) return "code must be an object with a proof array";
    if (!HASH_RE.test(String(d.hash)) || !HASH_RE.test(String(d.executing_hash))) return "code.hash and code.executing_hash must be lowercase 0x hashes";
  }
  return null;
}

function sameJson(a, b) { return JSON.stringify(a ?? null) === JSON.stringify(b ?? null); }

export { ProofError, decodeCompact };
