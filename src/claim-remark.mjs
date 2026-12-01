// Claim remarks: a way for a FLOP account to say, in a finalized block and in
// its own name, "this EVM address speaks for me" (bind) or "I pledged this note"
// (pledge), without any contract or any signature scheme the EVM cannot check.
//
// The account makes an ordinary `system.remark` or `system.remark_with_event`
// extrinsic whose payload is the bytes built here. A signed extrinsic is only
// included if its signature verified, so a finalized, included extrinsic from
// the account proves the account's key authorised it. The extrinsic does not
// have to succeed for that: a signature is checked before inclusion.
//
// This module only builds and parses payloads and extrinsic bytes. It never
// signs, sends or holds a key; the earner makes the extrinsic with their own
// wallet.
//
// Payload layout (all integers big-endian):
//   "FLOPCLAIM" (9 ASCII) | version u8 = 1 | action u8 (1 bind, 2 pledge)
//   | genesis[32] | evm_chain_id u64 | contract[20] | evm_address[20] | nonce u64
//   | note_id[32]   (pledge only)
// bind = 99 bytes, pledge = 131 bytes.
import { Buffer } from "node:buffer";
import { fromHex, toHex } from "./hashing.mjs";
import { decodeCompact, encodeCompact } from "./trie.mjs";

export const REMARK_TAG = "FLOPCLAIM";
export const REMARK_VERSION = 1;
export const ACTIONS = Object.freeze({ bind: 1, pledge: 2 });
const ACTION_NAME = Object.freeze({ 1: "bind", 2: "pledge" });
export const REMARK_LEN = Object.freeze({ bind: 99, pledge: 131 });
/** system pallet index 0; call index 0 = remark, 7 = remark_with_event (FLOP Testnet metadata, spec 1014042). */
export const REMARK_CALLS = Object.freeze({ 0: "system.remark", 7: "system.remark_with_event" });
export const MAX_REMARKS = 16;

const H32 = /^0x[0-9a-f]{64}$/;
const H20 = /^0x[0-9a-f]{40}$/;

function u64be(n, what) {
  let v;
  try { v = BigInt(n); } catch { throw new TypeError(`${what} must be an integer`); }
  if (v < 0n || v >= 1n << 64n) throw new RangeError(`${what} must fit in 64 bits`);
  const b = Buffer.alloc(8); b.writeBigUInt64BE(v); return b;
}
function fixed(hex, re, what) {
  const s = String(hex ?? "").toLowerCase();
  if (!re.test(s)) throw new TypeError(`${what} must be a lowercase 0x hex of the right length`);
  return fromHex(s);
}

/** Builds the remark payload bytes (Buffer). */
export function encodeClaimRemark({ action, genesis, evmChainId, contract = "0x" + "00".repeat(20), evmAddress, nonce, noteId }) {
  const a = ACTIONS[action];
  if (!a) throw new TypeError("action must be bind or pledge");
  if (action === "pledge" && !noteId) throw new TypeError("a pledge needs a note_id");
  if (action === "bind" && noteId) throw new TypeError("a bind has no note_id");
  const parts = [
    Buffer.from(REMARK_TAG, "ascii"), Buffer.from([REMARK_VERSION, a]),
    fixed(genesis, H32, "genesis"), u64be(evmChainId, "evm_chain_id"), fixed(contract, H20, "contract"),
    fixed(evmAddress, H20, "evm_address"), u64be(nonce, "nonce"),
  ];
  if (action === "pledge") parts.push(fixed(noteId, H32, "note_id"));
  return Buffer.concat(parts);
}

