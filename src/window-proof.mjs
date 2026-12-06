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
// settled inside ONE block's execution is not visible in any state root. The
// events mode (0.11.0, events-proof.mjs) closes that: a System::Events storage
// proof at EVERY block in (A, B] plus the linked headers, decoded with metadata
// pinned per spec version (schema window-proof@2). Endpoint mode without events
// does not rule out a balance that moved and came back between A and B; it says
// so. Finality is the RPC node's answer, not a checked AlephBFT justification.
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
import {
  EVENT_PROOF_KEYS, SYSTEM_EVENTS_KEY, SYSTEM_EVENT_COUNT_KEY, MAX_EVENT_BLOCKS, KNOWN_METADATA,
  eventsProofAt, blockEvents, foldEvents, executingRuntimes,
  CODE_KEY, CODE_MODES, KNOWN_CODE_HASHES, compactCodeProof, codeHashAt, codeReadPlan, codeByHeight, detectCodeSwaps, lruByHeight,
  citeCodePin, verifyCodePin, storageLayout, headerSignalsRuntimeEnvironmentUpdate, executingCodePin,
} from "./events-proof.mjs";
import { parseMetadata, metadataHash } from "./scale-metadata.mjs";
import { pinRuntime, checkRuntimeRecord, runtimeRecordShapeError } from "./executed-runtime.mjs";
import { RuntimeError, clearRuntimeCache, cachedRuntimeByMetadata } from "./runtime-exec.mjs";
import { assertChainSpec, chainSpecFor } from "./chain-spec.mjs";

/** RuntimeError codes that make a cite refuse outright (a node or the layout contradicts the proven code), not just leave blocks undecoded. */
const REFUSE_CODES = new Set(["node_disagrees", "layout_changed", "code_hash_mismatch"]);

export const WINDOW_SCHEMA = "flop-voucher-tracker/window-proof@1";
/** Window proofs that carry per-block System::Events proofs (0.11.0). @1 citations still verify unchanged. */
export const WINDOW_EVENTS_SCHEMA = "flop-voucher-tracker/window-proof@2";
export const WINDOW_SCHEMAS = Object.freeze([WINDOW_SCHEMA, WINDOW_EVENTS_SCHEMA]);
export { MAX_EVENT_BLOCKS };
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
export function foldWindow({ snapshots, headers, extrinsics = [], events = null }) {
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
  if (events) for (const b of events.blocks) see(b.number, b.hash);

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

  // Executing :code at snapshots (0.12.0). All or nothing: a mix of pinned and
  // unpinned states cannot be folded. Same-spec hash changes are silent swaps.
  const withCode = snaps.filter((x) => x.executing_hash);
  if (withCode.length && withCode.length !== snaps.length) {
    throw new WindowError("some snapshots have a proven :code hash and others do not; cannot fold a mixed set", "code");
  }
  const codeSwaps = [];
  if (withCode.length) {
    for (let i = 1; i < snaps.length; i++) {
      const p = snaps[i - 1], q = snaps[i];
      if (p.executing_hash !== q.executing_hash) {
        codeSwaps.push({
          between: [p.number, q.number],
          kind: "silent_code_swap",
          old_code_hash: p.executing_hash,
          new_code_hash: q.executing_hash,
          spec: p.runtime ? `${p.runtime.spec_name}/${p.runtime.spec_version}` : null,
        });
      }
    }
  }
  const codeResult = withCode.length ? {
    proven: true,
    executing_hashes: [...new Set(snaps.map((x) => x.executing_hash))].sort(),
    storage_layout: snaps.every((x) => x.storage_layout === "verified_by_execution") ? "verified_by_execution"
      : snaps.every((x) => x.storage_layout === "known_release") ? "known_release" : "unverified",
    swaps: codeSwaps,
    snapshots: snaps.map((x) => ({ number: x.number, hash: x.hash, executing_hash: x.executing_hash, set_code_block: !!x.set_code_block, storage_layout: x.storage_layout })),
  } : null;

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

  // Events (0.11.0): every block's System::Events, decoded with pinned metadata.
  let ev = null;
  if (events) {
    try { ev = foldEvents({ blocks: events.blocks, linked, A, B, pins: events.pins ?? [], code: events.code ?? null }); }
    catch (e) { throw new WindowError(e.message, e.check ?? "events"); }
  }
  if (ev) return finishEvents({ A, B, snaps, every, linked, findings, signed, delta, exs, reset, voucherTouched, claimRemarks, ev, code: codeResult });

  const open = [];
  if (!every) open.push("transients: only the proven blocks are covered; a credit or balance change that came and went between them is not ruled out (use every_block)");
  if (!signed.complete) open.push(reset ? "remarks: the account nonce went down (reaped and recreated), so signed extrinsics in the window cannot be counted" : `remarks: ${delta - exs.length} signed extrinsic(s) from the account in the window are not in the proof; any of them could be a FLOPCLAIM remark`);
  if (codeResult) {
    for (const w of codeResult.swaps) open.push(`code: silent code swap between #${w.between[0]} and #${w.between[1]} (${w.old_code_hash.slice(0, 12)}.. -> ${w.new_code_hash.slice(0, 12)}..)${w.spec ? `, spec ${w.spec} unchanged` : ""}`);
    if (codeResult.storage_layout === "unverified") open.push("code: the runtime code at a proven state is not a release the tracker's storage decoders were checked against; Assets / Ledger / System::Account layouts are not verified");
  }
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
    ...(codeResult ? { code: codeResult } : {}),
    open,
  };
}

