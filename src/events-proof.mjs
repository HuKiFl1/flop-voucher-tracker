// Events completeness (0.11.0): what happened INSIDE each block of a window,
// not just what the state looked like at the proven roots.
//
// Why (reviewer point, Technocore builders): a credit that lands and settles
// between two samples nets to zero in state, and Ledger::Credits is keyed by
// receipt hash, so a range proof over the index says "nothing pending at these
// roots", never "nothing happened in this window". Stock FRAME clears
// System::Events at the start of every block, so the System::Events value in
// block N's state is exactly the events block N emitted. A storage proof of
// that value against N's state_root, for EVERY N in (A, B], plus headers linked
// by parent_hash from A to B, covers every block with no gap and no runtime
// change. Nothing new is needed on chain.
//
// Per block N the proof carries System::Events, System::EventCount and
// System::LastRuntimeUpgrade (spec version that executed N). Events are
// decoded with the runtime metadata whose blake2_256 the citation pins for
// that spec version (scale-metadata.mjs). The live FLOP Testnet runtime (spec
// 1014042, metadata V14, read 2 Dec 2026) emits, for vouchers:
//   Ledger.Credited(instrument, beneficiary, units, replay_key)  pending credit
//   Ledger.Issued(instrument, beneficiary, units)                credit settled into vouchers
//   Ledger.Transferred(instrument, from, to, units)
//   Ledger.Reserved/Increased/Exited(hold, ...)                  keyed by hold id only
//   Assets.Issued/Transferred/Burned/Deposited/Withdrawn/...     under the instrument id
//   Holder.Held/Released/Burned(who, asset_id, reason, amount)
// A settled session emits Ledger.Issued + Assets.Issued in the same extrinsic.
//
// Fail closed: a block without a verified proof, with events the pinned
// metadata cannot decode exactly, with EventCount != decoded length, or whose
// spec version has no metadata pin is NAMED as missing and the verdict is
// incomplete_proof. A voucher balance that moved between A and B by an amount
// the events do not add up to is also incomplete_proof (unreconciled): the
// events are then not the whole story.
//
// Pure functions here; window-proof.mjs fetches and wires them in.
import { Buffer } from "node:buffer";
import { twox128, toHex } from "./hashing.mjs";
import { proofDb, lookup, ProofError, decodeCompact } from "./trie.mjs";
import { decodeEvents, palletEvents, ScaleError } from "./scale-metadata.mjs";

const cat = (...b) => Buffer.concat(b.map((x) => Buffer.from(x)));
export const SYSTEM_EVENTS_KEY = toHex(cat(twox128("System"), twox128("Events")));
export const SYSTEM_EVENT_COUNT_KEY = toHex(cat(twox128("System"), twox128("EventCount")));
export const SYSTEM_LAST_RUNTIME_UPGRADE_KEY = toHex(cat(twox128("System"), twox128("LastRuntimeUpgrade")));
export const EVENT_PROOF_KEYS = Object.freeze([SYSTEM_EVENTS_KEY, SYSTEM_EVENT_COUNT_KEY, SYSTEM_LAST_RUNTIME_UPGRADE_KEY]);

export const MAX_EVENT_BLOCKS = 120;   // local cap; the hosted copy keeps it at 16 (WINDOW_MAX_EVENT_BLOCKS)
export const HOSTED_EVENT_BLOCKS = 16;
/** Per-block proof size on FLOP Testnet (2 Dec 2026): 2 to 55 KB, about 10 KB typical; 9 trie nodes. */
export const EVENT_PROOF_BYTES = Object.freeze({ min: 2_000, typical: 10_000, max_seen: 55_000 });

/** Metadata hashes pinned at release, by "spec_name/spec_version". Informational: a citation's own pin is what decoding uses. */
export const KNOWN_METADATA = Object.freeze({
  "flop-testnet/1014042": "0x885c58cb1af02943a4b45c727c0b2f1ca21000aacd5e814aa83f9d2c81cbc57c",
});

