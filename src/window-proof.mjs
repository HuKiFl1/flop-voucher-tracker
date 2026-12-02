// Window proofs (0.10.0): proven absence across a block window, not just
// presence at one block.
//
// A claim-basis sample (0.9.0) pins one block hash and state root, so it only
// shows what was there at that instant. Two samples do not show what happened
// between them: a gap between samples looks the same as a slot nobody read.
// A window proof answers "did anything touch this account's voucher position
// in blocks (A, B]?" with evidence for each part of the answer:
//
//   Range proofs     at each proven block, a Merkle RANGE proof (trie-range.mjs)
//                    over the whole Ledger::Credits map (every pending credit,
//                    proven complete; an empty map is proven empty) and over
//                    Ledger::Instruments (the leg set, proven complete rather
//                    than trusted from a counter). Plus point proofs of the
//                    account's Assets::Account and Holder::BalancesOnHold per
//                    leg, System::Account (nonce) and System::LastRuntimeUpgrade.
//   Two roots        at least two blocks A < B, each pinned to its hash and
//                    state root. Never the best head; B is at or below the
//                    node's finalized head (AlephBFT, reorg depth 0).
//   Linkage          the headers A..B, each hashing to the next one's
//                    parent_hash, so the window has no missing or swapped block
//                    and A is provably an ancestor of B (offline).
//   Transitions      (the part two endpoint roots cannot give on their own)
//                    - every_block mode proves the state above at EVERY block
//                      in [A, B], so a credit or balance change that appears and
//                      disappears between two samples is caught at block level.
//                    - the account nonce is monotone: nonce(B) - nonce(A) is the
//                      exact number of signed extrinsics the account got
//                      included in (A, B]. 0 means no FLOPCLAIM bind or pledge
//                      can exist in the window. N > 0 with N proven extrinsics
//                      signed by the account in the window means that set is
//                      complete, so its FLOPCLAIM remarks are all of them.
//                    - System::LastRuntimeUpgrade equal at A and B means no
//                      runtime upgrade inside the window (spec versions only go
//                      up), so storage layout is the same at every block.
//
// Rules (standing on-chain rules): finalized only; every read pinned to a block
// hash + state root; facts are block-dated (height, then extrinsic index);
// anchors and extrinsics are folded as SETS (order and duplicates never change
// the answer); valid / invalid are terminal; anything that does not recompute
// exactly fails closed.
//
// Limits (stated, not hidden): state exists per block, so a credit created and
// settled inside ONE block's execution is not visible in any state root (that
// needs a System::Events proof per block; not in 0.10.0). Endpoint mode does not
// rule out a balance that moved and came back between A and B; it says so.
// Finality is the RPC node's answer, not a checked AlephBFT justification.
//
// Read-only and keyless: public JSON-RPC reads only.
import { Buffer } from "node:buffer";
import { twox128, blake2_128Concat, fromHex, toHex } from "./hashing.mjs";
import { decodeSs58 } from "./ss58.mjs";
import { decodeCompact, proofDb, lookup, ProofError } from "./trie.mjs";
import { rangeEntries, rangeProofKeys, RANGE_LIMITS } from "./trie-range.mjs";
import {
  createRpc, finalizedBlock, blockFromRpcHeader, headerHash, checkBlockOnNode, decodeAccountInfo,
  FINALITY, DEFAULT_RPC_URL,
} from "./chain-proof.mjs";
import {
  PREFIXES, keys as vkeys, decodeDescriptor, decodeCredit, decodeAssetAccount, decodeOnHold, decodeU32,
  idFromSingleMapKey, formatVouchers, LEGS,
} from "./voucher-proof.mjs";
import { bodyBuffers, findExtrinsicsLayout, verifyExtrinsicInclusion } from "./ordered-trie.mjs";
import { readClaimExtrinsic } from "./claim-remark.mjs";

export const WINDOW_SCHEMA = "flop-voucher-tracker/window-proof@1";
export const DEFAULT_SPAN = 600;            // blocks; the claim-basis default spacing, so one window covers one sample gap
export const MAX_LINKED_BLOCKS = 4096;      // headers carried for offline linkage (link=true)
export const AUTO_LINK_BLOCKS = 128;        // windows up to this many blocks are linked by default
export const MAX_DENSE_BLOCKS = 120;        // blocks proven one by one in every_block mode (about 19 KB and 5 s each on the public node)
export const MAX_SPAN = 1_000_000;
export const MAX_EXTRINSIC_HINTS = 32;
export const MAX_CROSS_RPCS = 3;

const HASH_RE = /^0x[0-9a-f]{64}$/;
const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const hostOf = (url) => { try { return new URL(url).host.toLowerCase(); } catch { return String(url); } };
const cat = (...b) => Buffer.concat(b.map((x) => Buffer.from(x)));

export const SYSTEM_LAST_RUNTIME_UPGRADE_KEY = toHex(cat(twox128("System"), twox128("LastRuntimeUpgrade")));
const SYSTEM_ACCOUNT_PREFIX = cat(twox128("System"), twox128("Account"));
export const systemAccountKey = (accountIdHex) => toHex(cat(SYSTEM_ACCOUNT_PREFIX, blake2_128Concat(fromHex(accountIdHex))));