/** The window result when per-block events are present (schema @2). */
function finishEvents({ A, B, snaps, every, linked, findings, signed, delta, exs, reset, voucherTouched, claimRemarks, ev, code = null }) {
  const open = [];
  if (ev.missing.length) {
    const names = ev.missing.slice(0, 8).map((m) => `#${m.block}`).join(", ");
    open.push(`events: ${ev.missing.length} block(s) have no verified, decodable System::Events proof (${names}${ev.missing.length > 8 ? ", ..." : ""}); nothing is claimed about them`);
    if (!every) open.push("transients: only the proven blocks are covered; a credit or balance change that came and went between them is not ruled out (use every_block)");
  }
  if (!linked) open.push("events: the headers are not linked, so a skipped block cannot be ruled out");
  if (ev.unreconciled_legs.length) open.push(`events: the voucher balance moved by a different amount than the events add up to (${ev.unreconciled_legs.join(", ")}); a state change without a matching event`);
  if (!signed.complete) open.push(reset ? "remarks: the account nonce went down (reaped and recreated), so signed extrinsics in the window cannot be counted" : `remarks: ${delta - exs.length} signed extrinsic(s) from the account in the window are not in the proof; any of them could be a FLOPCLAIM remark (plain system.remark emits no event)`);
  if (ev.ledger_hold_events_unattributed > 0) open.push(`events: ${ev.ledger_hold_events_unattributed} Ledger hold event(s) (Reserved/Increased/Exited) are keyed by hold id only; they count for this account only through Holder events naming it`);
  if (code) {
    for (const w of code.swaps) open.push(`code: silent code swap between #${w.between[0]} and #${w.between[1]} (${w.old_code_hash.slice(0, 12)}.. -> ${w.new_code_hash.slice(0, 12)}..)${w.spec ? `, spec ${w.spec} unchanged` : ""}`);
    if (code.storage_layout === "unverified") open.push("code: the runtime code at a proven state is not a release the tracker's storage decoders were checked against; Assets / Ledger / System::Account layouts are not verified");
  }
  open.push("events: what the runtime emits; a storage write with no event is caught only by the balance reconciliation at the window ends");
  if (ev.code) {
    for (const w of ev.code.swaps.filter((x) => x.kind === "silent_code_swap" || x.kind === "undeclared_code_change" || x.kind === "code_swap_spec_unobserved")) {
      open.push(`code: ${w.kind.replace(/_/g, " ")} at #${w.block} (${w.old_code_hash.slice(0, 12)}.. -> ${w.new_code_hash.slice(0, 12)}..)${w.kind === "silent_code_swap" ? `, spec ${w.spec_at_block} unchanged` : ""}; blocks from #${w.first_block_on_new_code ?? "after the window"} on are decoded with the metadata of the new code`);
    }
    if (ev.code.storage_layout === "unverified") open.push("code: the runtime code in this window is not a release the tracker's storage decoders were checked against; Assets / Ledger / System::Account layouts are not verified (the balance reconciliation still has to hold)");
    const digestNote = ev.code.mode === "digest" ? ": :code is read at the window start and at every RuntimeEnvironmentUpdated block, so a :code write with no digest item is not covered; use every_block" : "";
    if (ev.code.storage_layout === "verified_by_execution") open.push(`code: decoded with the metadata each runtime returns from its own Metadata_metadata, executed here from the :code blob whose blake2_256 is the proven hash (mode ${ev.code.mode}${digestNote}); node metadata is only a cross-check. Assumed: the local wasm executor computes what a Substrate node does, and the chain spec has no codeSubstitutes`);
    else open.push(`code: decoded with node-supplied runtime metadata pinned by blake2_256 to the proven :code hash (mode ${ev.code.mode}${digestNote}); the wasm is not executed (citation predates 0.13.0), so metadata-from-code is the node's word, cross-checked on other nodes`);
  } else {
    open.push("events: decoded with node-supplied runtime metadata pinned by blake2_256 to the proven spec version; the runtime code itself is not proven (citation predates 0.12.0)");
  }
  open.push("finality: taken from the RPC node(s), not a checked AlephBFT justification");

  const evTouched = ev.findings.length > 0;
  const gap = voucherTouched || claimRemarks > 0 || evTouched ? "not_empty"
    : ev.verdict === "complete_empty" && signed.complete ? "empty"
    : ev.verdict === "complete_empty" ? "empty_of_voucher_events"
    : "empty_at_proven_blocks_only"; // events were asked for: without full event coverage nothing is "empty"
  return {
    from: { number: A.number, hash: A.hash, state_root: A.state_root },
    to: { number: B.number, hash: B.hash, state_root: B.state_root },
    span_blocks: B.number - A.number,
    coverage: ev.complete ? "every_block_events" : every ? "every_block" : "proven_blocks",
    proven_blocks: snaps.length,
    linked,
    runtime: A.runtime,
    instruments: Object.fromEntries(Object.entries(A.legs).map(([l, v]) => [l, v.instrument])),
    gap,
    vouchers: {
      state: voucherTouched || evTouched ? "changed" : ev.complete ? "unchanged_every_block_events" : every ? "unchanged_every_block" : "unchanged_at_proven_blocks",
      legs: Object.fromEntries(Object.keys(A.legs).map((l) => [l, {
        from_units: A.legs[l].balance, to_units: B.legs[l].balance, from_vouchers: formatVouchers(A.legs[l].balance), to_vouchers: formatVouchers(B.legs[l].balance),
        on_hold_from_units: A.legs[l].on_hold, on_hold_to_units: B.legs[l].on_hold,
      }])),
      pending_credits_seen: findings.filter((f) => f.kind === "pending_credit").length,
      network_pending_credits: { from: A.credits_total, to: B.credits_total, max: Math.max(...snaps.map((s) => s.credits_total)) },
    },
    signed_extrinsics: { nonce_from: A.account.nonce, nonce_to: B.account.nonce, ...signed, claim_remarks: claimRemarks },
    events: ev,
    findings,
    ...(code ? { code } : {}),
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
  events = false, maxEvents = MAX_EVENT_BLOCKS, eventsBatch = 4, retries = 2, codeMode = "digest",
} = {}) {
  // "off" is the 0.11 behaviour (decoders keyed by spec only, :code not proven); kept for tests and for reproducing old citations.
  if (codeMode !== "off" && !CODE_MODES.includes(codeMode)) throw new Error(`code_mode must be one of ${CODE_MODES.join(", ")}`);
  const addr = String(address ?? "").trim();
  const d = decodeSs58(addr);
  if (!d.ok) throw new Error(`not a valid SS58 address (${d.reason})`);
  const accountId = "0x" + d.publicKey;
  if (events) rpc = retryingRpc(rpc, retries); // events windows make many slow reads; retry transient failures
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
  const evCap = Math.min(MAX_EVENT_BLOCKS, Number(maxEvents) || MAX_EVENT_BLOCKS);
  if (events && width - 1 > evCap) throw new Error(`events mode proves System::Events at each block in (from, to]; at most ${evCap} blocks (this window has ${width - 1})`);
  if (events && link === false) throw new Error("events mode needs linked headers (link=false is not allowed with events)");
  const doLink = everyBlock || !!events || (link ?? width <= AUTO_LINK_BLOCKS);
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

  const codeCite = await pinCodesForSnapshots({ rpc, others, snapshots, headers, retries });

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
  // Events (0.11.0): a System::Events read proof at every block in (A, B].
  let evCite = null, evFold = null;
  if (events) {
    const r = await citeEvents({ rpc, others, headers, A: snapshots[0], retries, batch: eventsBatch, accountId, codeMode });
    evCite = r.cite; evFold = r.fold;
  }
  const result = foldWindow({ snapshots, headers: allHeaders, extrinsics: exFold, events: evFold }); // throws on contradictions

  // Genesis and runtime label; cross-check the ends (and unlinked extrinsic blocks) on other nodes.
  const genesis = await rpc.call("chain_getBlockHash", [0]);
  const g = String(genesis).toLowerCase();
  const chainSpec = await assertChainSpec(g, { rpc }); // 0.13.0: refuses a chain spec with codeSubstitutes
  // 0.13.0: the label is the executed Core_version of the code that wrote the newest snapshot's state.
  const lastSnap = [...snapshots].sort((a, b) => a.number - b.number).pop();
  const rv = codeCite.runtimes.find((r) => r.code_hash === lastSnap.executing_hash);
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
    schema: events ? WINDOW_EVENTS_SCHEMA : WINDOW_SCHEMA,
    claim: `Window proof for ${addr}: blocks #${result.from.number}..#${result.to.number} (${result.coverage}, ${result.proven_blocks} proven state roots${result.linked ? ", headers linked" : ""}${result.events ? `, System::Events at ${result.events.blocks_proven} of ${result.events.blocks_in_window} blocks: ${result.events.verdict}` : ""}); gap ${result.gap}.`,
    chain: { genesis_hash: g, spec_name: rv?.spec_name ?? null, spec_version: rv?.spec_version ?? null, transaction_version: rv?.transaction_version ?? null },
    chain_spec: chainSpec,
    finality: { ...FINALITY },
    account: { address: addr, account_id: accountId },
    window: { requested: { from: fromRef, to: toRef === finHash ? "finalized" : toRef, every_block: !!everyBlock, link: doLink, ...(events ? { events: true, code_mode: codeMode } : {}) } },
    ranges: Object.fromEntries(Object.entries(WINDOW_RANGES).map(([k, v]) => [k, { storage: v.storage, prefix: v.prefix }])),
    headers: allHeaders.map(({ hash, ...b }) => ({ hash, ...b })),
    anchors,
    extrinsics: proven,
    extrinsic_hints_rejected: rejected,
    ...(evCite ? { events: evCite } : {}),
    code: codeCite,
    result,
    sources,
    read_at: new Date(now()).toISOString(),
  };
}