/** Events that carry voucher meaning, and how each moves Assets::Account (balance) for an account. */
const ASSET_DELTA = {
  Issued: (f, a) => (f.owner === a ? BigInt(f.amount) : 0n),
  Burned: (f, a) => (f.owner === a ? -BigInt(f.balance) : 0n),
  Deposited: (f, a) => (f.who === a ? BigInt(f.amount) : 0n),
  Withdrawn: (f, a) => (f.who === a ? -BigInt(f.amount) : 0n),
  Transferred: (f, a) => (f.to === a ? BigInt(f.amount) : 0n) - (f.from === a ? BigInt(f.amount) : 0n),
  TransferredApproved: (f, a) => (f.destination === a ? BigInt(f.amount) : 0n) - (f.owner === a ? BigInt(f.amount) : 0n),
};
const ASSET_NO_DELTA = new Set(["Touched", "Frozen", "Thawed", "Blocked", "ApprovedTransfer", "ApprovalCancelled", "Created", "TeamChanged", "OwnerChanged", "ForceCreated"]);
const LEDGER_HOLD = new Set(["Reserved", "Increased", "Exited"]);
const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** The event shapes the classifier relies on. Returns null when the metadata has them, else why not (fail closed). */
export function eventSchemaError(md) {
  const need = {
    Ledger: { Credited: ["instrument", "beneficiary", "units", "replay_key"], Issued: ["instrument", "beneficiary", "units"], Transferred: ["instrument", "from", "to", "units"] },
    Assets: { Issued: ["asset_id", "owner", "amount"], Transferred: ["asset_id", "from", "to", "amount"], Burned: ["asset_id", "owner", "balance"] },
    Holder: { Held: ["who", "asset_id", "reason", "amount"], Released: ["who", "asset_id", "reason", "amount"] },
  };
  for (const [p, evs] of Object.entries(need)) {
    const list = palletEvents(md, p);
    if (!list) return `the metadata has no ${p} events`;
    for (const [e, fields] of Object.entries(evs)) {
      const v = list.find((x) => x.name === e);
      if (!v) return `the metadata has no ${p}.${e} event`;
      if (fields.some((f) => !v.fields.includes(f))) return `${p}.${e} does not have fields ${fields.join(", ")}`;
    }
  }
  return null;
}

/** frame_system LastRuntimeUpgradeInfo: Compact<u32> spec_version, String spec_name. */
function decodeLru(buf) {
  const v = decodeCompact(buf, 0);
  const n = decodeCompact(buf, v.len);
  if (v.len + n.len + n.value !== buf.length) throw new ProofError("LastRuntimeUpgrade: bad length", "bad_value");
  return { spec_version: v.value, spec_name: buf.subarray(v.len + n.len).toString("utf8") };
}

/**
 * Checks one block's events proof against its header's state_root. Keys are
 * fixed here, never taken from the citation. Throws ProofError when the proof
 * does not give all three values (present or proven absent).
 */
export function eventsProofAt(block, proof) {
  const db = proofDb(proof);
  const root = block.state_root;
  const ev = lookup(root, SYSTEM_EVENTS_KEY, db);
  const ec = lookup(root, SYSTEM_EVENT_COUNT_KEY, db);
  const lru = lookup(root, SYSTEM_LAST_RUNTIME_UPGRADE_KEY, db);
  if (ec.found && ec.value.length !== 4) throw new ProofError("EventCount must be a u32", "bad_value");
  return {
    number: block.number,
    hash: block.hash,
    runtime: lru.found ? decodeLru(lru.value) : null,
    event_count: ec.found ? ec.value.readUInt32LE(0) : 0,
    events_bytes: ev.found ? Buffer.from(ev.value) : Buffer.alloc(0),
  };
}

/**
 * Decodes a proven block with the metadata pinned for its spec version and
 * extracts what touches `accountId`. Never throws: an undecodable block comes
 * back as { ok: false, reason } so the fold names it.
 *
 * mdBySpec: Map("spec_name/spec_version" -> parsed metadata)
 * instruments: { instrumentId: leg }  (voucher legs proven at the window ends)
 */