/** The storage ranges a window anchor proves complete. */
export const WINDOW_RANGES = Object.freeze({
  ledger_instruments: { prefix: PREFIXES.ledgerInstruments, storage: "Ledger::Instruments" },
  ledger_credits: { prefix: PREFIXES.ledgerCredits, storage: "Ledger::Credits" },
});

export class WindowError extends Error {
  constructor(message, check) { super(message); this.name = "WindowError"; this.check = check; }
}

/** frame_system LastRuntimeUpgradeInfo: Compact<u32> spec_version, String spec_name. Exact length. */
export function decodeLastRuntimeUpgrade(buf) {
  const v = decodeCompact(buf, 0);
  const n = decodeCompact(buf, v.len);
  const start = v.len + n.len;
  if (start + n.value !== buf.length) throw new ProofError("LastRuntimeUpgrade: bad length", "bad_value");
  return { spec_version: v.value, spec_name: buf.subarray(start).toString("utf8") };
}
export function encodeLastRuntimeUpgrade({ spec_version, spec_name }, encodeCompact) {
  const name = Buffer.from(spec_name, "utf8");
  return cat(encodeCompact(spec_version), encodeCompact(name.length), name);
}

/* ------------------------------ snapshot --------------------------------- */
/**
 * Everything one anchor proves, recomputed from its proof nodes against the
 * header's state_root. Keys are derived here, never taken from the citation.
 * Throws ProofError / WindowError when anything does not verify.
 */
export function snapshotAt(block, proof, accountId) {
  const root = block.state_root;
  const db = proofDb(proof);
  const ins = rangeEntries(root, { prefix: WINDOW_RANGES.ledger_instruments.prefix }, db, { maxEntries: 8 }).entries;
  const legs = {};
  for (const e of ins) {
    const id = idFromSingleMapKey(PREFIXES.ledgerInstruments, e.key);
    if (!id) throw new WindowError(`a Ledger::Instruments key has the wrong shape (${e.key.slice(0, 80)})`, "instruments");
    const d = decodeDescriptor(e.value);
    if (legs[d.leg]) throw new WindowError(`two instruments for leg ${d.leg}`, "instruments");
    legs[d.leg] = { instrument: id };
  }
  const val = (key, decode, dflt) => { const r = lookup(root, key, db); return r.found ? decode(r.value) : dflt; };
  const insCount = val(vkeys.instrumentCount(), decodeU32, { count: 0 }).count;
  if (insCount !== ins.length) throw new WindowError(`CounterForInstruments is ${insCount} but the proven range holds ${ins.length}`, "instruments");

  const credits = rangeEntries(root, { prefix: WINDOW_RANGES.ledger_credits.prefix }, db).entries.map((e) => {
    const id = idFromSingleMapKey(PREFIXES.ledgerCredits, e.key);
    if (!id) throw new WindowError("a Ledger::Credits key has the wrong shape", "credits");
    return { credit_id: id, ...decodeCredit(e.value) };
  });
  const creditCount = val(vkeys.creditCount(), decodeU32, { count: 0 }).count;
  if (creditCount !== credits.length) throw new WindowError(`CounterForCredits is ${creditCount} but the proven range holds ${credits.length}`, "credits");

  const acct = String(accountId).toLowerCase();
  const info = val(systemAccountKey(acct), decodeAccountInfo, null);
  const runtime = val(SYSTEM_LAST_RUNTIME_UPGRADE_KEY, decodeLastRuntimeUpgrade, null);
  for (const leg of Object.keys(legs).sort()) {
    const id = legs[leg].instrument;
    legs[leg].balance = val(vkeys.account(id, acct), decodeAssetAccount, { balance: "0" }).balance;
    legs[leg].on_hold = val(vkeys.onHold(id, acct), decodeOnHold, { on_hold: "0" }).on_hold;
  }
  const sorted = Object.fromEntries(Object.keys(legs).sort().map((l) => [l, legs[l]]));
  return {
    number: block.number, hash: headerHash(block), state_root: root,
    runtime,
    account: { exists: !!info, nonce: info ? info.nonce : 0, providers: info ? info.providers : 0 },
    legs: sorted,
    credits_total: credits.length,
    account_credits: credits.filter((c) => c.beneficiary === acct)
      .map((c) => ({ credit_id: c.credit_id, receipt: c.receipt, leg: c.leg, instrument: c.instrument, units: c.units }))
      .sort((a, b) => (a.credit_id < b.credit_id ? -1 : 1)),
  };
}

/** Keys the prover asks state_getReadProof for at one block, given the keys it listed (unproven) in each range. */
export function anchorKeys(accountId, listedInstrumentKeys, listedCreditKeys) {
  const acct = String(accountId).toLowerCase();
  const ids = listedInstrumentKeys.map((k) => idFromSingleMapKey(PREFIXES.ledgerInstruments, String(k).toLowerCase())).filter(Boolean);
  return [...new Set([
    ...rangeProofKeys({ prefix: PREFIXES.ledgerInstruments }, listedInstrumentKeys),
    ...rangeProofKeys({ prefix: PREFIXES.ledgerCredits }, listedCreditKeys),
    vkeys.instrumentCount(), vkeys.creditCount(), systemAccountKey(acct), SYSTEM_LAST_RUNTIME_UPGRADE_KEY,
    ...ids.flatMap((id) => [vkeys.account(id, acct), vkeys.onHold(id, acct)]),
  ])];
}