/* -------------------------------- events --------------------------------- */
const MD_CACHE = new Map(); // metadata hash -> parsed metadata (a few entries; metadata is about 0.5 MB)
/** Forgets parsed metadata and executed runtimes (content-addressed by blake2_256, so the caches never change an answer; tests use this). */
export function clearMetadataCache() { MD_CACHE.clear(); AT_CACHE.clear(); CODE_CACHE.clear(); clearRuntimeCache(); }
/** Parsed metadata already loaded in this process, by its blake2_256 (or null). */
/** Parsed metadata by blake2_256: node-fetched (legacy) or executed from :code (0.13.0). */
export const cachedMetadata = (hash) => MD_CACHE.get(hash) ?? cachedRuntimeByMetadata(hash)?.md ?? null;
function cacheMetadata(md) {
  MD_CACHE.set(md.hash, md);
  while (MD_CACHE.size > 4) MD_CACHE.delete(MD_CACHE.keys().next().value);
  return md;
}
/** Parses metadata from a Buffer, 0x hex, or a JSON-RPC reply ({ result: "0x..." }). */
export function loadMetadata(x) {
  if (x && typeof x === "object" && !Buffer.isBuffer(x) && !(x instanceof Uint8Array) && typeof x.result === "string") x = x.result;
  if (typeof x === "string") { const t = x.trim(); if (t.startsWith("{")) return loadMetadata(JSON.parse(t)); x = t; }
  const h = metadataHash(x);
  return MD_CACHE.get(h) ?? cacheMetadata(parseMetadata(x));
}

const AT_CACHE = new Map(); // "<rpc url>|<block hash>" -> { hash, spec_name, spec_version } (a finalized block's runtime never changes)
async function fetchMetadataAt(rpc, atHash) {
  const key = `${rpc.rpcUrl ?? ""}|${atHash}`;
  const hit = AT_CACHE.get(key);
  if (hit && MD_CACHE.has(hit.hash)) return { md: MD_CACHE.get(hit.hash), spec_name: hit.spec_name, spec_version: hit.spec_version };
  const [hex, rv] = await rpc.batch([["state_getMetadata", [atHash]], ["state_getRuntimeVersion", [atHash]]]);
  const md = loadMetadata(String(hex));
  const out = { md, spec_name: rv?.specName ?? null, spec_version: rv?.specVersion ?? null };
  AT_CACHE.set(key, { hash: md.hash, spec_name: out.spec_name, spec_version: out.spec_version });
  while (AT_CACHE.size > 64) AT_CACHE.delete(AT_CACHE.keys().next().value);
  return out;
}

const isTransient = (e) => !!e?.transient || e?.name === "TypeError" || /fetch failed|ETIMEDOUT|ECONNRESET|socket hang up|RPC timeout|HTTP 5\d\d|HTTP 429/i.test(String(e?.message ?? ""));
/** Same rpc, with transient failures (timeouts, resets, 429/5xx) retried. JSON-RPC errors are not retried. */
export function retryingRpc(rpc, retries = 2) {
  if (rpc?.retrying) return rpc;
  const again = async (fn) => {
    let last;
    for (let i = 0; i <= retries; i++) { try { return await fn(); } catch (e) { last = e; if (!isTransient(e)) break; } }
    throw last;
  };
  return { ...rpc, retrying: true, call: (m, p) => again(() => rpc.call(m, p)), batch: (calls) => again(() => rpc.batch(calls)) };
}

async function withRetries(fn, retries) {
  let last;
  for (let i = 0; i <= retries; i++) { try { return await fn(); } catch (e) { last = e; if (e?.rpcError && !/timeout|busy|too many/i.test(e.message)) break; } }
  throw last;
}

/**
 * Fetches and checks a System::Events read proof for every block in (A, B]
 * (headers already linked), pins the metadata for each spec version seen (read
 * at the parent of the first block with that version, whose runtime executed
 * it), and decodes. A block whose proof the node will not give or that does not
 * verify is reported in `failed` and left out, so the fold names it missing.
 */
/** state_getRuntimeVersion at each given header, as Map(number -> {spec_name, spec_version}); a failed read is left out. */
async function nodeRuntimesAt(rpc, hs, retries) {
  const out = new Map();
  for (let i = 0; i < hs.length; i += 16) {
    const group = hs.slice(i, i + 16);
    let reps = null;
    try { reps = await withRetries(() => rpc.batch(group.map((h) => ["state_getRuntimeVersion", [h.hash]])), retries); } catch { reps = null; }
    group.forEach((h, j) => {
      const rv = reps?.[j];
      if (rv && typeof rv === "object" && Number.isSafeInteger(rv.specVersion) && typeof rv.specName === "string") out.set(h.number, { spec_name: rv.specName, spec_version: rv.specVersion });
    });
  }
  return out;
}