export function blockEvents(raw, mdBySpec, accountId, instruments) {
  const base = { number: raw.number, hash: raw.hash, runtime: raw.runtime };
  if (raw.executing && !raw.executing.ok) return { ...base, ok: false, reason: raw.executing.reason };
  if (!raw.runtime) return { ...base, ok: false, reason: "no System::LastRuntimeUpgrade at this block; cannot pin the decoder" };
  const key = `${raw.runtime.spec_name}/${raw.runtime.spec_version}`;
  const md = mdBySpec.get(key);
  if (!md) return { ...base, ok: false, reason: `no metadata pinned for spec ${key}` };
  const schema = eventSchemaError(md);
  if (schema) return { ...base, ok: false, reason: `metadata for ${key}: ${schema}` };
  let events;
  try { events = decodeEvents(md, raw.events_bytes); }
  catch (e) { return { ...base, ok: false, reason: `undecodable with the metadata for ${key}: ${e instanceof ScaleError ? e.message : String(e?.message ?? e)}`.slice(0, 300) }; }
  if (events.length !== raw.event_count) return { ...base, ok: false, reason: `EventCount is ${raw.event_count} but ${events.length} events decoded` };
  const acct = String(accountId).toLowerCase();
  const found = [], mentions = [];
  let holdsUnattributed = 0;
  for (const e of events) {
    const f = e.fields;
    const at = { block: raw.number, event_index: e.index, extrinsic: typeof e.phase === "object" && e.phase?.ApplyExtrinsic != null ? e.phase.ApplyExtrinsic : null, phase: typeof e.phase === "string" ? snake(e.phase) : "apply_extrinsic" };
    const touches = e.accounts.includes(acct);
    if (e.pallet === "Ledger") {
      if (LEDGER_HOLD.has(e.event)) { holdsUnattributed++; continue; }
      if (!touches) continue;
      const leg = instruments[f.instrument] ?? null;
      if (e.event === "Credited") found.push({ ...at, kind: "credit_pending", pallet: "Ledger", event: e.event, leg, instrument: f.instrument, units: f.units, replay_key: f.replay_key });
      else if (e.event === "Issued") found.push({ ...at, kind: "credit_issued", pallet: "Ledger", event: e.event, leg, instrument: f.instrument, units: f.units });
      else if (e.event === "Transferred") {
        if (f.from === acct) found.push({ ...at, kind: "voucher_transfer_out", pallet: "Ledger", event: e.event, leg, instrument: f.instrument, units: f.units, counterparty: f.to });
        if (f.to === acct) found.push({ ...at, kind: "voucher_transfer_in", pallet: "Ledger", event: e.event, leg, instrument: f.instrument, units: f.units, counterparty: f.from });
      } else found.push({ ...at, kind: `ledger_${snake(e.event)}`, pallet: "Ledger", event: e.event, leg });
      continue;
    }
    if ((e.pallet === "Assets" || e.pallet === "Holder") && f && typeof f === "object" && !Array.isArray(f) && Object.prototype.hasOwnProperty.call(instruments, f.asset_id)) {
      if (!touches) continue;
      const leg = instruments[f.asset_id];
      if (e.pallet === "Assets") {
        const delta = ASSET_DELTA[e.event] ? ASSET_DELTA[e.event](f, acct) : null;
        found.push({ ...at, kind: `asset_${snake(e.event)}`, pallet: "Assets", event: e.event, leg, instrument: f.asset_id, delta: delta === null ? (ASSET_NO_DELTA.has(e.event) ? "0" : null) : delta.toString() });
      } else {
        found.push({ ...at, kind: `hold_${snake(e.event)}`, pallet: "Holder", event: e.event, leg, instrument: f.asset_id, amount: f.amount ?? null });
      }
      continue;
    }
    if (touches) mentions.push({ ...at, pallet: e.pallet, event: e.event });
  }
  return { ...base, ok: true, spec: key, event_count: events.length, found, mentions, holds_unattributed: holdsUnattributed };
}

/**
 * Folds per-block event results over the window (A, B] into the events verdict.
 * Pure and order independent: blocks are keyed by height; a verified block
 * always beats a missing one for the same height; two different verified
 * results at one height are a conflict.
 *
 * blocks:   from blockEvents (ok true or false)
 * linked:   headers A..B link by parent_hash
 * A, B:     window-end snapshots (legs with balance and on_hold)
 * pins:     [{ spec_name, spec_version, hash }]
 */
