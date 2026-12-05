// Substrate storage-proof verification (sp-trie, base-16 Patricia–Merkle trie,
// LayoutV0 and LayoutV1 node codec) with no dependencies.
//
// A proof is the unordered set of encoded trie nodes returned by
// `state_getReadProof`. Nodes are indexed by blake2_256(node), so their order
// and any duplicates or extra nodes never change the result. A lookup walks
// from the state root by key nibbles and ends in exactly one of:
//   { found: true,  value }   the key is in the trie with this value
//   { found: false }          the proof shows the key is absent
//   throws ProofError         a node the walk needs is missing or malformed
// A missing node is never read as "absent".
import { Buffer } from "node:buffer";
import { blake2_256, fromHex, toHex } from "./hashing.mjs";

export class ProofError extends Error {
  constructor(message, code = "bad_proof") { super(message); this.name = "ProofError"; this.code = code; }
}

export const LIMITS = { maxNodes: 4096, maxNodeBytes: 1 << 20, maxProofBytes: 16 << 20, maxDepth: 130 };

/* --------------------------------- SCALE --------------------------------- */
export function decodeCompact(buf, off = 0) {
  if (off >= buf.length) throw new ProofError("compact: out of bounds", "malformed_node");
  const b0 = buf[off];
  const mode = b0 & 3;
  if (mode === 0) return { value: b0 >> 2, len: 1 };
  if (mode === 1) { need(buf, off, 2); return { value: buf.readUInt16LE(off) >> 2, len: 2 }; }
  if (mode === 2) { need(buf, off, 4); return { value: buf.readUInt32LE(off) >>> 2, len: 4 }; }
  const n = (b0 >> 2) + 4;
  need(buf, off, 1 + n);
  let v = 0n;
  for (let i = n; i >= 1; i--) v = (v << 8n) | BigInt(buf[off + i]);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new ProofError("compact: too large", "malformed_node");
  return { value: Number(v), len: 1 + n };
}
export function encodeCompact(n) {
  const v = BigInt(n);
  if (v < 0n) throw new RangeError("compact: negative");
  if (v < 1n << 6n) return Buffer.from([Number(v << 2n)]);
  if (v < 1n << 14n) { const b = Buffer.alloc(2); b.writeUInt16LE(Number((v << 2n) | 1n)); return b; }
  if (v < 1n << 30n) { const b = Buffer.alloc(4); b.writeUInt32LE(Number((v << 2n) | 2n)); return b; }
  const bytes = [];
  for (let x = v; x > 0n; x >>= 8n) bytes.push(Number(x & 0xffn));
  return Buffer.from([((bytes.length - 4) << 2) | 3, ...bytes]);
}
function need(buf, off, n) {
  if (off + n > buf.length) throw new ProofError("node truncated", "malformed_node");
}

/* ------------------------------- node codec ------------------------------ */
// Header byte (sp-trie node_header.rs):
//   0x00                      empty
//   01xx_xxxx  leaf           (6-bit nibble count)
//   10xx_xxxx  branch, no value
//   11xx_xxxx  branch + value
//   001x_xxxx  leaf, hashed value        (state version 1)
//   0001_xxxx  branch, hashed value      (state version 1)
function sizeFrom(first, buf, st, bits) {
  const max = 255 >> bits;
  let n = first & max;
  if (n < max) return n;
  n -= 1;
  for (;;) {
    need(buf, st.off, 1);
    const b = buf[st.off++];
    if (b < 255) return n + b + 1;
    n += 255;
    if (n > 65535) throw new ProofError("partial key too long", "malformed_node");
  }
}

/** Decodes one encoded trie node. Throws ProofError on any malformed input. */
export function decodeNode(buf) {
  if (buf.length === 0) throw new ProofError("empty node encoding", "malformed_node");
  const first = buf[0];
  const st = { off: 1 };
  if (first === 0x00) {
    if (buf.length !== 1) throw new ProofError("trailing bytes after empty node", "malformed_node");
    return { type: "empty" };
  }
  let type, hashedValue = false, hasValue = false, nibbles;
  const top2 = first & 0xc0;
  if (top2 === 0x40) { type = "leaf"; hasValue = true; nibbles = sizeFrom(first, buf, st, 2); }
  else if (top2 === 0x80) { type = "branch"; nibbles = sizeFrom(first, buf, st, 2); }
  else if (top2 === 0xc0) { type = "branch"; hasValue = true; nibbles = sizeFrom(first, buf, st, 2); }
  else if ((first & 0xe0) === 0x20) { type = "leaf"; hasValue = true; hashedValue = true; nibbles = sizeFrom(first, buf, st, 3); }
  else if ((first & 0xf0) === 0x10) { type = "branch"; hasValue = true; hashedValue = true; nibbles = sizeFrom(first, buf, st, 4); }
  else throw new ProofError(`unknown node header 0x${first.toString(16)}`, "malformed_node");

  const pkBytes = (nibbles + 1) >> 1;
  need(buf, st.off, pkBytes);
  const pk = buf.subarray(st.off, st.off + pkBytes);
  st.off += pkBytes;
  const partial = [];
  for (let i = 0; i < pkBytes; i++) partial.push(pk[i] >> 4, pk[i] & 0x0f);
  if (nibbles % 2 === 1) {
    if (partial[0] !== 0) throw new ProofError("non-zero partial key padding", "malformed_node");
    partial.shift();
  }

  let bitmap = 0;
  if (type === "branch") {
    need(buf, st.off, 2);
    bitmap = buf.readUInt16LE(st.off);
    st.off += 2;
  }
  let value;
  if (hasValue) {
    if (hashedValue) {
      need(buf, st.off, 32);
      value = { hash: Buffer.from(buf.subarray(st.off, st.off + 32)) };
      st.off += 32;
    } else {
      const c = decodeCompact(buf, st.off);
      st.off += c.len;
      need(buf, st.off, c.value);
      value = { inline: Buffer.from(buf.subarray(st.off, st.off + c.value)) };
      st.off += c.value;
    }
  }
  const children = new Array(16).fill(null);
  if (type === "branch") {
    if (bitmap === 0 && !hasValue) throw new ProofError("branch with no children and no value", "malformed_node");
    for (let i = 0; i < 16; i++) {
      if (!(bitmap & (1 << i))) continue;
      const c = decodeCompact(buf, st.off);
      st.off += c.len;
      need(buf, st.off, c.value);
      const ref = Buffer.from(buf.subarray(st.off, st.off + c.value));
      st.off += c.value;
      if (c.value === 32) children[i] = { hash: ref };
      else if (c.value < 32) children[i] = { inline: ref };
      else throw new ProofError("child reference longer than a hash", "malformed_node");
    }
  }
  if (st.off !== buf.length) throw new ProofError("trailing bytes after node", "malformed_node");
  return { type, partial, value, children };
}