async function citeEvents({ rpc, others, headers, A, retries, batch, accountId, codeMode = "digest" }) {
  const inWin = headers.filter((h) => h.number > A.number);
  const raws = [], proofs = [], failed = [], codeFailed = [];
  const size = Math.max(1, Math.min(16, Number(batch) || 4));
  for (let i = 0; i < inWin.length; i += size) {
    const group = inWin.slice(i, i + size);
    let replies = null;
    try { replies = await withRetries(() => rpc.batch(group.map((h) => ["state_getReadProof", [EVENT_PROOF_KEYS, h.hash]])), retries); }
    catch { replies = null; }
    for (const [j, h] of group.entries()) {
      let rep = replies?.[j];
      try {
        if (!rep) rep = await withRetries(() => rpc.call("state_getReadProof", [EVENT_PROOF_KEYS, h.hash]), retries);
        if (String(rep?.at ?? h.hash).toLowerCase() !== h.hash) throw new Error("state_getReadProof answered for a different block");
        const proof = [...new Set((rep?.proof ?? []).map((p) => String(p).toLowerCase()))].sort();
        raws.push(eventsProofAt(h, proof));
        proofs.push({ block_hash: h.hash, proof });
      } catch (e) { failed.push({ block: h.number, reason: String(e?.message ?? e).slice(0, 200) }); }
    }
  }
  const byNum = new Map(headers.map((h) => [h.number, h]));
  const B = headers.reduce((m, h) => Math.max(m, h.number), A.number);
  // Executing :code (0.12.0): blake2_256(:code) in the state of header N-1 for each block N,
  // read with a storage proof against that header's state_root (see events-proof.mjs).
  const codeOn = codeMode !== "off";
  const codeReads = new Map(), codeProofs = [];
  for (const m of codeOn ? codeReadPlan({ from: A.number, to: B, headers, mode: codeMode }) : []) {
    const h = byNum.get(m);
    try {
      const r = await readCodeAt(rpc, h, retries);
      for (const other of others) {
        let o = null;
        try { o = await readCodeAt(other, h, 0); } catch { o = null; }
        if (o && o.code_hash !== r.code_hash) throw new Error(`${hostOf(other.rpcUrl)} serves a different :code hash at #${m}; refusing to cite it`);
      }
      codeReads.set(m, r.code_hash);
      codeProofs.push({ block_hash: h.hash, proof: r.proof });
    } catch (e) {
      if (/refusing/.test(String(e?.message))) throw e;
      codeFailed.push({ block: m, reason: `:code at state #${m}: ${String(e?.message ?? e).slice(0, 160)}` });
    }
  }
  // Executing runtime per block: LastRuntimeUpgrade at N cross-checked against the parent's proven
  // value, the digest items in the headers, the node's state_getRuntimeVersion and the :code hash.
  const nodeRt = await nodeRuntimesAt(rpc, headers.filter((h) => h.number >= A.number), retries);
  const checked = executingRuntimes({ raws, A, headers, nodeRuntimeByNumber: nodeRt, codeReads: codeOn ? codeReads : null, codeMode, B });
  // One metadata pin per executing :code hash, read at the state that holds that code
  // (the parent of the first block it executes). Same code -> same metadata; the spec number
  // is only a label and is checked against the node's runtime version there.
  const pins = [], mdByKey = new Map();
  const firstOn = new Map();
  for (const r of checked) {
    const key = codeOn ? r.code?.hash : `${r.runtime?.spec_name}/${r.runtime?.spec_version}`;
    if (r.executing.ok && (!codeOn || r.code?.ok) && r.runtime && !firstOn.has(key)) firstOn.set(key, r);
  }
  if (firstOn.size > MAX_CODE_PINS) throw new Error(`this window ran ${firstOn.size} different runtime codes; at most ${MAX_CODE_PINS} are pinned (narrow the window)`);
  for (const [ch, r] of firstOn) {
    const k = `${r.runtime.spec_name}/${r.runtime.spec_version}`;
    const parent = byNum.get(r.number - 1);
    if (!parent) continue;
    if (codeOn) {
      // 0.13.0: execute the proven :code (fetched at the parent state, hash-checked) and decode with
      // ITS Metadata_metadata; every node's state_getMetadata is a cross-check (a mismatch refuses).
      try {
        const { rt, record } = await withRetries(() => pinRuntime({ rpc, others, at: parent.hash, codeHash: ch, uses: "events" }), retries);
        const ek = `${rt.version.spec_name}/${rt.version.spec_version}`;
        if (ek !== k) { failed.push({ block: r.number, reason: `the runtime at :code ${ch.slice(0, 12)}.. reports ${ek} from its own Core_version, but System::LastRuntimeUpgrade says ${k}` }); continue; }
        pins.push({ code_hash: ch, spec_name: r.runtime.spec_name, spec_version: r.runtime.spec_version, hash: rt.metadata_hash, at: parent.hash, known_release_pin: KNOWN_METADATA[k] === rt.metadata_hash, known_release_code: KNOWN_CODE_HASHES[k] === ch, runtime: record });
        mdByKey.set(ch, rt.md);
      } catch (e) {
        if (e instanceof RuntimeError && REFUSE_CODES.has(e.code)) throw e;
        failed.push({ block: r.number, reason: `metadata for :code ${ch.slice(0, 12)}.. (${k}): ${e.code ? `${e.code}: ` : ""}${String(e?.message ?? e).slice(0, 160)}` });
      }
      continue;
    }
    try {
      const m = await withRetries(() => fetchMetadataAt(rpc, parent.hash), retries);
      if (`${m.spec_name}/${m.spec_version}` !== k) { failed.push({ block: r.number, reason: `the node's runtime at #${parent.number} is ${m.spec_name}/${m.spec_version}, not ${k}` }); continue; }
      for (const other of others) {
        let om = null;
        try { om = await fetchMetadataAt(other, parent.hash); } catch { om = null; }
        if (om && om.md.hash !== m.md.hash) throw new Error(`${hostOf(other.rpcUrl)} serves different metadata for ${k} at #${parent.number}; refusing to cite it`);
      }
      pins.push({ ...(codeOn ? { code_hash: ch } : {}), spec_name: r.runtime.spec_name, spec_version: r.runtime.spec_version, hash: m.md.hash, at: parent.hash, known_release_pin: KNOWN_METADATA[k] === m.md.hash, ...(codeOn ? { known_release_code: KNOWN_CODE_HASHES[k] === ch } : {}) });
      mdByKey.set(ch, m.md);
    } catch (e) {
      if (/refusing/.test(String(e?.message))) throw e;
      failed.push({ block: r.number, reason: `metadata for ${codeOn ? `:code ${ch.slice(0, 12)}.. ` : ""}(${k}): ${String(e?.message ?? e).slice(0, 160)}` });
    }
  }
  const instruments = Object.fromEntries(Object.entries(A.legs).map(([l, v]) => [v.instrument, l]));
  const blocks = checked.map((r) => blockEvents(r, mdByKey, accountId, instruments));
  const codeBy = codeOn ? codeByHeight({ from: A.number, to: B, headers, reads: codeReads, mode: codeMode }) : null;
  const swaps = codeOn ? detectCodeSwaps({ from: A.number, to: B, headers, codeBy, lruBy: lruByHeight({ raws, A }) }) : [];
  return {
    cite: {
      keys: { events: SYSTEM_EVENTS_KEY, event_count: SYSTEM_EVENT_COUNT_KEY, last_runtime_upgrade: SYSTEM_LAST_RUNTIME_UPGRADE_KEY, ...(codeOn ? { code: CODE_KEY } : {}) },
      metadata: pins,
      proofs: proofs.sort((a, b) => (a.block_hash < b.block_hash ? -1 : 1)),
      ...(codeOn ? { code: {
        mode: codeMode,
        proofs: codeProofs.sort((a, b) => (a.block_hash < b.block_hash ? -1 : 1)),
        failed: codeFailed.sort((a, b) => a.block - b.block),
      } } : {}),
      failed: failed.sort((a, b) => a.block - b.block),
      // The node's state_getRuntimeVersion at A..B, as recorded when citing
      // (the node's word, not proven). Offline verify replays the cross-check
      // with these; online verify requires the node to repeat them.
      node_runtime_versions: headers.filter((h) => h.number >= A.number && nodeRt.has(h.number))
        .map((h) => ({ block_hash: h.hash, ...nodeRt.get(h.number) }))
        .sort((a, b) => (a.block_hash < b.block_hash ? -1 : 1)),
    },
    fold: { blocks, pins, ...(codeOn ? { code: { mode: codeMode, reads: [...codeReads.keys()], swaps } } : {}) },
  };
}