export function foldEvents({ blocks, linked, A, B, pins = [] }) {
  const byN = new Map();
  for (const b of blocks) {
    if (!(b.number > A.number && b.number <= B.number)) throw Object.assign(new Error(`events for #${b.number} are outside the window (#${A.number}, #${B.number}]`), { check: "events_window" });
    const k = byN.get(b.number);
    if (!k) { byN.set(b.number, b); continue; }
    if (k.hash !== b.hash) throw Object.assign(new Error(`two different blocks at height ${b.number}`), { check: "conflicting_blocks" });
    if (k.ok && b.ok && JSON.stringify(k) !== JSON.stringify(b)) throw Object.assign(new Error(`two different event readings for #${b.number}`), { check: "events_conflict" });
    if (!k.ok && b.ok) byN.set(b.number, b);
    else if (!k.ok && !b.ok && b.reason < k.reason) byN.set(b.number, b); // deterministic pick
  }
  const missing = [];
  for (let n = A.number + 1; n <= B.number; n++) {
    const b = byN.get(n);
    if (!b) missing.push({ block: n, reason: "no verified System::Events proof for this block" });
    else if (!b.ok) missing.push({ block: n, reason: b.reason });
  }
  const ok = [...byN.values()].filter((b) => b.ok).sort((a, b) => a.number - b.number);
  // Every verified block must run the window's runtime (0.10 rule: no upgrade inside a window).
  for (const b of ok) {
    if (A.runtime && (b.runtime?.spec_version !== A.runtime.spec_version || b.runtime?.spec_name !== A.runtime.spec_name)) {
      throw Object.assign(new Error(`runtime at #${b.number} (${b.runtime?.spec_name}/${b.runtime?.spec_version}) differs from the window's (${A.runtime.spec_name}/${A.runtime.spec_version})`), { check: "runtime_uniform" });
    }
  }
  const sortF = (a, b) => a.block - b.block || a.event_index - b.event_index || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
  const found = ok.flatMap((b) => b.found).sort(sortF);
  const mentions = ok.flatMap((b) => b.mentions).sort(sortF);
  const holdsUnattributed = ok.reduce((s, b) => s + b.holds_unattributed, 0);

  // Reconcile each leg's balance with the asset events (only when coverage is complete).
  const complete = linked && missing.length === 0;
  const reconcile = {};
  for (const leg of Object.keys(A.legs)) {
    const evs = found.filter((f) => f.leg === leg);
    const stateDelta = BigInt(B.legs[leg].balance) - BigInt(A.legs[leg].balance);
    const holdEvents = evs.some((f) => f.pallet === "Holder");
    const holdMoved = A.legs[leg].on_hold !== B.legs[leg].on_hold;
    const unknown = evs.some((f) => f.pallet === "Assets" && f.delta === null);
    const eventDelta = evs.filter((f) => f.pallet === "Assets").reduce((s, f) => s + BigInt(f.delta ?? 0), 0n);
    const d = { state_delta: stateDelta.toString(), event_delta: eventDelta.toString() };
    if (!complete) reconcile[leg] = { state: "not_checked", reason: "events coverage incomplete" };
    else if (holdMoved && !holdEvents) reconcile[leg] = { state: "unreconciled", reason: "the hold moved with no Holder event naming the account", ...d };
    else if (holdEvents || unknown) reconcile[leg] = { state: "not_checked", reason: holdEvents ? "holds moved; Assets events alone do not give the balance" : "an Assets event with no known balance effect", ...d };
    else reconcile[leg] = { state: stateDelta === eventDelta ? "reconciled" : "unreconciled", ...d };
  }
  const unreconciled = Object.entries(reconcile).filter(([, r]) => r.state === "unreconciled").map(([l]) => l);
  const verdict = found.length > 0 ? "not_empty" : complete && unreconciled.length === 0 ? "complete_empty" : "incomplete_proof";
  const counts = {};
  for (const f of found) counts[f.kind] = (counts[f.kind] ?? 0) + 1;
  return {
    verdict,
    complete: complete && unreconciled.length === 0,
    blocks_in_window: B.number - A.number,
    blocks_proven: ok.length,
    events_decoded: ok.reduce((s, b) => s + b.event_count, 0),
    linked,
    missing,
    unreconciled_legs: unreconciled,
    reconcile,
    metadata: [...pins].map((p) => ({ spec_name: p.spec_name, spec_version: p.spec_version, hash: p.hash })).sort((a, b) => a.spec_version - b.spec_version || (a.spec_name < b.spec_name ? -1 : 1)),
    counts,
    findings: found,
    mentions,
    ledger_hold_events_unattributed: holdsUnattributed,
  };
}

