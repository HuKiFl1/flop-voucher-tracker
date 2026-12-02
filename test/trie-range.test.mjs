// Merkle range proofs (0.10.0): completeness, absence over a range, and that a
// missing node is never read as "nothing there".
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { buildTrie } from "./helpers/synthetic-trie.mjs";
import { minimalProof } from "./helpers/minimal-proof.mjs";
import { verifyRange, rangeProofKeys, prefixEnd, normalizeRange, spanOverlaps, RANGE_LIMITS } from "../src/trie-range.mjs";
import { ProofError } from "../src/trie.mjs";

const sha = (s) => createHash("sha256").update(String(s)).digest();
const hex = (b) => "0x" + Buffer.from(b).toString("hex");
// Deterministic pseudo-random keys with shared prefixes, mixed value sizes (inline and hashed).
function makeEntries(n, seed = "s", prefixes = ["aa", "ab", "ac00", "ff"]) {
  const out = new Map();
  for (let i = 0; i < n; i++) {
    const r = sha(`${seed}-${i}`);
    const p = prefixes[r[0] % prefixes.length];
    const k = "0x" + p + r.subarray(1, 1 + (r[1] % 6) + 1).toString("hex");
    out.set(k, Buffer.alloc((r[2] % 3 === 0) ? 40 : (r[2] % 20) + 1, r[3]));
  }
  return [...out.entries()];
}
const brute = (entries, start, end) => entries
  .filter(([k]) => Buffer.compare(Buffer.from(k.slice(2), "hex"), Buffer.from(start.slice(2), "hex")) >= 0 && (end == null || Buffer.compare(Buffer.from(k.slice(2), "hex"), Buffer.from(end.slice(2), "hex")) < 0))
  .map(([k, v]) => [k, hex(v)]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
function prove(entries, range) {
  const t = buildTrie(entries);
  const { start, end } = normalizeRange(range);
  const listed = brute(entries, start, end).map(([k]) => k);
  return { t, proof: minimalProof(t.root, rangeProofKeys(range, listed), t.nodes), expect: brute(entries, start, end) };
}
const got = (r) => r.entries.map((e) => [e.key, hex(e.value)]);

test("prefixEnd and normalizeRange", () => {
  assert.equal(prefixEnd("0xab"), "0xac");
  assert.equal(prefixEnd("0xabff"), "0xac");
  assert.equal(prefixEnd("0xffff"), null);
  assert.deepEqual(normalizeRange({ prefix: "0xAB" }), { start: "0xab", end: "0xac", prefix: "0xab" });
  assert.throws(() => normalizeRange({ start: "0x02", end: "0x01" }), /below its end/);
  assert.throws(() => normalizeRange({ prefix: "zz" }), /hex/);
});

test("spanOverlaps: straddling, inside, outside", () => {
  const S = [0xa, 0xb], E = [0xa, 0xc];
  assert.equal(spanOverlaps([0xa], S, E), true);
  assert.equal(spanOverlaps([0xa, 0xb, 3], S, E), true);
  assert.equal(spanOverlaps([0xa, 0xa], S, E), false);
  assert.equal(spanOverlaps([0xa, 0xc], S, E), false);
  assert.equal(spanOverlaps([0xa, 0xc, 0], S, E), false);
  assert.equal(spanOverlaps([0xb], S, null), true);
});

test("a prefix range returns exactly the keys under the prefix, from a minimal proof", () => {
  const entries = makeEntries(120);
  for (const prefix of ["0xaa", "0xab", "0xac00", "0xff", "0xac"]) {
    const { t, proof, expect } = prove(entries, { prefix });
    assert.ok(expect.length > 0, prefix);
    assert.deepEqual(got(verifyRange(t.root, { prefix }, proof)), expect, prefix);
    assert.ok(proof.length < t.nodes.length, "the proof is smaller than the state");
  }
});

test("an empty range is proven empty (absence over the range, not a missing read)", () => {
  const entries = makeEntries(120);
  for (const range of [{ prefix: "0x10" }, { prefix: "0xab00ff00" }, { start: "0xad", end: "0xfe" }, { prefix: "0xac01" }]) {
    const { t, proof, expect } = prove(entries, range);
    assert.deepEqual(expect, [], JSON.stringify(range));
    assert.deepEqual(verifyRange(t.root, range, proof).entries, [], JSON.stringify(range));
  }
});

test("arbitrary [start, end) ranges match a brute-force scan", () => {
  const entries = makeEntries(200, "r");
  const keys = entries.map(([k]) => k).sort();
  for (let i = 0; i < 40; i++) {
    const a = keys[(i * 7) % keys.length], b = keys[(i * 13 + 5) % keys.length];
    if (a === b) continue;
    const [start, end] = a < b ? [a, b] : [b, a];
    const { t, proof, expect } = prove(entries, { start, end });
    assert.deepEqual(got(verifyRange(t.root, { start, end }, proof)), expect);
    // Boundary keys that are not themselves stored.
    const s2 = start + "00", e2 = end.slice(0, -2);
    if (s2 < e2) { const p2 = prove(entries, { start: s2, end: e2 }); assert.deepEqual(got(verifyRange(p2.t.root, { start: s2, end: e2 }, p2.proof)), p2.expect); }
  }
});

test("dropping any proof node never yields a smaller answer: it throws incomplete_proof or the answer is unchanged", () => {
  const entries = makeEntries(80, "d");
  for (const range of [{ prefix: "0xab" }, { prefix: "0x10" }, { start: "0xaa", end: "0xac00" }]) {
    const { t, proof, expect } = prove(entries, range);
    let threw = 0;
    for (let i = 0; i < proof.length; i++) {
      const cut = proof.filter((_, j) => j !== i);
      try {
        assert.deepEqual(got(verifyRange(t.root, range, cut)), expect);
      } catch (e) {
        if (!(e instanceof ProofError)) throw e;
        assert.equal(e.code, "incomplete_proof"); threw++;
      }
    }
    assert.ok(threw > 0, "some nodes are load-bearing");
  }
});

test("a proof for one key only does not prove the range (unqueried slots are refused, not read as empty)", () => {
  const entries = makeEntries(120);
  const t = buildTrie(entries);
  const inRange = brute(entries, "0xab", "0xac");
  const proof = minimalProof(t.root, [inRange[0][0]], t.nodes);
  if (inRange.length > 1) assert.throws(() => verifyRange(t.root, { prefix: "0xab" }, proof), (e) => e.code === "incomplete_proof");
});

test("order and duplicates of proof nodes do not matter; extra nodes are ignored", () => {
  const entries = makeEntries(60, "o");
  const { t, proof, expect } = prove(entries, { prefix: "0xaa" });
  const shuffled = [...proof].reverse().concat(proof.slice(0, 3)).concat(t.nodes.slice(0, 5));
  assert.deepEqual(got(verifyRange(t.root, { prefix: "0xaa" }, shuffled)), expect);
});

test("wrong root and too many entries are refused", () => {
  const entries = makeEntries(60, "w");
  const { proof } = prove(entries, { prefix: "0xaa" });
  assert.throws(() => verifyRange("0x" + "11".repeat(32), { prefix: "0xaa" }, proof), (e) => e.code === "incomplete_proof");
  const big = makeEntries(400, "big", ["aa"]);
  const p = prove(big, { prefix: "0xaa" });
  assert.throws(() => verifyRange(p.t.root, { prefix: "0xaa" }, p.proof), (e) => e.code === "range_too_large");
  assert.equal(verifyRange(p.t.root, { prefix: "0xaa" }, p.proof, { maxEntries: 1000 }).entries.length, p.expect.length);
  assert.equal(RANGE_LIMITS.maxEntries, 256);
});

test("a forged value under the same key changes the root, so the old root refuses it", () => {
  const entries = makeEntries(50, "f");
  const { t, proof } = prove(entries, { prefix: "0xab" });
  const forged = entries.map(([k, v], i) => (i === 0 ? [k, Buffer.from("forged")] : [k, v]));
  const t2 = buildTrie(forged);
  const p2 = minimalProof(t2.root, rangeProofKeys({ prefix: "0xab" }, brute(forged, "0xab", "0xac").map(([k]) => k)), t2.nodes);
  assert.notEqual(t.root, t2.root);
  // Nodes from the forged trie cannot satisfy the honest root unless they are identical.
  try { const r = verifyRange(t.root, { prefix: "0xab" }, p2); assert.deepEqual(got(r), brute(entries, "0xab", "0xac")); }
  catch (e) { assert.equal(e.code, "incomplete_proof"); }
  void proof;
});