const MAX_CODE_PINS = 4;
const CODE_CACHE = new Map(); // "<rpc url>|<block hash>" -> { code_hash, proof } (a finalized block's state never changes)
/** One :code storage proof at a header, compacted (the multi-megabyte value dropped). Cached per node and block. */

function attachSnapshotCode(s, pin) {
  s.code_hash = pin.hash;
  s.executing_hash = pin.executing_hash;
  s.set_code_block = !!pin.set_code_block;
  s.storage_layout = pin.storage_layout;
}

/** Proves :code at each snapshot; on a set_code snapshot also at the parent. Throws if a read fails. */
async function pinCodesForSnapshots({ rpc, others = [], snapshots, headers, retries }) {
  const byHash = new Map(headers.map((h) => [h.hash, h]));
  const proofs = [];
  for (const s of snapshots) {
    const h = byHash.get(s.hash);
    if (!h) throw new Error(`no header for snapshot #${s.number}`);
    let r;
    try { r = await readCodeAt(rpc, h, retries); }
    catch (e) { throw new Error(`:code at #${h.number} could not be proven (${e.message}); refusing to cite storage whose layout is not pinned`); }
    let pin, rec;
    if (headerSignalsRuntimeEnvironmentUpdate(h)) {
      let pblock = byHash.get(h.parent_hash);
      if (!pblock) {
        const raw = await rpc.call("chain_getHeader", [h.parent_hash]);
        if (!raw) throw new Error(`this block's header signals a runtime environment update, but the node has no header for its parent ${h.parent_hash}; cannot pin the executing :code`);
        pblock = { hash: h.parent_hash, ...blockFromRpcHeader(raw) };
        if (headerHash(pblock) !== h.parent_hash) throw new Error("the parent header does not hash to this block's parent_hash; refusing to cite it");
      }
      let pr;
      try { pr = await readCodeAt(rpc, pblock, retries); }
      catch (e) { throw new Error(`executing :code is in the parent state #${pblock.number}, which could not be proven (${e.message}); refusing to cite a layout we cannot pin`); }
      pin = executingCodePin({ block: h, proof: r.proof, parent: { block: pblock, proof: pr.proof } });
      rec = {
        block_hash: h.hash, proof: r.proof, hash: pin.hash, executing_hash: pin.executing_hash,
        parent: {
          block_hash: pblock.hash, number: pblock.number, parent_hash: pblock.parent_hash,
          state_root: pblock.state_root, extrinsics_root: pblock.extrinsics_root, digest_logs: pblock.digest_logs,
          proof: pr.proof, code_hash: pin.executing_hash,
        },
      };
    } else {
      pin = executingCodePin({ block: h, proof: r.proof });
      rec = { block_hash: h.hash, proof: r.proof, hash: pin.hash, executing_hash: pin.executing_hash };
    }
    attachSnapshotCode(s, pin);
    s._code_state = pin.set_code_block ? pin.parent.block_hash : h.hash;
    proofs.push(rec);
  }
  proofs.sort((a, b) => (a.block_hash < b.block_hash ? -1 : 1));
  // 0.13.0: execute each executing :code once; its own metadata must match the decoders
  // (Assets / Ledger / Holder / System::Account / LastRuntimeUpgrade, extrinsic format).
  const runtimes = [];
  for (const s of snapshots) {
    if (runtimes.some((r) => r.code_hash === s.executing_hash)) continue;
    const { record } = await pinRuntime({ rpc, others, at: s._code_state, codeHash: s.executing_hash, uses: "window" });
    runtimes.push(record);
  }
  for (const s of snapshots) { s.storage_layout = "verified_by_execution"; delete s._code_state; }
  runtimes.sort((a, b) => (a.code_hash < b.code_hash ? -1 : 1));
  return { proofs, runtimes };
}

async function readCodeAt(rpc, h, retries) {
  const key = `${rpc.rpcUrl ?? ""}|${h.hash}`;
  const hit = CODE_CACHE.get(key);
  if (hit) return hit;
  const rep = await withRetries(() => rpc.call("state_getReadProof", [[CODE_KEY], h.hash]), retries);
  if (String(rep?.at ?? h.hash).toLowerCase() !== h.hash) throw new Error("state_getReadProof answered for a different block");
  const out = compactCodeProof(h, rep?.proof ?? []);
  CODE_CACHE.set(key, out);
  while (CODE_CACHE.size > 256) CODE_CACHE.delete(CODE_CACHE.keys().next().value);
  return out;
}