/* -------------------------------- signer --------------------------------- */
/** Who signed a v4 extrinsic (MultiAddress::Id), or null when it is unsigned. Does not interpret extensions. */
export function extrinsicSigner(buf) {
  const b = Buffer.from(buf);
  const len = decodeCompact(b, 0);
  if (len.len + len.value !== b.length) throw new Error("extrinsic length prefix does not match its size");
  const body = b.subarray(len.len);
  if ((body[0] & 0x80) === 0) return null;
  if (body[0] !== 0x84) throw new Error(`unknown signed extrinsic version byte 0x${body[0].toString(16)}`);
  if (body[1] !== 0x00 || body.length < 35) throw new Error("signer is not a MultiAddress::Id");
  return toHex(body.subarray(2, 34));
}

/* --------------------------------- fold ---------------------------------- */
/**
 * Folds verified snapshots, verified headers and verified signed extrinsics
 * into the window result. Pure and order independent (all inputs are sets).
 * Throws WindowError when the evidence is contradictory or cannot be folded.
 *
 * headers:    [{ number, hash, parent_hash }]  (hash already recomputed)
 * snapshots:  from snapshotAt
 * extrinsics: [{ number, hash, index, claim: remark|null }]  (inclusion + signer already checked)
 */
export function foldWindow({ snapshots, headers, extrinsics = [] }) {
  // Blocks: one hash per height across everything.
  const byHeight = new Map();
  const see = (n, h) => {
    const k = byHeight.get(n);
    if (k !== undefined && k !== h) throw new WindowError(`two different blocks at height ${n}; at most one can be finalized`, "conflicting_blocks");
    byHeight.set(n, h);
  };
  for (const x of headers) see(x.number, x.hash);
  for (const s of snapshots) see(s.number, s.hash);
  for (const e of extrinsics) see(e.number, e.hash);

  const snaps = [...new Map(snapshots.map((s) => [s.number, s])).values()].sort((a, b) => a.number - b.number);
  if (snaps.length < 2) throw new WindowError("a window needs proven state at two different heights", "two_roots");
  const A = snaps[0], B = snaps[snaps.length - 1];

  // Linkage: every height A..B has a header and each links to the one below.
  const hdr = new Map(headers.map((x) => [x.number, x]));
  let linked = true;
  for (let n = A.number; n <= B.number; n++) {
    const x = hdr.get(n);
    if (!x) { linked = false; continue; }
    const below = hdr.get(n - 1);
    if (n > A.number && below && x.parent_hash !== below.hash) throw new WindowError(`header #${n} does not link to header #${n - 1}`, "linkage");
  }

  // Uniform runtime and instrument set.
  for (const s of snaps) {
    if (!sameJson(s.runtime, A.runtime)) throw new WindowError(`runtime changed inside the window (${JSON.stringify(A.runtime)} at #${A.number}, ${JSON.stringify(s.runtime)} at #${s.number}); storage layout may differ`, "runtime_uniform");
    const ia = Object.entries(A.legs).map(([l, v]) => [l, v.instrument]);
    const ib = Object.entries(s.legs).map(([l, v]) => [l, v.instrument]);
    if (!sameJson(ia, ib)) throw new WindowError(`the voucher instrument set differs between #${A.number} and #${s.number}`, "instruments_uniform");
  }

  const every = linked && snaps.length === B.number - A.number + 1;
  const findings = [];
  // Pending credits naming the account, at every proven block.
  for (const s of snaps) for (const c of s.account_credits) findings.push({ block: s.number, kind: "pending_credit", credit_id: c.credit_id, leg: c.leg, units: c.units });
  // Balance and hold changes between consecutive proven blocks.
  for (let i = 1; i < snaps.length; i++) {
    const p = snaps[i - 1], q = snaps[i];
    for (const leg of Object.keys(A.legs)) {
      for (const f of ["balance", "on_hold"]) {
        if (p.legs[leg][f] !== q.legs[leg][f]) findings.push({ block: q.number, kind: f === "balance" ? "balance_change" : "hold_change", leg, from: p.legs[leg][f], to: q.legs[leg][f], between: [p.number, q.number] });
      }
    }
  }
  // Nonce: monotone unless the account was reaped and recreated.
  let reset = false;
  for (let i = 1; i < snaps.length; i++) if (snaps[i].account.nonce < snaps[i - 1].account.nonce) { reset = true; findings.push({ block: snaps[i].number, kind: "nonce_reset", from: snaps[i - 1].account.nonce, to: snaps[i].account.nonce }); }
  const delta = B.account.nonce - A.account.nonce;

  // Signed extrinsics from the account, in (A, B].
  const exs = [...new Map(extrinsics.map((e) => [`${e.hash}/${e.index}`, e])).values()]
    .sort((a, b) => a.number - b.number || a.index - b.index);
  for (const e of exs) {
    if (!(e.number > A.number && e.number <= B.number)) throw new WindowError(`extrinsic at #${e.number} is outside the window (#${A.number}, #${B.number}]`, "extrinsic_window");
    // Each signed extrinsic is in a block whose nonce step covers it.
    findings.push(e.claim
      ? { block: e.number, index: e.index, kind: "claim_remark", action: e.claim.action, note_id: e.claim.note_id ?? null, evm_address: e.claim.evm_address }
      : { block: e.number, index: e.index, kind: "signed_extrinsic" });
  }
  if (!reset && exs.length > delta) throw new WindowError(`${exs.length} proven signed extrinsics from the account in the window, but its nonce only moved by ${delta}`, "nonce_contradiction");
  if (every && !reset) {
    // Dense mode: per-block nonce steps bound the extrinsics in each block.
    const step = new Map();
    for (let i = 1; i < snaps.length; i++) step.set(snaps[i].number, snaps[i].account.nonce - snaps[i - 1].account.nonce);
    const perBlock = new Map();
    for (const e of exs) perBlock.set(e.number, (perBlock.get(e.number) ?? 0) + 1);
    for (const [n, k] of perBlock) if (k > (step.get(n) ?? 0)) throw new WindowError(`${k} proven signed extrinsics in block #${n} but the nonce moved by ${step.get(n) ?? 0} there`, "nonce_contradiction");
  }
  findings.sort((a, b) => a.block - b.block || (a.index ?? -1) - (b.index ?? -1) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0) || String(a.leg ?? a.credit_id ?? "").localeCompare(String(b.leg ?? b.credit_id ?? "")));

  const voucherTouched = findings.some((f) => ["pending_credit", "balance_change", "hold_change"].includes(f.kind));
  const claimRemarks = findings.filter((f) => f.kind === "claim_remark").length;
  const signed = reset ? { count: null, proven: exs.length, complete: false, state: "unknown_nonce_reset" }
    : delta === 0 ? { count: 0, proven: 0, complete: true, state: "none" }
    : exs.length === delta ? { count: delta, proven: exs.length, complete: true, state: "all_accounted" }
    : { count: delta, proven: exs.length, complete: false, state: "unaccounted" };

  const open = [];
  if (!every) open.push("transients: only the proven blocks are covered; a credit or balance change that came and went between them is not ruled out (use every_block)");
  if (!signed.complete) open.push(reset ? "remarks: the account nonce went down (reaped and recreated), so signed extrinsics in the window cannot be counted" : `remarks: ${delta - exs.length} signed extrinsic(s) from the account in the window are not in the proof; any of them could be a FLOPCLAIM remark`);
  open.push("intra-block: a credit created and settled inside one block's execution never appears in a state root (needs per-block System::Events proofs; not in 0.10.0)");
  open.push("finality: taken from the RPC node(s), not a checked AlephBFT justification");

  const gap = voucherTouched || claimRemarks > 0 ? "not_empty" : every && signed.complete ? "empty" : "empty_at_proven_blocks_only";
  return {
    from: { number: A.number, hash: A.hash, state_root: A.state_root },
    to: { number: B.number, hash: B.hash, state_root: B.state_root },
    span_blocks: B.number - A.number,
    coverage: every ? "every_block" : "proven_blocks",
    proven_blocks: snaps.length,
    linked,
    runtime: A.runtime,
    instruments: Object.fromEntries(Object.entries(A.legs).map(([l, v]) => [l, v.instrument])),
    gap,
    vouchers: {
      state: voucherTouched ? "changed" : every ? "unchanged_every_block" : "unchanged_at_proven_blocks",
      legs: Object.fromEntries(Object.keys(A.legs).map((l) => [l, {
        from_units: A.legs[l].balance, to_units: B.legs[l].balance, from_vouchers: formatVouchers(A.legs[l].balance), to_vouchers: formatVouchers(B.legs[l].balance),
        on_hold_from_units: A.legs[l].on_hold, on_hold_to_units: B.legs[l].on_hold,
      }])),
      pending_credits_seen: findings.filter((f) => f.kind === "pending_credit").length,
      network_pending_credits: { from: A.credits_total, to: B.credits_total, max: Math.max(...snaps.map((s) => s.credits_total)) },
    },
    signed_extrinsics: { nonce_from: A.account.nonce, nonce_to: B.account.nonce, ...signed, claim_remarks: claimRemarks },
    findings,
    open,
  };
}