/* ------------------- executing runtime per block (0.11.1) ------------------ */
// Which runtime encoded block N's events? The one whose :code is in parent(N)'s
// state. Stock FRAME (frame_executive::initialize_block) compares
// System::LastRuntimeUpgrade with its own RuntimeVersion at the start of the
// block, before extrinsics run, and writes LastRuntimeUpgrade = its own version
// when `current.spec_version > last.spec_version || current.spec_name !=
// last.spec_name`. So the value in N's state names the runtime that executed N.
// state_getRuntimeVersion(N) is a runtime API call against N's own state: on a
// set_code block (digest item 0x08 RuntimeEnvironmentUpdated in N's header) N's
// state already holds the new :code, so it names the new spec one block early.
//
// Assumption (documented in README / AGENTS.md): the chain runs the stock FRAME
// executive and writes :code directly (system_version <= 2; FLOP Testnet reports
// system_version 1). Unusual paths (a migration that rewrites
// LastRuntimeUpgrade, an upgrade without a spec_version / spec_name change, a
// spec_version downgrade, pending-code enactment that moves the digest) are not
// assumed away: they are detected by the cross-check below and fail closed.

/** sp_runtime DigestItem::RuntimeEnvironmentUpdated (SCALE variant index 8, no fields). */
export const RUNTIME_ENVIRONMENT_UPDATED_LOG = "0x08";
export const headerSignalsRuntimeEnvironmentUpdate = (header) =>
  Array.isArray(header?.digest_logs) && header.digest_logs.some((l) => String(l).toLowerCase() === RUNTIME_ENVIRONMENT_UPDATED_LOG);

const rtKey = (r) => (r ? `${r.spec_name}/${r.spec_version}` : "missing");
const sameRt = (a, b) => !!a && !!b && a.spec_version === b.spec_version && a.spec_name === b.spec_name;

/**
 * Cross-checks the executing runtime of block N. Pure.
 *   lru:        proven System::LastRuntimeUpgrade at N, or null
 *   parentLru:  proven System::LastRuntimeUpgrade at parent(N), or null
 *   codeChange: N's header carries RuntimeEnvironmentUpdated (set_code in N)
 *   parentCodeChange: parent(N)'s header carries it (set_code in parent(N))
 *   parentNodeRuntime: state_getRuntimeVersion(parent(N)) from the node, or null
 *   nodeRuntime: state_getRuntimeVersion(N) from the node, or null
 * Returns { ok: true, spec, node_check } or { ok: false, reason }.
 * node_check: "matched" (node runtime at parent(N) equals the executing spec),
 *   "unavailable" (no node answer; the proven checks still ran), or
 *   "not_used_parent_is_set_code_block" (parent(N) is a set_code block, so the
 *   node's runtime there is the next runtime, not the one that executed N).
 */
