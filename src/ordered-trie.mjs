// Ordered trie roots and inclusion proofs for block bodies.
//
// A block header commits to its extrinsics with `extrinsics_root`: the root of
// a base-16 Patricia-Merkle trie whose keys are the SCALE compact index of each
// extrinsic (0, 1, 2, ...) and whose values are the encoded extrinsics
// (sp_trie::ordered_trie_root). state_getReadProof cannot prove these (they are
// not in storage), so this module rebuilds the trie from a block body, checks it
// reproduces the header's root, and emits the nodes on the path to one
// extrinsic. src/trie.mjs `lookup()` then verifies that proof against the root
// with no more trust than a storage proof.
//
// Pure functions: no network, no keys. Node layout is the same codec trie.mjs
// decodes (LayoutV0: values always inline; LayoutV1: values of 33 bytes or more
// are stored by hash). Which layout a runtime uses for extrinsics_root is not
// in the header, so `findExtrinsicsLayout` tries both and reports the one that
// reproduces the root; either match binds the body to the header.
import { Buffer } from "node:buffer";
import { blake2_256, fromHex, toHex } from "./hashing.mjs";
import { encodeCompact, keyNibbles, proofDb, lookup, ProofError } from "./trie.mjs";

export const MAX_EXTRINSICS = 4096;
export const MAX_BODY_BYTES = 8 << 20;

function sizeHeader(prefix, bits, n) {
  const max = 255 >> bits;
  if (n < max) return Buffer.from([prefix | n]);
  const out = [prefix | max];
  let rem = n - max;
  while (rem >= 255) { out.push(255); rem -= 255; }
  out.push(rem);
  return Buffer.from(out);
}
function packNibbles(nibs) {
  const out = [];
  let i = 0;
  if (nibs.length % 2 === 1) { out.push(nibs[0]); i = 1; }
  for (; i < nibs.length; i += 2) out.push((nibs[i] << 4) | nibs[i + 1]);
  return Buffer.from(out);
}

/**
 * Builds the ordered trie over `values` (Buffers) for LayoutV0 (`version` 0) or
 * LayoutV1 (`version` 1). Returns { root, nodes } where `nodes` maps every
 * hash-referenced node (and each hashed value) to its encoding, and `path(i)`
 * returns the proof nodes (hex) for extrinsic index i: the root, every
 * hash-referenced node on the way down, and a hashed value if there is one.
 */