/** Parses payload bytes. Returns { ok: true, remark } or { ok: false, error }. Never throws. */
export function parseClaimRemark(bytes) {
  try {
    const b = Buffer.from(bytes);
    if (b.length < 11 || b.subarray(0, 9).toString("ascii") !== REMARK_TAG) return { ok: false, error: "not a FLOPCLAIM remark" };
    if (b[9] !== REMARK_VERSION) return { ok: false, error: `unsupported remark version ${b[9]}` };
    const action = ACTION_NAME[b[10]];
    if (!action) return { ok: false, error: `unknown action ${b[10]}` };
    if (b.length !== REMARK_LEN[action]) return { ok: false, error: `a ${action} remark is ${REMARK_LEN[action]} bytes, got ${b.length}` };
    let o = 11;
    const take = (n) => { const x = b.subarray(o, o + n); o += n; return x; };
    const remark = {
      action,
      genesis: toHex(take(32)),
      evm_chain_id: take(8).readBigUInt64BE().toString(),
      contract: toHex(take(20)),
      evm_address: toHex(take(20)),
      nonce: take(8).readBigUInt64BE().toString(),
    };
    if (action === "pledge") remark.note_id = toHex(take(32));
    return { ok: true, remark };
  } catch (e) { return { ok: false, error: e.message }; }
}

/** The call bytes of system.remark / remark_with_event carrying `payload`. */
export function encodeRemarkCall(payload, callIndex = 7) {
  if (!REMARK_CALLS[callIndex]) throw new RangeError("callIndex must be 0 (remark) or 7 (remark_with_event)");
  return Buffer.concat([Buffer.from([0x00, callIndex]), encodeCompact(payload.length), Buffer.from(payload)]);
}

/**
 * Reads a SCALE-encoded signed v4 extrinsic as returned in a block body
 * (compact length prefix, 0x84, MultiAddress::Id signer, MultiSignature, extra,
 * call) and says who signed it and whether its call is a remark carrying a
 * claim payload. The call is the tail of the extrinsic, so it is matched from
 * the end; the signed extensions in between are not interpreted.
 * Returns { ok: true, signer, call, payload, signature_scheme } or { ok: false, error }.
 */
export function readClaimExtrinsic(extrinsic) {
  try {
    const b = Buffer.from(extrinsic);
    const len = decodeCompact(b, 0);
    if (len.len + len.value !== b.length) return { ok: false, error: "extrinsic length prefix does not match its size" };
    const body = b.subarray(len.len);
    if (body[0] !== 0x84) return { ok: false, error: `only signed v4 extrinsics prove control of an account (version byte 0x${(body[0] ?? 0).toString(16)})` };
    if (body[1] !== 0x00) return { ok: false, error: "signer is not a MultiAddress::Id" };
    const signer = toHex(body.subarray(2, 34));
    const scheme = { 0: "ed25519", 1: "sr25519", 2: "ecdsa" }[body[34]];
    if (!scheme) return { ok: false, error: `unknown signature scheme byte ${body[34]}` };
    const sigLen = body[34] === 2 ? 65 : 64;
    const earliestCall = 35 + sigLen + 4; // era, nonce, tip, metadata-hash mode: at least one byte each
    // Try each remark call; the payload length is fixed by its action, so scan the two possible sizes.
    for (const callIndex of [7, 0]) {
      for (const n of [REMARK_LEN.bind, REMARK_LEN.pledge]) {
        const lenEnc = encodeCompact(n);
        const tail = 2 + lenEnc.length + n;
        const start = body.length - tail;
        if (start < earliestCall) continue;
        if (body[start] !== 0x00 || body[start + 1] !== callIndex) continue;
        if (!body.subarray(start + 2, start + 2 + lenEnc.length).equals(lenEnc)) continue;
        const payload = body.subarray(start + 2 + lenEnc.length);
        const parsed = parseClaimRemark(payload);
        if (parsed.ok) return { ok: true, signer, call: REMARK_CALLS[callIndex], payload: toHex(payload), remark: parsed.remark, signature_scheme: scheme };
      }
    }
    return { ok: false, error: "the extrinsic does not end in a system.remark / remark_with_event call with a FLOPCLAIM payload" };
  } catch (e) { return { ok: false, error: e.message }; }
}

