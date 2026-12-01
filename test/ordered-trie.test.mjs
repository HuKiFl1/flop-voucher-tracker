// Ordered trie roots and extrinsic inclusion proofs (0.9.0). The builder is
// checked three ways: against a real finalized FLOP Testnet block body (the
// rebuilt root must equal the header's extrinsics_root), against the independent
// test-only trie builder, and by round-tripping every proof through the
// production verifier (src/trie.mjs lookup).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { toHex, fromHex } from "../src/hashing.mjs";
import { encodeCompact } from "../src/trie.mjs";
import { blockFromRpcHeader, headerHash } from "../src/chain-proof.mjs";
import { orderedTrie, findExtrinsicsLayout, bodyBuffers, verifyExtrinsicInclusion, MAX_EXTRINSICS } from "../src/ordered-trie.mjs";
import { buildTrie } from "./helpers/synthetic-trie.mjs";

const LIVE = JSON.parse(readFileSync(new URL("./fixtures/block-body-live.json", import.meta.url), "utf8"));
const vals = (n, f = (i) => 5 + ((i * 37) % 90)) => Array.from({ length: n }, (_, i) => Buffer.alloc(f(i), i + 1));

test("live: a real finalized block body rebuilds the header's extrinsics_root (LayoutV0)", () => {
  const hd = blockFromRpcHeader(LIVE.header);
  assert.equal(headerHash(hd), LIVE.hash);
  const found = findExtrinsicsLayout(bodyBuffers(LIVE.extrinsics), hd.extrinsics_root);
  assert.ok(found, "root must match");
  assert.equal(found.version, 0);
});
test("live: every extrinsic of the real block proves inclusion under the header's root", () => {
  const hd = blockFromRpcHeader(LIVE.header);
  const { trie } = findExtrinsicsLayout(bodyBuffers(LIVE.extrinsics), hd.extrinsics_root);
  for (let i = 0; i < LIVE.extrinsics.length; i++) {
    const r = verifyExtrinsicInclusion({ extrinsicsRoot: hd.extrinsics_root, index: i, extrinsicHex: LIVE.extrinsics[i], proof: trie.path(i) });
    assert.equal(r.ok, true, `index ${i}: ${r.error}`);
  }
});

test("LayoutV1 root equals the independent test builder for 1, 2, 3, 16, 17, 70 and 300 extrinsics (1- and 2-byte keys, inline and hashed values)", () => {
  for (const n of [1, 2, 3, 16, 17, 70, 300]) {
    const v = vals(n, (i) => (i % 3 === 0 ? 40 + (i % 50) : 8 + (i % 20)));
    const ref = buildTrie(v.map((x, i) => [toHex(encodeCompact(i)), x]));
    assert.equal(orderedTrie(v, 1).root, ref.root, `n=${n}`);
  }
});
test("LayoutV0 differs from V1 once a value reaches 33 bytes, and equals it when all are short", () => {
  assert.equal(orderedTrie(vals(5, () => 10), 0).root, orderedTrie(vals(5, () => 10), 1).root);
  assert.notEqual(orderedTrie(vals(5, () => 40), 0).root, orderedTrie(vals(5, () => 40), 1).root);
});
test("every proof verifies for both layouts, with hashed values and 2-byte keys", () => {
  for (const version of [0, 1]) {
    const v = vals(200, (i) => 10 + ((i * 13) % 80));
    const t = orderedTrie(v, version);
    for (const i of [0, 1, 15, 16, 63, 64, 65, 127, 199]) {
      assert.deepEqual(verifyExtrinsicInclusion({ extrinsicsRoot: t.root, index: i, extrinsicHex: toHex(v[i]), proof: t.path(i) }), { ok: true });
    }
  }
});
test("the proof is small: a path, not the whole body", () => {
  const v = vals(200, () => 50);
  const t = orderedTrie(v, 1);
  assert.ok(t.path(100).length <= 8, `path has ${t.path(100).length} nodes`);
});

test("adversarial: a proof for index i does not prove a different extrinsic or a different index", () => {
  const v = vals(8, () => 45);
  const t = orderedTrie(v, 1);
  const p3 = t.path(3);
  assert.equal(verifyExtrinsicInclusion({ extrinsicsRoot: t.root, index: 3, extrinsicHex: toHex(v[4]), proof: p3 }).ok, false);
  const wrongIndex = verifyExtrinsicInclusion({ extrinsicsRoot: t.root, index: 4, extrinsicHex: toHex(v[3]), proof: p3 });
  assert.equal(wrongIndex.ok, false);
});
test("adversarial: wrong root, missing node, garbage node, empty proof, past-the-end index", () => {
  const v = vals(8, () => 45);
  const t = orderedTrie(v, 1);
  const p = t.path(2);
  const root2 = orderedTrie(vals(8, () => 46), 1).root;
  assert.equal(verifyExtrinsicInclusion({ extrinsicsRoot: root2, index: 2, extrinsicHex: toHex(v[2]), proof: p }).ok, false);
  assert.match(verifyExtrinsicInclusion({ extrinsicsRoot: t.root, index: 2, extrinsicHex: toHex(v[2]), proof: p.slice(0, -1) }).error, /incomplete_proof/);
  assert.equal(verifyExtrinsicInclusion({ extrinsicsRoot: t.root, index: 2, extrinsicHex: toHex(v[2]), proof: ["0xzz"] }).ok, false);
  assert.equal(verifyExtrinsicInclusion({ extrinsicsRoot: t.root, index: 2, extrinsicHex: toHex(v[2]), proof: [] }).ok, false);
  assert.equal(verifyExtrinsicInclusion({ extrinsicsRoot: t.root, index: 99, extrinsicHex: toHex(v[2]), proof: p }).ok, false);
  assert.equal(verifyExtrinsicInclusion({ extrinsicsRoot: t.root, index: -1, extrinsicHex: "0x00", proof: p }).ok, false);
});
test("proof node order and duplicates do not matter", () => {
  const v = vals(30, () => 41);
  const t = orderedTrie(v, 1);
  const p = t.path(7);
  const shuffled = [...p].reverse().concat(p);
  assert.equal(verifyExtrinsicInclusion({ extrinsicsRoot: t.root, index: 7, extrinsicHex: toHex(v[7]), proof: shuffled }).ok, true);
});
test("limits: too many extrinsics and bad inputs are refused", () => {
  assert.throws(() => orderedTrie(new Array(MAX_EXTRINSICS + 1).fill(Buffer.alloc(1)), 0), /extrinsics/);
  assert.throws(() => orderedTrie([Buffer.alloc(1)], 2), /version/);
  assert.throws(() => orderedTrie("x"), /array/);
  assert.throws(() => orderedTrie([Buffer.alloc(1)], 0).path(5), /out of range/);
  assert.throws(() => bodyBuffers("nope"), /array/);
  assert.equal(findExtrinsicsLayout(vals(3), "0x" + "00".repeat(32)), null);
});