/* -------------------------------- hints ---------------------------------- */
function parseHint(h) {
  const m = /^(0x[0-9a-fA-F]{64}|\d+):(\d+)$/.exec(String(h?.block !== undefined ? `${h.block}:${h.index}` : h).trim());
  if (!m) throw new Error(`extrinsic hint must be <block number or hash>:<extrinsic index>, got ${String(h).slice(0, 80)}`);
  return { block: m[1].startsWith("0x") ? m[1].toLowerCase() : Number(m[1]), index: Number(m[2]) };
}
function parseBlockRef(x, what) {
  if (x == null || x === "") return null;
  if (typeof x === "number") { if (!Number.isSafeInteger(x) || x < 0) throw new Error(`${what} must be a block number or hash`); return x; }
  const s = String(x).trim().toLowerCase();
  if (HASH_RE.test(s)) return s;
  if (/^\d+$/.test(s)) return Number(s);
  throw new Error(`${what} must be a block number or 0x block hash`);
}

/* -------------------------------- citing --------------------------------- */
async function inBatches(rpc, calls, size) {
  const out = [];
  for (let i = 0; i < calls.length; i += size) out.push(...await rpc.batch(calls.slice(i, i + size)));
  return out;
}

/**
 * Builds a window proof for one account over (from, to]. `to` defaults to the
 * finalized head; `from` defaults to `to - span`. every_block proves every
 * height (at most MAX_DENSE_BLOCKS); otherwise only the two ends. Headers are
 * carried for offline linkage by default up to AUTO_LINK_BLOCKS blocks, and up
 * to MAX_LINKED_BLOCKS with `link: true` (`link: false` skips them). `extrinsics`: "<block>:<index>" hints for
 * signed extrinsics from the account in the window (e.g. its FLOPCLAIM
 * remarks); each is proven by inclusion, and the account nonce says whether the
 * set is complete. Throws instead of citing anything that does not verify.
 */