export function orderedTrie(values, version = 0) {
  if (!Array.isArray(values)) throw new TypeError("values must be an array");
  if (values.length > MAX_EXTRINSICS) throw new RangeError(`more than ${MAX_EXTRINSICS} extrinsics`);
  if (version !== 0 && version !== 1) throw new RangeError("version must be 0 or 1");
  const nodes = new Map(); // hex hash -> Buffer
  const put = (buf) => { const h = toHex(blake2_256(buf)); nodes.set(h, buf); return h; };
  const items = values.map((v, i) => ({ index: i, nibs: keyNibbles(encodeCompact(i)), value: Buffer.from(v) }));
  if (items.length === 0) return { root: toHex(blake2_256(Buffer.from([0x00]))), nodes: new Map([[toHex(blake2_256(Buffer.from([0x00]))), Buffer.from([0x00])]]), path: () => { throw new RangeError("empty body"); } };

  const hashedValue = (v) => version === 1 && v.length >= 33;
  const valueBytes = (v) => (hashedValue(v) ? fromHex(put(v)) : Buffer.concat([encodeCompact(v.length), v]));
  // refs[index path] bookkeeping for proofs: node encoding -> children list
  const meta = new Map(); // encoding hex hash -> { hashedValue?: hex }

  function build(list, depth) {
    if (list.length === 1) {
      const it = list[0];
      const p = it.nibs.slice(depth);
      const hv = hashedValue(it.value);
      const enc = Buffer.concat([hv ? sizeHeader(0x20, 3, p.length) : sizeHeader(0x40, 2, p.length), packNibbles(p), valueBytes(it.value)]);
      return { enc, leafIndex: it.index, hv: hv ? toHex(blake2_256(it.value)) : null };
    }
    let common = 0;
    for (;;) {
      const n = list[0].nibs[depth + common];
      if (n === undefined || !list.every((x) => x.nibs[depth + common] === n)) break;
      common++;
    }
    const d2 = depth + common;
    const here = list.filter((x) => x.nibs.length === d2);
    if (here.length > 1) throw new Error("duplicate key");
    const groups = Array.from({ length: 16 }, () => []);
    for (const x of list) if (x.nibs.length > d2) groups[x.nibs[d2]].push(x);
    let bitmap = 0;
    const kids = [];
    const kidInfo = [];
    groups.forEach((g, i) => {
      if (!g.length) return;
      bitmap |= 1 << i;
      const child = build(g, d2 + 1);
      const ref = child.enc.length < 32
        ? Buffer.concat([encodeCompact(child.enc.length), child.enc])
        : Buffer.concat([encodeCompact(32), fromHex(put(child.enc))]);
      kids.push(ref);
      kidInfo.push({ nibble: i, child, hashed: child.enc.length >= 32 });
    });
    const bm = Buffer.alloc(2); bm.writeUInt16LE(bitmap);
    const p = list[0].nibs.slice(depth, d2);
    let head, val = Buffer.alloc(0);
    if (here.length) {
      const hv = hashedValue(here[0].value);
      head = hv ? sizeHeader(0x10, 4, p.length) : sizeHeader(0xc0, 2, p.length);
      val = valueBytes(here[0].value);
    } else head = sizeHeader(0x80, 2, p.length);
    return { enc: Buffer.concat([head, packNibbles(p), bm, val, ...kids]), kids: kidInfo, branchPrefixLen: d2 - depth };
  }

  const top = build(items, 0);
  const root = put(top.enc);

  /** Proof nodes (hex-encoded trie nodes, sorted by hash) for extrinsic `index`. */
  function path(index) {
    if (!Number.isInteger(index) || index < 0 || index >= values.length) throw new RangeError("extrinsic index out of range");
    const keyN = keyNibbles(encodeCompact(index));
    const out = new Set([root]);
    const addHashed = (v) => { if (hashedValue(v)) out.add(toHex(blake2_256(v))); };
    // Walk the same recursion again, following only the path.
    let node = top, depth = 0;
    for (;;) {
      if (!node.kids) { addHashed(values[index]); break; }
      const d2 = depth + node.branchPrefixLen;
      if (keyN.length === d2) { addHashed(values[index]); break; }
      const k = node.kids.find((x) => x.nibble === keyN[d2]);
      if (!k) throw new Error("index not in trie");
      if (k.hashed) out.add(toHex(blake2_256(k.child.enc)));
      node = k.child; depth = d2 + 1;
    }
    return [...out].sort().map((h) => toHex(nodes.get(h)));
  }
  const toHexMap = new Map([...nodes].map(([h, b]) => [h, b]));
  return { root, nodes: toHexMap, path };
}

/** Which layout (0 or 1) reproduces `extrinsicsRoot` from these extrinsics, or null. */
export function findExtrinsicsLayout(extrinsics, extrinsicsRoot) {
  for (const version of [0, 1]) {
    const t = orderedTrie(extrinsics, version);
    if (t.root === String(extrinsicsRoot).toLowerCase()) return { version, trie: t };
  }
  return null;
}

/** Hex string list -> Buffers, with size limits. */
export function bodyBuffers(hexList) {
  if (!Array.isArray(hexList)) throw new TypeError("extrinsics must be an array of hex strings");
  if (hexList.length > MAX_EXTRINSICS) throw new RangeError(`more than ${MAX_EXTRINSICS} extrinsics`);
  let total = 0;
  return hexList.map((h) => { const b = fromHex(String(h)); total += b.length; if (total > MAX_BODY_BYTES) throw new RangeError("block body too large"); return b; });
}

/**
 * Checks that `extrinsicHex` is the extrinsic at `index` of the block whose
 * header has `extrinsicsRoot`, using only the proof nodes. Returns
 * { ok: true } or { ok: false, error }.
 */
export function verifyExtrinsicInclusion({ extrinsicsRoot, index, extrinsicHex, proof }) {
  try {
    if (!Number.isInteger(index) || index < 0 || index >= MAX_EXTRINSICS) return { ok: false, error: "index out of range" };
    const db = proofDb(proof);
    const r = lookup(extrinsicsRoot, encodeCompact(index), db);
    if (!r.found) return { ok: false, error: "the proof shows no extrinsic at that index" };
    if (toHex(r.value) !== String(extrinsicHex).toLowerCase()) return { ok: false, error: "the proven extrinsic differs from the one cited" };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof ProofError ? `${e.code}: ${e.message}` : e.message };
  }
}