export function checkExecutingRuntime({ number, lru, parentLru, parentKnown = true, codeChange = false, parentCodeChange = false, parentNodeRuntime = null, nodeRuntime = null }) {
  const fail = (reason) => ({ ok: false, reason: `executing runtime at #${number}: ${reason}` });
  if (!lru) return fail("no System::LastRuntimeUpgrade in this block's state; cannot pin the decoder");
  // parentKnown: false when the parent's LastRuntimeUpgrade was not proven (no
  // verified proof for the parent). That block is itself missing, so the window
  // is incomplete_proof anyway; the child is still decoded with its own proven
  // LastRuntimeUpgrade unless the parent header signals a code change, where the
  // parent value is needed to tell a normal upgrade from an unusual one.
  if (!parentKnown) {
    if (parentCodeChange) return fail(`the parent #${number - 1} signals a runtime environment update and its LastRuntimeUpgrade is not proven; cannot cross-check`);
  } else {
    if (!parentLru) return fail(`no System::LastRuntimeUpgrade at the parent #${number - 1}; cannot cross-check`);
    if (lru.spec_version < parentLru.spec_version) return fail(`LastRuntimeUpgrade went down (${rtKey(parentLru)} at #${number - 1}, ${rtKey(lru)} here); spec versions only go up on stock FRAME`);
    const changed = !sameRt(lru, parentLru);
    if (changed && codeChange) return fail(`LastRuntimeUpgrade changed in this block (${rtKey(parentLru)} -> ${rtKey(lru)}) and this block's header signals a runtime environment update; stock FRAME writes it in the next block`);
    if (changed && !parentCodeChange) return fail(`LastRuntimeUpgrade changed from the parent (${rtKey(parentLru)} -> ${rtKey(lru)}) but the parent #${number - 1} has no RuntimeEnvironmentUpdated digest`);
    if (!changed && parentCodeChange) return fail(`the parent #${number - 1} signals a runtime environment update but LastRuntimeUpgrade is unchanged (${rtKey(lru)}); a code change without a spec_version / spec_name bump is not detectable here`);
  }
  // state_getRuntimeVersion(parent(N)) runs the runtime in parent(N)'s state,
  // which is the runtime that executed N, UNLESS parent(N) is itself a set_code
  // block (then it is the next runtime). Checked only when parent(N) is not.
  let node_check = "unavailable";
  if (parentNodeRuntime && !parentCodeChange) {
    if (!sameRt(parentNodeRuntime, lru)) return fail(`the node reports runtime ${rtKey(parentNodeRuntime)} at the parent #${number - 1}, LastRuntimeUpgrade here is ${rtKey(lru)}`);
    node_check = "matched";
  } else if (parentCodeChange) {
    node_check = "not_used_parent_is_set_code_block";
  }
  // state_getRuntimeVersion(N): one block early on a set_code block N. Anywhere
  // else it must equal LastRuntimeUpgrade at N. Never used to select a decoder.
  if (nodeRuntime && !codeChange && !sameRt(nodeRuntime, lru)) return fail(`the node reports runtime ${rtKey(nodeRuntime)} at #${number} but this block has no RuntimeEnvironmentUpdated digest and LastRuntimeUpgrade here is ${rtKey(lru)}`);
  return { ok: true, spec: lru, node_check };
}

/**
 * Applies checkExecutingRuntime to every proven block in (A, B]. Pure and order
 * independent (inputs are keyed by height).
 *   raws:      from eventsProofAt, blocks in (A, B]
 *   A:         window-start snapshot (its proven LastRuntimeUpgrade is parent(A+1)'s)
 *   headers:   linked headers A..B (each hashes to its hash; digest_logs included)
 *   nodeRuntimeByNumber: Map(number -> {spec_name, spec_version}) from
 *              state_getRuntimeVersion at blocks A..B; a block not in the map
 *              was not answered (or not asked)
 * Returns the raws with `executing` attached; blockEvents refuses to decode a
 * block whose `executing.ok` is false.
 */
export function executingRuntimes({ raws, A, headers, nodeRuntimeByNumber = new Map() }) {
  const hdr = new Map(headers.map((h) => [h.number, h]));
  const lru = new Map();
  if (A) lru.set(A.number, A.runtime ?? null);
  // Order independent: a proven value at a height beats a proven absence there.
  for (const r of [...raws].sort((a, b) => a.number - b.number || (a.hash < b.hash ? -1 : 1))) {
    if (!lru.has(r.number) || (lru.get(r.number) == null && r.runtime)) lru.set(r.number, r.runtime ?? null);
  }
  const sorted = [...raws].sort((a, b) => a.number - b.number || (a.hash < b.hash ? -1 : 1));
  return sorted.map((r) => {
    const executing = checkExecutingRuntime({
      number: r.number,
      lru: r.runtime,
      parentLru: lru.has(r.number - 1) ? lru.get(r.number - 1) : null,
      parentKnown: lru.has(r.number - 1),
      codeChange: headerSignalsRuntimeEnvironmentUpdate(hdr.get(r.number)),
      parentCodeChange: headerSignalsRuntimeEnvironmentUpdate(hdr.get(r.number - 1)),
      parentNodeRuntime: nodeRuntimeByNumber.get(r.number - 1) ?? null,
      nodeRuntime: nodeRuntimeByNumber.get(r.number) ?? null,
    });
    return { ...r, executing };
  });
}