export async function citeWindow(address, {
  rpc = createRpc(), crossRpcs = [], now = () => Date.now(), from = null, to = null, span = null, everyBlock = false,
  link = null, extrinsics = [], batchSize = 8, maxDense = MAX_DENSE_BLOCKS,
} = {}) {
  const addr = String(address ?? "").trim();
  const d = decodeSs58(addr);
  if (!d.ok) throw new Error(`not a valid SS58 address (${d.reason})`);
  const accountId = "0x" + d.publicKey;
  const hints = [...new Map((extrinsics ?? []).map(parseHint).map((h) => [`${h.block}:${h.index}`, h])).values()];
  if (hints.length > MAX_EXTRINSIC_HINTS) throw new Error(`at most ${MAX_EXTRINSIC_HINTS} extrinsic hints`);
  const others = [...new Map(crossRpcs.filter((r) => r && hostOf(r.rpcUrl) !== hostOf(rpc.rpcUrl)).map((r) => [hostOf(r.rpcUrl), r])).values()].slice(0, MAX_CROSS_RPCS);

  // Endpoints: canonical, at or below the node's finalized head.
  const finHash = String(await rpc.call("chain_getFinalizedHead")).toLowerCase();
  if (!HASH_RE.test(finHash)) throw new Error("chain_getFinalizedHead: not a block hash (no finalized head, refusing to cite the best head)");
  const fin = blockFromRpcHeader(await rpc.call("chain_getHeader", [finHash]));
  if (headerHash(fin) !== finHash) throw new Error("the finalized header does not hash to the finalized head; refusing");
  const resolve = async (ref) => {
    if (typeof ref === "number") {
      if (ref > fin.number) throw new Error(`block #${ref} is above the finalized head #${fin.number}`);
      const h = String(await rpc.call("chain_getBlockHash", [ref]) ?? "").toLowerCase();
      if (!HASH_RE.test(h)) throw new Error(`the node has no block hash at #${ref} (pruned?)`);
      return h;
    }
    return ref;
  };
  const toRef = parseBlockRef(to, "to") ?? finHash;
  const bHash = await finalizedBlock(rpc, await resolve(toRef));
  const bHdr = blockFromRpcHeader(await rpc.call("chain_getHeader", [bHash]));
  const S = span == null ? null : Number(span);
  if (S != null && (!Number.isInteger(S) || S < 1 || S > MAX_SPAN)) throw new Error(`span must be an integer from 1 to ${MAX_SPAN} blocks`);
  const fromRef = parseBlockRef(from, "from") ?? Math.max(0, bHdr.number - (S ?? DEFAULT_SPAN));
  const aHash = await finalizedBlock(rpc, await resolve(fromRef));
  const aHdr = blockFromRpcHeader(await rpc.call("chain_getHeader", [aHash]));
  if (!(aHdr.number < bHdr.number)) throw new Error(`the window must run from a lower block to a higher one (got #${aHdr.number} to #${bHdr.number})`);
  const width = bHdr.number - aHdr.number + 1;
  if (width - 1 > MAX_SPAN) throw new Error(`the window spans more than ${MAX_SPAN} blocks`);
  const dense = Math.min(MAX_DENSE_BLOCKS, Number(maxDense) || MAX_DENSE_BLOCKS);
  if (everyBlock && width > dense) throw new Error(`every_block proves each block one by one; at most ${dense} blocks (this window has ${width})`);
  const doLink = everyBlock || (link ?? width <= AUTO_LINK_BLOCKS);
  if (doLink && width > MAX_LINKED_BLOCKS) throw new Error(`linking carries every header; at most ${MAX_LINKED_BLOCKS} blocks (use link=false for a wider endpoint-only window)`);

  // Headers.
  let headers;
  if (doLink) {
    const nums = Array.from({ length: width }, (_, i) => aHdr.number + i);
    const hashes = (await inBatches(rpc, nums.map((n) => ["chain_getBlockHash", [n]]), 64)).map((h) => String(h ?? "").toLowerCase());
    if (hashes[0] !== aHash || hashes[hashes.length - 1] !== bHash) throw new Error("the node's canonical hashes at the window ends differ from the endpoints; refusing");
    const raw = await inBatches(rpc, hashes.map((h) => ["chain_getHeader", [h]]), 32);
    headers = raw.map((r, i) => {
      const b = blockFromRpcHeader(r);
      if (headerHash(b) !== hashes[i]) throw new Error(`header #${nums[i]} does not hash to its block hash; refusing`);
      if (i > 0 && b.parent_hash !== hashes[i - 1]) throw new Error(`header #${nums[i]} does not link to #${nums[i - 1]}; refusing`);
      return { hash: hashes[i], ...b };
    });
  } else {
    headers = [{ hash: aHash, ...aHdr }, { hash: bHash, ...bHdr }];
  }
  const anchorHeaders = everyBlock ? headers : [headers[0], headers[headers.length - 1]];

  // Anchors: list range keys (unproven), then one read proof per block.
  const anchors = [];
  const snapshots = [];
  for (let i = 0; i < anchorHeaders.length; i += batchSize) {
    const group = anchorHeaders.slice(i, i + batchSize);
    const listed = await rpc.batch(group.flatMap((h) => [
      ["state_getKeysPaged", [PREFIXES.ledgerInstruments, 9, PREFIXES.ledgerInstruments, h.hash]],
      ["state_getKeysPaged", [PREFIXES.ledgerCredits, RANGE_LIMITS.maxEntries + 1, PREFIXES.ledgerCredits, h.hash]],
    ]));
    const reqs = group.map((h, j) => {
      const ik = (listed[2 * j] ?? []).map((k) => String(k).toLowerCase()).filter((k) => k.startsWith(PREFIXES.ledgerInstruments));
      const ck = (listed[2 * j + 1] ?? []).map((k) => String(k).toLowerCase()).filter((k) => k.startsWith(PREFIXES.ledgerCredits));
      if (ck.length > RANGE_LIMITS.maxEntries) throw new Error(`more than ${RANGE_LIMITS.maxEntries} pending credits at #${h.number}; a full range proof would be too large, refusing`);
      return ["state_getReadProof", [anchorKeys(accountId, ik, ck), h.hash]];
    });
    const proofs = await rpc.batch(reqs);
    group.forEach((h, j) => {
      if (String(proofs[j]?.at ?? h.hash).toLowerCase() !== h.hash) throw new Error("state_getReadProof answered for a different block");
      const proof = [...new Set((proofs[j]?.proof ?? []).map((p) => String(p).toLowerCase()))].sort();
      snapshots.push(snapshotAt(h, proof, accountId)); // throws if the node's proof does not verify
      anchors.push({ block_hash: h.hash, proof });
    });
  }

  // Signed extrinsics from the account.
  const window = new Set(headers.map((h) => h.hash));
  const proven = [], rejected = [], extraHeaders = [];
  for (const h of hints) {
    try {
      let hash = h.block;
      if (typeof hash === "number") {
        if (!(hash > aHdr.number && hash <= bHdr.number)) throw new Error(`block #${hash} is outside the window (#${aHdr.number}, #${bHdr.number}]`);
        hash = String(await rpc.call("chain_getBlockHash", [hash])).toLowerCase();
      }
      await finalizedBlock(rpc, hash);
      const blk = await rpc.call("chain_getBlock", [hash]);
      const block = blockFromRpcHeader(blk?.block?.header);
      if (headerHash(block) !== hash) throw new Error("the block header does not hash to the cited hash");
      if (!(block.number > aHdr.number && block.number <= bHdr.number)) throw new Error(`block #${block.number} is outside the window (#${aHdr.number}, #${bHdr.number}]`);
      const exHex = (blk.block.extrinsics ?? []).map((x) => String(x).toLowerCase());
      if (h.index >= exHex.length) throw new Error(`block #${block.number} has ${exHex.length} extrinsics; no index ${h.index}`);
      const layout = findExtrinsicsLayout(bodyBuffers(exHex), block.extrinsics_root);
      if (!layout) throw new Error("the block body does not reproduce the header's extrinsics_root");
      const signer = extrinsicSigner(Buffer.from(exHex[h.index].slice(2), "hex"));
      if (signer !== accountId) throw new Error(signer ? "the extrinsic was signed by a different account" : "the extrinsic is unsigned");
      if (!window.has(hash) && !extraHeaders.some((x) => x.hash === hash)) extraHeaders.push({ hash, ...block });
      proven.push({ block_hash: hash, index: h.index, extrinsic: exHex[h.index], proof: layout.trie.path(h.index) });
    } catch (e) { rejected.push({ hint: `${h.block}:${h.index}`, reason: String(e.message ?? e).slice(0, 240) }); }
  }
  const allHeaders = [...headers, ...extraHeaders];
  const byHash = new Map(allHeaders.map((x) => [x.hash, x]));
  const exFold = proven.map((p) => {
    const read = readClaimExtrinsic(Buffer.from(p.extrinsic.slice(2), "hex"));
    return { number: byHash.get(p.block_hash).number, hash: p.block_hash, index: p.index, claim: read.ok ? read.remark : null };
  });
  const result = foldWindow({ snapshots, headers: allHeaders, extrinsics: exFold }); // throws on contradictions

  // Genesis and runtime label; cross-check the ends (and unlinked extrinsic blocks) on other nodes.
  const [genesis, rv] = await rpc.batch([["chain_getBlockHash", [0]], ["state_getRuntimeVersion", [bHash]]]);
  const g = String(genesis).toLowerCase();
  const toCheck = doLink ? [headers[headers.length - 1], ...extraHeaders] : [...anchorHeaders, ...extraHeaders];
  const sources = [{ rpc: rpc.rpcUrl ?? null, role: "primary", verdict: "valid" }];
  for (const other of others) {
    let verdict = "valid", detail = null;
    for (const b of toCheck) {
      const r = await checkBlockOnNode(other, b, g);
      if (r.verdict === "invalid") throw new Error(`${hostOf(other.rpcUrl)} disagrees about block #${b.number}: ${r.checks.find((c) => !c.ok)?.detail ?? "invalid"}; refusing to cite it`);
      if (r.verdict !== "valid") { verdict = r.verdict; detail = r.checks.find((c) => !c.ok)?.detail ?? r.error ?? null; break; }
    }
    sources.push({ rpc: other.rpcUrl ?? null, role: "cross-check", verdict, ...(detail ? { detail } : {}) });
  }

  return {
    schema: WINDOW_SCHEMA,
    claim: `Window proof for ${addr}: blocks #${result.from.number}..#${result.to.number} (${result.coverage}, ${result.proven_blocks} proven state roots${result.linked ? ", headers linked" : ""}); gap ${result.gap}.`,
    chain: { genesis_hash: g, spec_name: rv?.specName ?? null, spec_version: rv?.specVersion ?? null, state_version: rv?.stateVersion ?? null },
    finality: { ...FINALITY },
    account: { address: addr, account_id: accountId },
    window: { requested: { from: fromRef, to: toRef === finHash ? "finalized" : toRef, every_block: !!everyBlock, link: doLink } },
    ranges: Object.fromEntries(Object.entries(WINDOW_RANGES).map(([k, v]) => [k, { storage: v.storage, prefix: v.prefix }])),
    headers: allHeaders.map(({ hash, ...b }) => ({ hash, ...b })),
    anchors,
    extrinsics: proven,
    extrinsic_hints_rejected: rejected,
    result,
    sources,
    read_at: new Date(now()).toISOString(),
  };
}

