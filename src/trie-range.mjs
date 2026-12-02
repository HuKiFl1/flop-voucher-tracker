// Merkle range proofs over the Substrate state trie (0.10.0).
//
// A point lookup (trie.mjs) proves one key's value or its absence. A range
// proof proves the COMPLETE set of keys in [start, end) under a state root:
// every key in the range with its value, and that no other key exists there.
// An empty answer is therefore a proof of absence over the whole range, not
// "nobody asked about that slot".
//
// How it works: the verifier walks the trie from the root and enters every
// subtree whose key span overlaps [start, end). Each node it enters must be in
// the proof, or the walk throws ProofError("incomplete_proof"). A missing node
// is never read as "nothing there". The prover gets exactly those nodes from
// one state_getReadProof over [start, end, ...every key in the range]: the two
// boundary lookups cover the subtrees that straddle a boundary, and every
// subtree strictly inside the range holds only in-range keys, whose own
// lookups cover it (every node of a trie has a value somewhere below it).
//
// Pure functions only: no network, no keys.
import { Buffer } from "node:buffer";
import { decodeNode, proofDb, ProofError, keyNibbles } from "./trie.mjs";
import { fromHex, toHex } from "./hashing.mjs";

export const RANGE_LIMITS = Object.freeze({ maxEntries: 256, maxKeyBytes: 256 });
const HEX_RE = /^0x([0-9a-f]{2})*$/;

function keyBytes(k, what) {
  const s = String(k ?? "").toLowerCase();
  if (!HEX_RE.test(s)) throw new TypeError(`${what} must be 0x-prefixed hex bytes`);
  const b = fromHex(s);
  if (b.length > RANGE_LIMITS.maxKeyBytes) throw new TypeError(`${what} is longer than ${RANGE_LIMITS.maxKeyBytes} bytes`);
  return b;
}

/** The first key after every key that starts with `prefix` (hex), or null when there is none (prefix all 0xff). */
export function prefixEnd(prefix) {
  const b = Buffer.from(keyBytes(prefix, "prefix"));
  for (let i = b.length - 1; i >= 0; i--) {
    if (b[i] < 0xff) { const out = Buffer.from(b.subarray(0, i + 1)); out[i] += 1; return toHex(out); }
  }
  return null;
}

/** Normalises { prefix } or { start, end } to { start, end } (end exclusive; null = unbounded). */
export function normalizeRange(range) {
  if (!range || typeof range !== "object") throw new TypeError("range must be { prefix } or { start, end }");
  if (range.prefix != null) {
    const start = toHex(keyBytes(range.prefix, "prefix"));
    return { start, end: prefixEnd(start), prefix: start };
  }
  const start = toHex(keyBytes(range.start ?? "0x", "start"));
  const end = range.end == null ? null : toHex(keyBytes(range.end, "end"));
  if (end != null && Buffer.compare(fromHex(start), fromHex(end)) >= 0) throw new TypeError("range start must be below its end");
  return { start, end };
}

// Lexicographic compare of nibble arrays over their common length only.
function cmpCommon(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}
// Full lexicographic compare (a shorter prefix sorts first).
function cmpKeys(a, b) {
  const c = cmpCommon(a, b);
  return c !== 0 ? c : a.length - b.length;
}

/** Does any key starting with nibble path P fall in [S, E)? */
export function spanOverlaps(P, S, E) {
  if (cmpCommon(P, S) < 0) return false;              // every key under P sorts below S
  if (E) {
    const c = cmpCommon(P, E);
    if (c > 0) return false;                           // every key under P sorts above E
    if (c === 0 && P.length >= E.length) return false; // every key under P starts with E, so is >= E
  }
  return true;
}
const inRange = (K, S, E) => cmpKeys(K, S) >= 0 && (!E || cmpKeys(K, E) < 0);

function nibblesToHex(nibs) {
  const out = Buffer.alloc(nibs.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = (nibs[2 * i] << 4) | nibs[2 * i + 1];
  return toHex(out);
}

/**
 * Every (key, value) in [start, end) under `root`, using only the nodes in `db`
 * (from proofDb). Returns { entries: [{ key, value (Buffer) }] } in key order.
 * Throws ProofError: "incomplete_proof" when a node the walk needs is missing,
 * "range_too_large" over `maxEntries`, "malformed_node" on bad encodings.
 */
export function rangeEntries(root, range, db, { maxEntries = RANGE_LIMITS.maxEntries } = {}) {
  const { start, end } = normalizeRange(range);
  const S = keyNibbles(fromHex(start));
  const E = end == null ? null : keyNibbles(fromHex(end));
  const rootHex = typeof root === "string" ? root.toLowerCase() : toHex(root);
  const getNode = (hashHex, what) => {
    const n = db.get(hashHex);
    if (!n) throw new ProofError(`${what} ${hashHex} is not in the proof`, "incomplete_proof");
    return n;
  };
  const resolve = (v) => (v.inline ? v.inline : getNode(toHex(v.hash), "hashed value"));
  const entries = [];
  let visited = 0;
  const walk = (enc, path, depth) => {
    if (depth > 130) throw new ProofError("trie walk too deep", "malformed_node");
    if (++visited > 65536) throw new ProofError("range walk visits too many nodes", "range_too_large");
    const node = decodeNode(enc);
    if (node.type === "empty") return;
    const full = path.concat(node.partial);
    if (!spanOverlaps(full, S, E)) return;
    if (node.value && full.length % 2 === 0 && inRange(full, S, E)) {
      entries.push({ key: nibblesToHex(full), value: Buffer.from(resolve(node.value)) });
      if (entries.length > maxEntries) throw new ProofError(`range has more than ${maxEntries} entries`, "range_too_large");
    }
    if (node.type !== "branch") return;
    for (let i = 0; i < 16; i++) {
      const c = node.children[i];
      if (!c) continue;
      const cp = full.concat([i]);
      if (!spanOverlaps(cp, S, E)) continue;
      walk(c.hash ? getNode(toHex(c.hash), "trie node") : c.inline, cp, depth + 1);
    }
  };
  walk(getNode(rootHex, "root node"), [], 0);
  return { entries };
}

/** rangeEntries over a raw proof (array of hex nodes). */
export function verifyRange(root, range, proof, opts) {
  return rangeEntries(root, range, proofDb(proof), opts);
}

/** The keys a prover must ask state_getReadProof for, given the keys it listed in the range. */
export function rangeProofKeys(range, listedKeys) {
  const { start, end } = normalizeRange(range);
  return [...new Set([start, ...(end ? [end] : []), ...listedKeys.map((k) => String(k).toLowerCase())])];
}