/* --------------------------------- lookup -------------------------------- */
export function keyNibbles(key) {
  const out = [];
  for (const b of key) out.push(b >> 4, b & 0x0f);
  return out;
}

/** Builds the hash → node map from a proof (array of hex strings). Order and duplicates do not matter. */
export function proofDb(proof, { skipOversize = false } = {}) {
  if (!Array.isArray(proof)) throw new ProofError("proof must be an array of hex nodes");
  if (proof.length > LIMITS.maxNodes) throw new ProofError("proof has too many nodes");
  const db = new Map();
  let total = 0;
  for (const n of proof) {
    let b;
    try { b = fromHex(n); } catch { throw new ProofError("proof node is not hex"); }
    // skipOversize (the :code read, 0.12.0): a hashed value larger than a node (the runtime
    // wasm, about 2.6 MB on FLOP Testnet) is never needed to read the value's hash from its
    // leaf, so it is dropped here instead of failing the whole proof.
    // Skipped bytes still count toward the proof budget, so a citation cannot smuggle in unbounded junk.
    if (b.length > LIMITS.maxNodeBytes) { if (skipOversize) { total += b.length; if (total > LIMITS.maxProofBytes) throw new ProofError("proof too large"); continue; } throw new ProofError("proof node too large"); }
    total += b.length;
    if (total > LIMITS.maxProofBytes) throw new ProofError("proof too large");
    db.set(toHex(blake2_256(b)), b);
  }
  return db;
}

function walk(root, key, db) {
  const rootHex = typeof root === "string" ? root.toLowerCase() : toHex(root);
  const getNode = (hashHex, what) => {
    const n = db.get(hashHex);
    if (!n) throw new ProofError(`${what} ${hashHex} is not in the proof`, "incomplete_proof");
    return n;
  };
  let rem = keyNibbles(key instanceof Uint8Array ? key : fromHex(key));
  let enc = getNode(rootHex, "root node");
  for (let depth = 0; depth < LIMITS.maxDepth; depth++) {
    const node = decodeNode(enc);
    if (node.type === "empty") return { found: false, getNode };
    const p = node.partial;
    if (node.type === "leaf") {
      if (p.length !== rem.length || p.some((x, i) => x !== rem[i])) return { found: false, getNode };
      return { found: true, nodeValue: node.value, getNode };
    }
    if (rem.length < p.length || p.some((x, i) => x !== rem[i])) return { found: false, getNode };
    rem = rem.slice(p.length);
    if (rem.length === 0) return node.value ? { found: true, nodeValue: node.value, getNode } : { found: false, getNode };
    const child = node.children[rem[0]];
    if (!child) return { found: false, getNode };
    rem = rem.slice(1);
    enc = child.hash ? getNode(toHex(child.hash), "trie node") : child.inline;
  }
  throw new ProofError("trie walk too deep", "malformed_node");
}

/**
 * Looks `key` up under `root` using only the nodes in `db`.
 * Returns { found, value } or throws ProofError (code "incomplete_proof") when
 * a node it needs is not in the proof.
 */
export function lookup(root, key, db) {
  const w = walk(root, key, db);
  return w.found ? { found: true, value: resolveValue(w.nodeValue, w.getNode) } : { found: false, value: null };
}

/**
 * Like lookup, but returns blake2_256(value) without needing the value itself.
 * In state version 1 a value over 32 bytes sits in the trie as a hashed value, so
 * the leaf already carries the hash (the :code read relies on this: the leaf is
 * about 40 bytes, the value megabytes). An inline value is hashed here. Returns
 * { found, hash (0x hex, or null), hashed (true when read from a hashed-value leaf) }.
 */
export function lookupValueHash(root, key, db) {
  const w = walk(root, key, db);
  if (!w.found) return { found: false, hash: null, hashed: false };
  if (w.nodeValue.hash) return { found: true, hash: toHex(w.nodeValue.hash), hashed: true };
  return { found: true, hash: toHex(blake2_256(w.nodeValue.inline)), hashed: false };
}

function resolveValue(v, getNode) {
  if (v.inline) return v.inline;
  return getNode(toHex(v.hash), "hashed value");
}