/* ------------------------------- verifying ------------------------------- */
function shapeError(c) {
  if (!c || typeof c !== "object") return "citation is not an object";
  if (c.schema !== WINDOW_SCHEMA) return `schema must be ${WINDOW_SCHEMA}`;
  if (!c.chain || !HASH_RE.test(String(c.chain.genesis_hash))) return "chain.genesis_hash must be a lowercase 0x hash";
  if (c.finality?.head !== "finalized") return "only finalized-head citations are accepted";
  const d = decodeSs58(String(c.account?.address ?? ""));
  if (!d.ok || "0x" + d.publicKey !== String(c.account?.account_id ?? "").toLowerCase()) return "account.address must decode to account.account_id";
  if (!Array.isArray(c.headers) || c.headers.length < 2 || c.headers.length > MAX_LINKED_BLOCKS + MAX_EXTRINSIC_HINTS) return "headers must be an array of 2 or more block headers";
  if (!Array.isArray(c.anchors) || c.anchors.length < 2 || c.anchors.length > MAX_DENSE_BLOCKS) return `anchors must hold 2 to ${MAX_DENSE_BLOCKS} proven blocks`;
  if (c.extrinsics !== undefined && (!Array.isArray(c.extrinsics) || c.extrinsics.length > MAX_EXTRINSIC_HINTS)) return `extrinsics must be an array of at most ${MAX_EXTRINSIC_HINTS}`;
  if (!c.result || typeof c.result !== "object") return "missing result";
  return null;
}