/* ------------------------------- verifying ------------------------------- */
function shapeError(c) {
  if (!c || typeof c !== "object") return "citation is not an object";
  if (!WINDOW_SCHEMAS.includes(c.schema)) return `schema must be ${WINDOW_SCHEMAS.join(" or ")}`;
  if (c.schema === WINDOW_EVENTS_SCHEMA) {
    const e = c.events;
    if (!e || typeof e !== "object" || !Array.isArray(e.proofs) || !Array.isArray(e.metadata)) return "an events window proof needs events.proofs and events.metadata arrays";
    if (e.proofs.length > MAX_EVENT_BLOCKS) return `events.proofs holds at most ${MAX_EVENT_BLOCKS} blocks`;
    if (e.metadata.length > 4) return "events.metadata pins at most 4 runtime versions";
    if (e.code !== undefined && (!e.code || typeof e.code !== "object" || !Array.isArray(e.code.proofs))) return "events.code needs a proofs array";
  } else if (c.events !== undefined) return "events are only allowed in an events window proof (window-proof@2)";
  if (!c.chain || !HASH_RE.test(String(c.chain.genesis_hash))) return "chain.genesis_hash must be a lowercase 0x hash";
  if (c.finality?.head !== "finalized") return "only finalized-head citations are accepted";
  const d = decodeSs58(String(c.account?.address ?? ""));
  if (!d.ok || "0x" + d.publicKey !== String(c.account?.account_id ?? "").toLowerCase()) return "account.address must decode to account.account_id";
  if (!Array.isArray(c.headers) || c.headers.length < 2 || c.headers.length > MAX_LINKED_BLOCKS + MAX_EXTRINSIC_HINTS) return "headers must be an array of 2 or more block headers";
  if (!Array.isArray(c.anchors) || c.anchors.length < 2 || c.anchors.length > MAX_DENSE_BLOCKS) return `anchors must hold 2 to ${MAX_DENSE_BLOCKS} proven blocks`;
  if (c.extrinsics !== undefined && (!Array.isArray(c.extrinsics) || c.extrinsics.length > MAX_EXTRINSIC_HINTS)) return `extrinsics must be an array of at most ${MAX_EXTRINSIC_HINTS}`;
  if (c.code !== undefined) {
    if (!c.code || typeof c.code !== "object" || !Array.isArray(c.code.proofs)) return "code must be an object with a proofs array";
  }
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
 * Events citations (window-proof@2) also re-check every System::Events proof,
 * resolve each pinned metadata (from the node at the pinned block, or from
 * `metadata` when offline; the blake2_256 must match the pin) and re-decode.
 *
 * 0.13.0: every citation needs a checked chain spec with no codeSubstitutes;
 * 0.13 citations carry executed-runtime records (code.runtimes, events pins'
 * `runtime`), re-executed here from the :code blob (online from the node, offline
 * from `code` blobs; offline without them a snapshot record is "not re-executed"
 * and an events pin falls back to supplied metadata hashing to the pin).
 *
 * verdict: "valid" | "invalid" (terminal) | "proof_valid_finality_unchecked" | "not_finalized_on_node" | "metadata_unavailable" |
 *          "runtime_unavailable" | "chain_spec_unavailable" (retry).
 */
export async function verifyWindow(c, { rpcs = [], offline = false, requireSources = 1, metadata = [], code: codeBlobs = [] } = {}) {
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
  const execNode = offline ? null : rpcs.find(Boolean) ?? null;
  let runtimeUnavailable = null;

  // 0. Chain spec (0.13.0): a checked spec for this genesis with no codeSubstitutes.
  const spec = chainSpecFor(genesis);
  // A missing spec is a retry, but only after every other check: an invalid citation stays invalid.
  const specMissing = !spec;
  if (!spec) check("chain_spec", false, `no checked chain spec for genesis ${genesis}; pass the raw chain spec (--chain-spec)`);
  else if (!check("chain_spec", !spec.code_substitutes?.length, spec.code_substitutes?.length ? `codeSubstitutes at block(s) ${spec.code_substitutes.join(", ")}` : `no codeSubstitutes (${spec.source})`)) return done("invalid");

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

  // 2a. Executing :code at each snapshot (0.12.0). Optional on pre-0.12 citations.
  if (c.code !== undefined) {
    const cd = c.code;
    const uniq = [...new Map(snapshots.map((x) => [x.hash, x])).values()];
    const shapeOk = cd && typeof cd === "object" && Array.isArray(cd.proofs) && cd.proofs.length === uniq.length;
    if (!check("code: shape", shapeOk, shapeOk ? null : "code.proofs must cover every snapshot")) return done("invalid");
    const seen = new Set();
    for (const [i, p] of cd.proofs.entries()) {
      const h = byHash.get(String(p?.block_hash ?? "").toLowerCase());
      const snap = uniq.find((x) => x.hash === h?.hash);
      if (!check(`code[${i}]: header`, !!h && !!snap, h ? (snap ? null : "no snapshot at this block") : "a :code proof names a block with no header in the proof")) return done("invalid");
      if (!check(`code[${i}]: distinct`, !seen.has(h.hash), "two :code proofs for one block")) return done("invalid");
      seen.add(h.hash);
      if (p.parent) {
        const ph = p.parent;
        const fieldsOk = HASH_RE.test(String(ph.block_hash)) && HASH_RE.test(String(ph.state_root)) && HASH_RE.test(String(ph.parent_hash)) && HASH_RE.test(String(ph.extrinsics_root)) && Array.isArray(ph.digest_logs) && Number.isSafeInteger(ph.number);
        if (!check(`code[${i}]: parent header`, fieldsOk, fieldsOk ? null : "code.parent is missing header fields")) return done("invalid");
        const parentBlk = { hash: ph.block_hash, number: ph.number, parent_hash: ph.parent_hash, state_root: ph.state_root, extrinsics_root: ph.extrinsics_root, digest_logs: ph.digest_logs };
        let hh; try { hh = headerHash(parentBlk); } catch (e) { hh = `error: ${e.message}`; }
        if (!check(`code[${i}]: parent header hash`, hh === ph.block_hash && ph.block_hash === h.parent_hash, hh === ph.block_hash ? null : `parent header fields hash to ${hh}`)) return done("invalid");
      }
      let pin;
      try { pin = verifyCodePin(h, { hash: p.hash, executing_hash: p.executing_hash, proof: p.proof, parent: p.parent }); }
      catch (e) { check(`code[${i}]: proof`, false, `#${h.number}: ${e.message}`); return done("invalid"); }
      attachSnapshotCode(snap, pin);
    }
    for (const s of snapshots) {
      const u = uniq.find((x) => x.hash === s.hash);
      if (u?.executing_hash && !s.executing_hash) attachSnapshotCode(s, { hash: u.code_hash, executing_hash: u.executing_hash, set_code_block: u.set_code_block, storage_layout: u.storage_layout });
    }
    if (!check("code: coverage", snapshots.every((x) => x.executing_hash), "every snapshot must have a proven executing :code hash")) return done("invalid");
    check("code: storage proofs", true, `${snapshots.length} snapshot(s): executing :code hash proven against each state_root`);
    if (cd.runtimes !== undefined) {
      // 0.13.0: one executed-runtime record per executing :code; re-executed here (online, or offline with --code).
      const execHashes = [...new Set(snapshots.map((x) => x.executing_hash))].sort();
      const rts = Array.isArray(cd.runtimes) ? cd.runtimes : null;
      const got = rts ? [...new Set(rts.map((r) => r?.code_hash))].sort() : [];
      const ok = rts && rts.length === execHashes.length && got.length === rts.length && got.every((h, i) => h === execHashes[i]) && rts.every((r) => !runtimeRecordShapeError(r) && r.schema === "window");
      if (!check("code: runtimes", ok, ok ? null : "code.runtimes must hold exactly one executed-runtime record (schema window) per executing :code hash (any order)")) return done("invalid");
      for (const r of rts) {
        const s0 = snapshots.find((x) => x.executing_hash === r.code_hash);
        const p0 = cd.proofs.find((x) => x.block_hash === s0.hash);
        const at = p0?.parent ? p0.parent.block_hash : s0.hash;
        const rr = await checkRuntimeRecord(r, { rpcs: execNode ? [execNode] : [], at, blobs: codeBlobs, uses: "window", offline: !execNode });
        if (!check(`code: runtime ${r.code_hash.slice(0, 12)}..`, rr.status !== "mismatch", rr.detail)) return done("invalid");
        if (rr.status === "unavailable") runtimeUnavailable = rr.detail;
      }
      const last = [...snapshots].sort((a, b) => a.number - b.number).pop();
      const lr = rts.find((r) => r.code_hash === last.executing_hash);
      const labelOk = c.chain.spec_name === lr.spec_name && c.chain.spec_version === lr.spec_version && (c.chain.transaction_version ?? null) === (lr.transaction_version ?? null);
      if (!check("code: chain label", labelOk, `chain says ${c.chain.spec_name}/${c.chain.spec_version}, the newest snapshot's executing runtime ${lr.spec_name}/${lr.spec_version}`)) return done("invalid");
      for (const s of snapshots) s.storage_layout = "verified_by_execution";
    }
  }

  // 2b. Events (window-proof@2): one System::Events proof per block, metadata pinned per spec version.
  let evFold = null;
  if (c.schema === WINDOW_EVENTS_SCHEMA) {
    const sorted = [...snapshots].sort((a, b) => a.number - b.number);
    const sA = sorted[0], sB = sorted[sorted.length - 1];
    const raws = [];
    for (const [i, p] of c.events.proofs.entries()) {
      const h = byHash.get(String(p?.block_hash ?? "").toLowerCase());
      if (!check(`events[${i}]: header`, !!h, h ? null : "events proof names a block with no header in the proof")) return done("invalid");
      if (!check(`events[${i}]: window`, h.number > sA.number && h.number <= sB.number, `#${h.number} is outside (#${sA.number}, #${sB.number}]`)) return done("invalid");
      try { raws.push(eventsProofAt(h, p.proof)); }
      catch (e) { check(`events[${i}]: proof`, false, `#${h.number}: ${e.code ? `${e.code}: ` : ""}${e.message}`); return done("invalid"); }
    }
    check("events: storage proofs", true, `${raws.length} block(s): System::Events, EventCount and LastRuntimeUpgrade proven against each state_root`);
    // One runtime SPEC per window (checked here, before any metadata is fetched). Several :code
    // hashes at that spec are allowed (a silent swap is recorded, not refused).
    const used = new Set(raws.filter((r) => r.runtime).map((r) => `${r.runtime.spec_name}/${r.runtime.spec_version}`));
    if (!check("events: one runtime", used.size <= 1, `blocks in the window ran ${[...used].join(", ")}; a runtime change inside a window fails closed`)) return done("invalid");

    // :code reads (0.12.0): each a storage proof against the state_root of a cited header in [from, to].
    // A citation without events.code is a 0.11 citation: decoded by spec, :code not proven.
    let codeReads = null, codeMode = "digest";
    const hasCode = c.events.code !== undefined;
    if (hasCode) {
      const cd = c.events.code;
      const shapeOk = cd && typeof cd === "object" && CODE_MODES.includes(cd.mode) && Array.isArray(cd.proofs) && cd.proofs.length <= MAX_EVENT_BLOCKS + 1;
      if (!check("code: shape", shapeOk, shapeOk ? null : `events.code needs mode (${CODE_MODES.join(" | ")}) and a proofs array`)) return done("invalid");
      codeMode = cd.mode;
      codeReads = new Map();
      const seenHash = new Set();
      for (const [i, p] of cd.proofs.entries()) {
        const h = byHash.get(String(p?.block_hash ?? "").toLowerCase());
        if (!check(`code[${i}]: header`, !!h && !seenHash.has(h.hash), h ? (seenHash.has(h.hash) ? "two :code proofs for one block" : null) : "a :code proof names a block with no header in the proof")) return done("invalid");
        seenHash.add(h.hash);
        if (!check(`code[${i}]: window`, h.number >= sA.number && h.number <= sB.number, `#${h.number} is outside [#${sA.number}, #${sB.number}]`)) return done("invalid");
        let r;
        try { r = codeHashAt(h, p.proof); }
        catch (e) { check(`code[${i}]: proof`, false, `#${h.number}: ${e.code ? `${e.code}: ` : ""}${e.message}`); return done("invalid"); }
        // one hash per height: a cited chain has one header per height (foldWindow also refuses two)
        if (!check(`code[${i}]: one per height`, !codeReads.has(h.number), `two :code proofs at height ${h.number}`)) return done("invalid");
        codeReads.set(h.number, r.code_hash);
      }
      check("code: storage proofs", true, `${codeReads.size} state(s) in mode ${codeMode}: :code hash proven against each state_root`);
    }
    const rtNode = offline ? null : rpcs.find(Boolean) ?? null;
    const windowHeaders = headers.filter((h) => h.number >= sA.number && h.number <= sB.number);
    // Executing runtime per block (0.11.1), same cross-check as when citing.
    // Online, state_getRuntimeVersion is read at A..B from the verifying node;
    // offline it is not asked, and the node comparison is reported as unavailable
    // (the proven LastRuntimeUpgrade, :code and header-digest checks still run).
    const recorded = new Map();
    if (c.events.node_runtime_versions !== undefined) {
      const arr = c.events.node_runtime_versions;
      if (!check("events: recorded node runtime versions", Array.isArray(arr) && arr.length <= MAX_EVENT_BLOCKS + 1, "node_runtime_versions must be an array")) return done("invalid");
      for (const [i, x] of arr.entries()) {
        const h = byHash.get(String(x?.block_hash ?? "").toLowerCase());
        const ok = !!h && h.number >= sA.number && h.number <= sB.number && typeof x.spec_name === "string" && Number.isSafeInteger(x.spec_version) && !recorded.has(h.number);
        if (!check(`node_runtime_versions[${i}]`, ok, ok ? null : "malformed or duplicate, or names a block outside [from, to]")) return done("invalid");
        recorded.set(h.number, { spec_name: x.spec_name, spec_version: x.spec_version });
      }
    }
    let nodeRt = recorded;
    if (rtNode) {
      let fresh = new Map();
      try { fresh = await nodeRuntimesAt(rtNode, windowHeaders, 1); } catch { fresh = new Map(); }
      for (const [n, r] of recorded) {
        const f = fresh.get(n);
        if (f && (f.spec_name !== r.spec_name || f.spec_version !== r.spec_version)) {
          check("events: recorded node runtime versions", false, `${hostOf(rtNode.rpcUrl)} reports runtime ${f.spec_name}/${f.spec_version} at #${n}, the citation recorded ${r.spec_name}/${r.spec_version}`);
          return done("invalid");
        }
      }
      nodeRt = new Map([...recorded, ...fresh]);
    }
    const checked = executingRuntimes({ raws, A: sA, headers, nodeRuntimeByNumber: nodeRt, codeReads, codeMode, B: sB.number });
    const flagged = checked.filter((r) => !r.executing.ok || (r.code && !r.code.ok));

    // Pins: shape, one per :code hash a proven block ran on (one per spec for a 0.11 citation), each anchored at a cited header.
    const usedKeys = hasCode ? new Set(checked.filter((r) => r.executing.ok && r.code?.ok).map((r) => r.code.hash)) : used;
    const codeBy = hasCode ? codeByHeight({ from: sA.number, to: sB.number, headers, reads: codeReads, mode: codeMode }) : null;
    const pins = [];
    const seen = new Set();
    for (const [i, pin] of c.events.metadata.entries()) {
      const k = hasCode ? String(pin?.code_hash) : `${pin?.spec_name}/${pin?.spec_version}`;
      const at = byHash.get(String(pin?.at));
      let ok = pin && typeof pin.spec_name === "string" && Number.isSafeInteger(pin.spec_version) && HASH_RE.test(String(pin.hash)) && !!at && at.number >= sA.number && at.number < sB.number && usedKeys.has(k) && !seen.has(k);
      // The pinned state must be one whose :code hash is the pinned one (proven or carried).
      if (ok && hasCode) ok = HASH_RE.test(k) && codeBy.get(at.number) === k;
      if (!check(`metadata[${i}]: pin`, ok, ok ? null : "malformed, duplicate or unused metadata pin, or its block is not a cited header in [from, to) whose proven :code hash is the pinned one")) return done("invalid");
      seen.add(k); pins.push(pin);
    }
    const mdBySpec = new Map();
    const given = [];
    for (const m of [].concat(metadata ?? [])) { try { given.push(loadMetadata(m)); } catch { /* not metadata; ignored */ } }
    const node = offline ? null : rpcs.find(Boolean) ?? null;
    for (const pin of pins) {
      const k = `${pin.spec_name}/${pin.spec_version}`;
      const mk = hasCode ? pin.code_hash : k;
      const label = hasCode ? `${k} :code ${pin.code_hash.slice(0, 12)}..` : k;
      const known = KNOWN_METADATA[k] === pin.hash;
      if (pin.runtime !== undefined) {
        // 0.13.0: the pin is the runtime's own Metadata_metadata; re-execute it from the :code.
        const rec = pin.runtime;
        const recOk = !runtimeRecordShapeError(rec) && rec.schema === "events" && rec.code_hash === pin.code_hash && rec.metadata_hash === pin.hash && rec.spec_name === pin.spec_name && rec.spec_version === pin.spec_version;
        if (!check(`metadata ${label}: record`, recOk, recOk ? null : "the pin's runtime record does not match the pin")) return done("invalid");
        const rr = await checkRuntimeRecord(rec, { rpcs: node ? [node] : [], at: pin.at, blobs: codeBlobs, uses: "events", offline: !node });
        if (rr.status === "mismatch") { check(`metadata ${label}`, false, rr.detail); return done("invalid"); }
        if (rr.status === "unavailable") { check(`metadata ${label}`, false, `could not re-execute :code from ${hostOf(node.rpcUrl)}: ${rr.detail.slice(0, 160)}`); return done("metadata_unavailable"); }
        if (rr.status === "ok") { check(`metadata ${label}`, true, `${rr.detail}${known ? " (also the release pin)" : ""}`); mdBySpec.set(mk, rr.rt.md); continue; }
        const m = given.find((x) => x.hash === pin.hash) ?? MD_CACHE.get(pin.hash) ?? null;
        if (!m) { check(`metadata ${label}`, false, `offline: pass the :code blob (--code) to re-execute, or metadata hashing to ${pin.hash}`); return done("metadata_unavailable"); }
        check(`metadata ${label}`, true, `metadata supplied hashes to the pin; not re-executed (offline without --code)${known ? " (matches the release pin)" : ""}`);
        mdBySpec.set(mk, m);
        continue;
      }
      if (node) {
        let m;
        try { m = await fetchMetadataAt(node, pin.at); }
        catch (e) { check(`metadata ${label}`, false, `could not read metadata from ${hostOf(node.rpcUrl)}: ${String(e?.message ?? e).slice(0, 120)}`); return done("metadata_unavailable"); }
        if (m.md.hash !== pin.hash || `${m.spec_name}/${m.spec_version}` !== k) {
          check(`metadata ${label}`, false, `${hostOf(node.rpcUrl)} has ${m.spec_name}/${m.spec_version} with metadata ${m.md.hash} at #${byHash.get(pin.at).number}, not the pinned ${pin.hash}`);
          return done("invalid");
        }
        check(`metadata ${label}`, true, `node metadata at #${byHash.get(pin.at).number} hashes to the pin${known ? " (also the release pin)" : ""}`);
        mdBySpec.set(mk, m.md);
      } else {
        const m = given.find((x) => x.hash === pin.hash) ?? MD_CACHE.get(pin.hash) ?? null;
        if (!m) { check(`metadata ${label}`, false, `no metadata hashing to ${pin.hash} was supplied (pass the runtime metadata, or verify online)`); return done("metadata_unavailable"); }
        check(`metadata ${label}`, true, `metadata supplied (or already loaded) hashes to the pin; not checked against a node${known ? " (matches the release pin)" : ""}`);
        mdBySpec.set(mk, m);
      }
    }
    check("events: executing runtime", true, `${checked.length - flagged.length} block(s) pinned to ${hasCode ? "the proven :code hash at the parent state" : "System::LastRuntimeUpgrade at the block"} and cross-checked${flagged.length ? `; ${flagged.length} flagged, not decoded` : ""}${rtNode ? "" : recorded.size ? " (recorded node runtime versions replayed: offline)" : " (node runtime version not recorded or asked: offline)"}`);
    const instruments = Object.fromEntries(Object.entries(sA.legs).map(([l, v]) => [v.instrument, l]));
    const swaps = hasCode ? detectCodeSwaps({ from: sA.number, to: sB.number, headers, codeBy, lruBy: lruByHeight({ raws, A: sA }) }) : [];
    evFold = { blocks: checked.map((r) => blockEvents(r, mdBySpec, accountId, instruments)), pins, ...(hasCode ? { code: { mode: codeMode, reads: [...codeReads.keys()], swaps } } : {}) };
  }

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
  try { result = foldWindow({ snapshots, headers: headers.map((h) => ({ number: h.number, hash: h.hash, parent_hash: h.parent_hash })), extrinsics: exFold, events: evFold }); }
  catch (e) { check(`window: ${e.check ?? "fold"}`, false, e.message); return done("invalid"); }
  const same = sameJson(result, c.result);
  if (!check("window: recomputed", same, same ? `#${result.from.number}..#${result.to.number} ${result.coverage}; gap ${result.gap}` : "the result does not match what the proofs add up to")) return done("invalid");
  extra.result = result;

  // 5. Online.
  const nodes = [...new Map(rpcs.filter(Boolean).map((r) => [hostOf(r.rpcUrl), r])).values()];
  if (offline || nodes.length === 0) {
    if (specMissing) return done("chain_spec_unavailable");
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
  if (specMissing) return done("chain_spec_unavailable", { finality_sources: src });
  if (confirmed >= Math.max(1, requireSources) && runtimeUnavailable) { check("runtime", false, `the verifying node could not serve an executing :code to re-execute (${runtimeUnavailable.slice(0, 160)}); retry, or pass --code`); return done("runtime_unavailable", { finality_sources: src }); }
  if (confirmed >= Math.max(1, requireSources)) { check("finality", true, `${confirmed} distinct node(s) confirm ${result.linked ? "the newest block (its linked ancestors follow)" : "every cited block"} as canonical and finalized`); return done("valid", { finality_sources: src }); }
  check("finality", false, `${confirmed} of ${Math.max(1, requireSources)} required node(s) confirm`);
  return done(results.some((r) => r.verdict === "not_finalized_on_node") ? "not_finalized_on_node" : "proof_valid_finality_unchecked", { finality_sources: src });
}

export { DEFAULT_RPC_URL, LEGS };