/**
 * Block-dated order of verified remarks: by (block number, extrinsic index).
 * Input order never matters. The same extrinsic twice (same block hash and
 * index) counts once; two different block hashes at one height cannot both be
 * finalized, so that is a conflict, not an ordering.
 * Returns { ok: true, ordered } or { ok: false, error }.
 */
export function orderRemarks(remarks) {
  const byPos = new Map();
  const byHeight = new Map();
  for (const r of remarks) {
    const h = byHeight.get(r.block_number);
    if (h !== undefined && h !== r.block_hash) return { ok: false, error: `two different blocks at height ${r.block_number}; at most one can be finalized` };
    byHeight.set(r.block_number, r.block_hash);
    byPos.set(`${r.block_hash}/${r.index}`, r);
  }
  const ordered = [...byPos.values()].sort((a, b) => a.block_number - b.block_number || a.index - b.index);
  return { ok: true, ordered };
}

/**
 * Pledge liens in priority order. A note id pledged twice keeps its earliest
 * pledge; later ones are listed as duplicates. Pure and order independent.
 */
export function lienOrder(orderedRemarks) {
  const seen = new Set();
  const liens = [], duplicates = [];
  for (const r of orderedRemarks) {
    if (r.remark.action !== "pledge") continue;
    if (seen.has(r.remark.note_id)) { duplicates.push(r.remark.note_id); continue; }
    seen.add(r.remark.note_id);
    liens.push({ priority: liens.length + 1, note_id: r.remark.note_id, evm_address: r.remark.evm_address, contract: r.remark.contract, evm_chain_id: r.remark.evm_chain_id, nonce: r.remark.nonce, block_number: r.block_number, block_hash: r.block_hash, index: r.index });
  }
  return { liens, duplicates };
}

/**
 * The effective binding at a block height: the latest bind at or before it
 * (a later bind replaces an earlier one only from its own block on, so a note
 * already pledged keeps the binding it was pledged under). Pure.
 */
export function bindingAt(orderedRemarks, blockNumber) {
  let cur = null;
  for (const r of orderedRemarks) {
    if (r.remark.action !== "bind" || r.block_number > blockNumber) continue;
    cur = r;
  }
  return cur && { evm_address: cur.remark.evm_address, contract: cur.remark.contract, evm_chain_id: cur.remark.evm_chain_id, nonce: cur.remark.nonce, block_number: cur.block_number, block_hash: cur.block_hash, index: cur.index };
}

/** FLOP Testnet genesis hash (public; read from chain_getBlockHash(0)). The default chain for a remark. */
export const FLOP_TESTNET_GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";

/**
 * Builds a remark for a person (or their wallet) to submit themselves: the
 * payload, the SCALE call data of system.remark_with_event, and how it reads
 * back. Nothing here signs or sends; the earner submits it from their own
 * wallet (Polkadot-JS Apps: Developer > Extrinsics > system > remarkWithEvent,
 * paste the payload hex).
 */
export function buildClaimRemark({ action, evm_address, evm_chain_id, nonce, contract, note_id, genesis = FLOP_TESTNET_GENESIS } = {}) {
  const payload = encodeClaimRemark({ action, genesis, evmChainId: evm_chain_id, contract, evmAddress: evm_address, nonce, noteId: note_id });
  const parsed = parseClaimRemark(payload);
  return {
    action,
    payload_hex: toHex(payload),
    bytes: payload.length,
    call: "system.remark_with_event",
    call_data_hex: toHex(encodeRemarkCall(payload, 7)),
    remark: parsed.remark,
    how_to_use: "Submit payload_hex as the argument of system.remark_with_event (or system.remark) from the FLOP account that owns the claim, using your own wallet. A finalized, included extrinsic from that account is the proof; it does not have to succeed. Then give its block and extrinsic index to prove_claim_basis as a remark hint (\"<block>:<index>\"). This tool never signs, sends or holds a key.",
  };
}