/**
 * Checks a window proof. Offline (always): every header hashes to its hash ·
 * every anchor's range and point proofs verify against its header's state_root
 * (keys derived here) · every extrinsic is proven under its header's
 * extrinsics_root and signed by this account · the fold (linkage, uniform
 * runtime and instruments, nonce accounting) recomputes to exactly the cited
 * result. Online (unless offline): each node in `rpcs` confirms the newest block
 * (enough when the headers link A..B, since a finalized block's ancestors are
 * finalized) or every cited block otherwise.
 *
 * verdict: "valid" | "invalid" (terminal) | "proof_valid_finality_unchecked" | "not_finalized_on_node" (retry).
 */
export async function verifyWindow(c, { rpcs = [], offline = false, requireSources = 1 } = {}) {
  const checks = [];
  const extra = {};
  const check = (name, ok, detail = null) => { checks.push({ name, ok: !!ok, ...(detail ? { detail } : {}) }); return !!ok; };
  const done = (verdict, more = {}) => ({
    valid: verdict === "valid",
    verdict,
    terminal: verdict === "valid" || verdict === "invalid",
    as_of: c?.result?.from && c?.result?.to ? { from_block: c.result.from, to_block: c.result.to } : null,
    checks,
    ...extra,
    note: "About the cited window only; says nothing about blocks after it. `gap` is \"empty\" only when every block is proven and the account's signed extrinsics are fully accounted for; read `open` for what is not ruled out.",
    ...more,
  });

  const shape = shapeError(c);
  if (!check("shape", !shape, shape)) return done("invalid");
  const genesis = c.chain.genesis_hash;
  const accountId = String(c.account.account_id).toLowerCase();

  // 1. Headers.
  const headers = [];
  for (const [i, b] of c.headers.entries()) {
    const okFields = b && Number.isSafeInteger(b.number) && b.number >= 0 && [b.hash, b.parent_hash, b.state_root, b.extrinsics_root].every((x) => HASH_RE.test(String(x))) && Array.isArray(b.digest_logs);
    if (!check(`headers[${i}]: fields`, okFields, okFields ? null : "malformed header fields")) return done("invalid");
    let hh; try { hh = headerHash(b); } catch (e) { hh = `error: ${e.message}`; }
    if (hh !== b.hash) { check(`headers[${i}]: hash`, false, `header fields hash to ${hh}`); return done("invalid"); }
    headers.push(b);
  }
  check("headers: hashes", true, `${headers.length} header(s) hash to their block hashes`);
  const byHash = new Map(headers.map((h) => [h.hash, h]));

  // 2. Anchors.
  const snapshots = [];
  for (const [i, a] of c.anchors.entries()) {
    const h = byHash.get(String(a?.block_hash ?? "").toLowerCase());
    if (!check(`anchors[${i}]: header`, !!h, h ? null : "anchor names a block with no header in the proof")) return done("invalid");
    try { snapshots.push(snapshotAt(h, a.proof, accountId)); }
    catch (e) { check(`anchors[${i}]: proof`, false, `#${h.number}: ${e.code ? `${e.code}: ` : ""}${e.message}`); return done("invalid"); }
  }
  check("anchors: range and point proofs", true, `${snapshots.length} state root(s): Ledger::Credits and Ledger::Instruments proven complete, account entries proven`);

  // 3. Extrinsics.
  const exFold = [];
  for (const [i, e] of (c.extrinsics ?? []).entries()) {
    const label = `extrinsics[${i}]`;
    const h = byHash.get(String(e?.block_hash ?? "").toLowerCase());
    if (!check(`${label}: header`, !!h, h ? null : "no header for the extrinsic's block")) return done("invalid");
    if (!check(`${label}: index`, Number.isInteger(e.index) && e.index >= 0, "bad extrinsic index")) return done("invalid");
    const inc = verifyExtrinsicInclusion({ extrinsicsRoot: h.extrinsics_root, index: e.index, extrinsicHex: String(e.extrinsic ?? "").toLowerCase(), proof: e.proof });
    if (!check(`${label}: inclusion`, inc.ok, inc.ok ? `extrinsic #${e.index} of block #${h.number}` : inc.error)) return done("invalid");
    let signer = null; try { signer = extrinsicSigner(Buffer.from(String(e.extrinsic).slice(2), "hex")); } catch { signer = null; }
    if (!check(`${label}: signer`, signer === accountId, "not signed by this account")) return done("invalid");
    const read = readClaimExtrinsic(Buffer.from(String(e.extrinsic).slice(2), "hex"));
    if (read.ok && read.remark.genesis !== genesis) { check(`${label}: chain`, false, "the remark names a different chain"); return done("invalid"); }
    exFold.push({ number: h.number, hash: h.hash, index: e.index, claim: read.ok ? read.remark : null });
  }

  // 4. Fold and compare.
  let result;
  try { result = foldWindow({ snapshots, headers: headers.map((h) => ({ number: h.number, hash: h.hash, parent_hash: h.parent_hash })), extrinsics: exFold }); }
  catch (e) { check(`window: ${e.check ?? "fold"}`, false, e.message); return done("invalid"); }
  const same = sameJson(result, c.result);
  if (!check("window: recomputed", same, same ? `#${result.from.number}..#${result.to.number} ${result.coverage}; gap ${result.gap}` : "the result does not match what the proofs add up to")) return done("invalid");
  extra.result = result;

  // 5. Online.
  const nodes = [...new Map(rpcs.filter(Boolean).map((r) => [hostOf(r.rpcUrl), r])).values()];
  if (offline || nodes.length === 0) {
    check("finality", false, offline ? "skipped (offline)" : "skipped (no RPC)");
    return done("proof_valid_finality_unchecked", { finality_sources: { required: requireSources, confirmed: 0, nodes: [] } });
  }
  const top = byHash.get(result.to.hash);
  const inWindow = new Set();
  if (result.linked) for (const h of headers) if (h.number >= result.from.number && h.number <= result.to.number) inWindow.add(h.hash);
  const cited = result.linked ? [top, ...headers.filter((h) => !inWindow.has(h.hash))] : headers;
  const results = await Promise.all(nodes.map(async (node) => {
    let verdict = "valid", detail = null;
    for (const b of cited) {
      const r = await checkBlockOnNode(node, b, genesis);
      if (r.verdict !== "valid") { verdict = r.verdict; detail = `block #${b.number}: ${r.checks.find((x) => !x.ok)?.detail ?? r.error ?? r.verdict}`; if (r.verdict === "invalid") break; if (r.verdict === "not_finalized_on_node") continue; break; }
    }
    return { rpc: node.rpcUrl ?? null, host: hostOf(node.rpcUrl), verdict, ...(detail ? { detail } : {}) };
  }));
  const bad = results.find((r) => r.verdict === "invalid");
  const confirmed = results.filter((r) => r.verdict === "valid").length;
  const src = { required: requireSources, confirmed, nodes: results };
  if (bad) { check("finality", false, `${bad.host} contradicts a cited block: ${bad.detail}`); return done("invalid", { finality_sources: src }); }
  if (confirmed >= Math.max(1, requireSources)) { check("finality", true, `${confirmed} distinct node(s) confirm ${result.linked ? "the newest block (its linked ancestors follow)" : "every cited block"} as canonical and finalized`); return done("valid", { finality_sources: src }); }
  check("finality", false, `${confirmed} of ${Math.max(1, requireSources)} required node(s) confirm`);
  return done(results.some((r) => r.verdict === "not_finalized_on_node") ? "not_finalized_on_node" : "proof_valid_finality_unchecked", { finality_sources: src });
}

export { DEFAULT_RPC_URL, LEGS };
