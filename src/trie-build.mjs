// A Substrate trie builder (sp-trie LayoutV1 node codec). It encodes exactly
// what trie.mjs decodes: leaf / branch headers with size escapes, odd-nibble
// padding, inline values under 33 bytes and hashed values from 33 bytes, and
// child references inlined under 32 bytes.
//
// 0.13.0 uses it for one thing outside tests: recomputing a chain spec's
// genesis state root from its raw `genesis.raw.top` storage, so the spec can be
// bound to the chain's block-zero hash (chain-spec.mjs). Tests use it to build
// synthetic state.
import { Buffer } from "node:buffer";
import { blake2_256, fromHex, toHex } from "./hashing.mjs";
import { encodeCompact, keyNibbles } from "./trie.mjs";

/** Root of the empty trie (LayoutV1): blake2_256 of the single byte 0x00. */
export const EMPTY_TRIE_ROOT = toHex(blake2_256(Buffer.from([0])));

function header(type, n) {
  // type: leaf | branch | branchValue | leafHashed | branchHashed
  const [prefix, bits] = { leaf: [0x40, 2], branch: [0x80, 2], branchValue: [0xc0, 2], leafHashed: [0x20, 3], branchHashed: [0x10, 4] }[type];
  const max = 255 >> bits;
  if (n < max) return Buffer.from([prefix | n]);
  const out = [prefix | max];
  let rem = n - max;
  while (rem >= 255) { out.push(255); rem -= 255; }
  out.push(rem);
  return Buffer.from(out);
}
function partialBytes(nibs) {
  const out = [];
  let i = 0;
  if (nibs.length % 2 === 1) { out.push(nibs[0]); i = 1; }
  for (; i < nibs.length; i += 2) out.push((nibs[i] << 4) | nibs[i + 1]);
  return Buffer.from(out);
}

/** Builds a trie from [[keyHex, valueBuffer], ...]. Returns { root, nodes } (nodes: every encoded node and hashed value, hex). */
export function buildTrie(entries) {
  if (!entries.length) return { root: EMPTY_TRIE_ROOT, nodes: [] };
  const nodes = new Map();
  const put = (buf) => { const h = toHex(blake2_256(buf)); nodes.set(h, toHex(buf)); return h; };
  const valuePart = (v) => (v.length >= 33 ? { hashed: true, bytes: fromHex(put(v)) } : { hashed: false, bytes: Buffer.concat([encodeCompact(v.length), v]) });
  const list = entries.map(([k, v]) => ({ nibs: keyNibbles(fromHex(k)), value: Buffer.from(v) }));

  function build(items, depth) {
    if (items.length === 1) {
      const it = items[0];
      const p = it.nibs.slice(depth);
      const v = valuePart(it.value);
      return Buffer.concat([header(v.hashed ? "leafHashed" : "leaf", p.length), partialBytes(p), v.bytes]);
    }
    let common = 0;
    for (;;) {
      const n = items[0].nibs[depth + common];
      if (n === undefined || !items.every((x) => x.nibs[depth + common] === n)) break;
      common++;
    }
    const d2 = depth + common;
    const here = items.filter((x) => x.nibs.length === d2);
    if (here.length > 1) throw new Error("duplicate key");
    const groups = Array.from({ length: 16 }, () => []);
    for (const x of items) if (x.nibs.length > d2) groups[x.nibs[d2]].push(x);
    let bitmap = 0;
    const kids = [];
    groups.forEach((g, i) => {
      if (!g.length) return;
      bitmap |= 1 << i;
      const enc = build(g, d2 + 1);
      kids.push(enc.length < 32 ? Buffer.concat([encodeCompact(enc.length), enc]) : Buffer.concat([encodeCompact(32), fromHex(put(enc))]));
    });
    const v = here.length ? valuePart(here[0].value) : null;
    const type = !v ? "branch" : v.hashed ? "branchHashed" : "branchValue";
    const bm = Buffer.alloc(2); bm.writeUInt16LE(bitmap);
    return Buffer.concat([header(type, common), partialBytes(items[0].nibs.slice(depth, d2)), bm, ...(v ? [v.bytes] : []), ...kids]);
  }
  const root = put(build(list, 0));
  return { root, nodes: [...nodes.values()].sort() };
}
