// 0.12.0: event decoders keyed by the executing runtime :code hash (blake2_256 of
// :code at the PARENT state of each block), not by spec_version. Covers a
// set_code at an unchanged spec (stock FRAME never rewrites LastRuntimeUpgrade
// then), the swap and an event in one block, reorgs across the swap, pruned
// state, undeclared :code writes, order independence, and the real FLOP Testnet
// set_code boundary at block 745004 (public chain data).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { makeWindowChain, windowRpc, ALICE, ALICE_ID, INSTR } from "./helpers/synthetic-window.mjs";
import { buildTrie } from "./helpers/synthetic-trie.mjs";
import { minimalProof } from "./helpers/minimal-proof.mjs";
import { syntheticMetadata } from "./helpers/synthetic-metadata.mjs";
import { citeWindow, verifyWindow, clearMetadataCache } from "../src/window-proof.mjs";
import {
  CODE_KEY, KNOWN_CODE_HASHES, codeHashAt, compactCodeProof, codeReadPlan, codeByHeight, detectCodeSwaps, checkExecutingRuntime,
  headerSignalsRuntimeEnvironmentUpdate,
} from "../src/events-proof.mjs";
import { proofDb, lookup, lookupValueHash, LIMITS } from "../src/trie.mjs";
import { blake2_256, toHex } from "../src/hashing.mjs";
import { blockFromRpcHeader, headerHash } from "../src/chain-proof.mjs";

const E = 10n ** 18n;
const clone = (x) => JSON.parse(JSON.stringify(x));
const failed = (v) => v.checks.find((c) => !c.ok);
const issued = (units, who = ALICE_ID, ext = 1) => [
  { pallet: "Ledger", event: "Issued", phase: ext, fields: { instrument: INSTR.agent, beneficiary: who, units } },
  { pallet: "Assets", event: "Issued", phase: ext, fields: { asset_id: INSTR.agent, owner: who, amount: units } },
];
async function cite(spec, opts = {}, ctl = {}) {
  clearMetadataCache();
  const ch = makeWindowChain(spec);
  const node = windowRpc(ch, ctl);
  const c = await citeWindow(ALICE, { rpc: node.rpc, from: spec.from ?? 100, events: true, ...opts });
  return { ch, node, c };
}
/** Unchanged spec 1014042 throughout; code swapped at block 105 (digest 0x08 there); new code encodes Ledger.Issued at another index. */
const SWAP = {
  from: 100, to: 108, envUpdated: { 105: true }, code: { 105: "swapped" }, metaByCode: { swapped: { ledgerIssuedIndex: 9 } },
  balance: { 105: 12n * E, 106: 14n * E },
  events: { 105: issued(2n * E), 106: issued(2n * E) },
};

/* ------------------------------ the live chain ------------------------------ */
function liveCode() {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/set-code-boundary-live.json", import.meta.url)));
  return fx.blocks.map((b) => {
    const header = { hash: b.hash, ...blockFromRpcHeader(b.header) };
    assert.equal(headerHash(header), b.hash);
    const p = fx.code_proofs.find((x) => x.number === b.number);
    return { number: b.number, header, code: codeHashAt(header, p.proof) };
  });
}

test("live FLOP Testnet: :code hash read from the leaf with a ~700 byte proof; it changes at the set_code block's post-state (745004), same spec label", () => {
  const bs = liveCode();
  const h = (n) => bs.find((b) => b.number === n).code.code_hash;
  assert.notEqual(h(745003), h(745004), "the swap lands in the post-state of the digest block");
  assert.equal(h(745004), h(745005)); assert.equal(h(745005), h(745006));
  assert.equal(h(745003), KNOWN_CODE_HASHES["flop-testnet/1014042"]);
  assert.equal(h(745004), KNOWN_CODE_HASHES["flop-testnet/1014047"]);
  assert.ok(bs.every((b) => b.code.hashed_value), "state version 1: the leaf holds blake2_256(value)");
  const fx = JSON.parse(readFileSync(new URL("./fixtures/set-code-boundary-live.json", import.meta.url)));
  assert.ok(fx.code_proofs.every((p) => JSON.stringify(p.proof).length < 2000));
  // Block 745005 is the first block executed by the new code; its parent (745004) holds it.
  const reads = new Map(bs.map((b) => [b.number, b.code.code_hash]));
  const headers = bs.map((b) => ({ number: b.number, ...b.header }));
  const by = codeByHeight({ from: 745003, to: 745006, headers, reads, mode: "every_block" });
  assert.equal(by.get(745004), h(745004));
  const swaps = detectCodeSwaps({ from: 745003, to: 745006, headers, codeBy: by, lruBy: new Map([[745003, { spec_name: "flop-testnet", spec_version: 1014042 }], [745004, { spec_name: "flop-testnet", spec_version: 1014042 }], [745005, { spec_name: "flop-testnet", spec_version: 1014047 }], [745006, { spec_name: "flop-testnet", spec_version: 1014047 }]]) });
  assert.deepEqual(swaps.map((s) => [s.block, s.kind, s.first_block_on_new_code]), [[745004, "spec_upgrade", 745005]]);
});

test("a proof of :code for another state or with a forged leaf does not verify; a different key's proof is not a :code proof", () => {
  const bs = liveCode();
  const fx = JSON.parse(readFileSync(new URL("./fixtures/set-code-boundary-live.json", import.meta.url)));
  const other = fx.code_proofs.find((p) => p.number === 745003).proof;
  assert.throws(() => codeHashAt(bs.find((b) => b.number === 745005).header, other), /not in the proof/);
  const tampered = fx.code_proofs.find((p) => p.number === 745004).proof.map((n, i) => (i === 0 ? n.slice(0, -2) + (n.endsWith("00") ? "01" : "00") : n));
  assert.throws(() => codeHashAt(bs.find((b) => b.number === 745004).header, tampered));
});

/* ------------------------ compact :code proof (oversize value) ------------------------ */
test("compactCodeProof: a multi-megabyte :code value is dropped, its hash read from the leaf; a wrong or inline value is refused", () => {
  const code = Buffer.alloc(LIMITS.maxNodeBytes + 4096, 7); // larger than any node proofDb accepts
  const st = buildTrie([[CODE_KEY, code], ["0x" + "11".repeat(32), Buffer.from("x".repeat(40))], ["0x" + "12".repeat(32), Buffer.from("y".repeat(40))]]);
  const block = { number: 5, hash: "0x" + "55".repeat(32), state_root: st.root };
  const { proof, code_hash } = compactCodeProof(block, st.nodes.map((n) => n));
  assert.equal(code_hash, toHex(blake2_256(code)));
  assert.ok(proof.every((n) => (n.length - 2) / 2 <= LIMITS.maxNodeBytes) && JSON.stringify(proof).length < 3000);
  assert.equal(codeHashAt(block, proof).code_hash, code_hash);
  assert.throws(() => proofDb(st.nodes), /too large/, "plain proofDb still refuses oversize nodes");
  // The node sends a big node that is not the :code value.
  const junk = "0x" + Buffer.alloc(LIMITS.maxNodeBytes + 10, 9).toString("hex");
  assert.throws(() => compactCodeProof(block, [...st.nodes, junk]), /not the :code value/);
  // Inline (state version 0 / tiny) value: refused, a proof of it would carry the value.
  const small = buildTrie([[CODE_KEY, Buffer.from("tiny")], ["0x" + "11".repeat(32), Buffer.from("z")]]);
  assert.throws(() => compactCodeProof({ number: 1, hash: "0x" + "01".repeat(32), state_root: small.root }, small.nodes), /inline/);
  // Absent :code.
  const none = buildTrie([["0x" + "11".repeat(32), Buffer.from("z")], ["0x" + "12".repeat(32), Buffer.from("w")]]);
  assert.throws(() => compactCodeProof({ number: 1, hash: "0x" + "01".repeat(32), state_root: none.root }, none.nodes), /absent/);
  // lookupValueHash on a normal small value hashes it inline
  const lv = lookupValueHash(small.root, CODE_KEY, proofDb(small.nodes));
  assert.deepEqual([lv.found, lv.hashed, lv.hash], [true, false, toHex(blake2_256(Buffer.from("tiny")))]);
});

/* --------------------------------- the swap --------------------------------- */
test("set_code at an UNCHANGED spec: every version read agrees, the code hash does not; the swap block and the block after decode with the right encoders", async () => {
  const { ch, node, c } = await cite(SWAP);
  // What a spec-keyed reader sees: LastRuntimeUpgrade and state_getRuntimeVersion agree throughout.
  assert.equal(new Set(c.events.node_runtime_versions.map((x) => x.spec_version)).size, 1);
  const ev = c.result.events;
  assert.equal(ev.code.mode, "digest");
  assert.deepEqual(ev.code.swaps.map((s) => [s.block, s.kind, s.declared_by_digest, s.spec_at_block, s.spec_next_block, s.first_block_on_new_code]),
    [[105, "silent_code_swap", true, "flop-testnet/1014042", "flop-testnet/1014042", 106]]);
  assert.equal(ev.code.silent_swaps, 1);
  assert.equal(ev.code.executing_code_hashes.length, 2);
  assert.deepEqual(ev.code.decoded_by.map((x) => [x.first_block, x.last_block]), [[101, 105], [106, 108]]);
  assert.equal(c.events.metadata.length, 2, "one pin per code hash, same spec");
  assert.ok(c.events.metadata.every((p) => p.spec_version === 1014042));
  assert.notEqual(c.events.metadata[0].hash, c.events.metadata[1].hash);
  // The event in the swap block (old encoder) and the one after it (new encoder) both decode.
  assert.equal(ev.verdict, "not_empty");
  assert.deepEqual(ev.findings.map((f) => `${f.block}:${f.kind}`), ["105:credit_issued", "105:asset_issued", "106:credit_issued", "106:asset_issued"]);
  assert.deepEqual(ev.missing, []);
  assert.equal(ev.reconcile.agent.state, "reconciled");
  assert.ok(c.result.open.some((o) => /silent code swap at #105/.test(o) && /blocks from #106 on are decoded with the metadata of the new code/.test(o)));
  assert.equal(c.events.code.proofs.length, 2, "digest mode: read at the window start and at the digest block only");
  assert.ok(JSON.stringify(c.events.code).length < 6000);
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
  assert.deepEqual(v.result, c.result);
  // Offline: needs both metadata (hash-pinned), then replays the same decode.
  const mds = [syntheticMetadata(), syntheticMetadata({ ledgerIssuedIndex: 9 })];
  const off = await verifyWindow(c, { offline: true, metadata: mds });
  assert.equal(off.verdict, "proof_valid_finality_unchecked", JSON.stringify(failed(off)));
  assert.deepEqual(off.result, c.result);
  clearMetadataCache();
  const one = await verifyWindow(c, { offline: true, metadata: [mds[0]] });
  assert.equal(one.verdict, "metadata_unavailable");
});

test("the 0.11.1 path (code not read) cannot see the swap: block 106 is not decodable with the spec-keyed metadata, so it fails closed", async () => {
  const { c } = await cite(SWAP, { codeMode: "off" });
  assert.equal(c.events.code, undefined);
  assert.equal(c.result.events.code, null);
  assert.equal(c.result.events.verdict, "not_empty");
  assert.ok(c.result.events.missing.length > 0, "the post-swap blocks cannot be pinned (digest at an unchanged spec)");
  assert.match(c.result.events.missing.find((m) => m.block === 106).reason, /unchanged/);
  assert.ok(c.result.open.some((o) => /predates 0\.12\.0/.test(o)));
});

test("metadata is read once per code hash and cached by metadata hash, never by spec: the same spec after a swap gets its own metadata", async () => {
  const { node, c } = await cite(SWAP);
  assert.equal(node.ctl.metadataCalls, 2);
  const [a, b] = c.events.metadata;
  assert.notEqual(a.code_hash, b.code_hash);
  const { node: n2, c: c2 } = await cite({ ...SWAP, code: { 105: "swapped" }, metaByCode: { swapped: {} }, events: { 105: issued(2n * E), 106: issued(2n * E) } });
  // Same layout in the new code: still two code hashes, two reads, two equal metadata blobs (hash-pinned equal).
  assert.equal(c2.events.metadata.length, 2);
  assert.equal(c2.events.metadata[0].hash, c2.events.metadata[1].hash);
  assert.equal(n2.ctl.metadataCalls, 2);
  assert.equal(c2.result.events.verdict, "not_empty");
});

test("swap and an event in the SAME block N: decoded with the code that executed N (the old one); the first block on the new code is N+1", async () => {
  const { c } = await cite({ ...SWAP, to: 106, events: { 105: issued(2n * E, ALICE_ID, 3), 106: issued(2n * E) } });
  const f = c.result.events.findings;
  assert.deepEqual(f.filter((x) => x.block === 105).map((x) => x.kind), ["credit_issued", "asset_issued"]);
  assert.equal(f.find((x) => x.block === 105).extrinsic, 3);
  assert.deepEqual(c.result.events.code.decoded_by.map((x) => x.last_block), [105, 106]);
});

test("swap at the very last block of the window: recorded as spec-unobserved, nothing decoded with the new code, no pin for it", async () => {
  const { c, node } = await cite({ ...SWAP, to: 105 }, {}, {});
  const ev = c.result.events;
  assert.deepEqual(ev.code.swaps.map((s) => [s.block, s.kind, s.first_block_on_new_code]), [[105, "code_swap_spec_unobserved", null]]);
  assert.equal(ev.code.silent_swaps, 1, "counted as silent: the spec at the next block was not observed");
  assert.equal(c.events.metadata.length, 1);
  assert.equal(ev.verdict, "not_empty");
  assert.deepEqual(ev.missing, []);
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
});

test("swap at the window START (digest at A): the parent state is outside the window, so the cite is refused; start one block earlier", async () => {
  await assert.rejects(
    cite({ from: 100, to: 106, envUpdated: { 100: true }, code: { 100: "swapped" }, metaByCode: { swapped: { ledgerIssuedIndex: 9 } } }),
    /parent|executing :code|layout is not pinned/,
  );
  const early = await cite({ from: 99, to: 106, envUpdated: { 100: true }, code: { 100: "swapped" }, metaByCode: { swapped: { ledgerIssuedIndex: 9 } } });
  assert.equal(early.c.result.events.verdict, "complete_empty", JSON.stringify(early.c.result.events.missing));
  assert.equal(early.c.result.events.code.swaps[0].kind, "silent_code_swap");
});

test("a digest with the SAME code (identical bytes re-applied) is a no-op write: decodable, recorded, not a silent swap", async () => {
  const { c } = await cite({ from: 100, to: 108, envUpdated: { 105: true } });
  assert.deepEqual(c.result.events.code.swaps.map((s) => [s.block, s.kind]), [[105, "noop_code_write"]]);
  assert.equal(c.result.events.code.silent_swaps, 0);
  assert.equal(c.result.events.verdict, "complete_empty");
  assert.equal(c.events.metadata.length, 1);
});

test("an ordinary upgrade (spec bump + new code) is recorded as spec_upgrade, and a window crossing it still fails closed (0.10 rule)", async () => {
  const b = await cite({ from: 100, to: 108, envUpdated: { 105: true }, spec: { 106: 1014043 } }).catch((e) => e);
  assert.ok(b instanceof Error && /runtime/.test(b.message), String(b?.message ?? b));
  const ok = await cite({ from: 100, to: 105, envUpdated: { 105: true }, spec: { 106: 1014043 } });
  assert.deepEqual(ok.c.result.events.code.swaps.map((s) => s.kind), ["code_swap_spec_unobserved"]);
});

/* ------------------------- undeclared :code writes (no digest) ------------------------- */
const UNDECLARED = { from: 100, to: 108, code: { 105: "swapped" }, metaByCode: { swapped: { ledgerIssuedIndex: 9 } }, balance: { 106: 12n * E }, events: { 106: issued(2n * E) } };

test("a :code write with NO digest item (system.set_storage, a migration): digest mode states its assumption; every_block catches it as undeclared_code_change and decodes correctly", async () => {
  const d = await cite(UNDECLARED);
  assert.equal(d.c.result.events.code.mode, "digest");
  assert.deepEqual(d.c.result.events.code.swaps, []);
  assert.ok(d.c.result.open.some((o) => /mode digest: :code is read at the window start and at every RuntimeEnvironmentUpdated block, so a :code write with no digest item is not covered/.test(o)));
  // In digest mode the stale metadata cannot decode the new layout: the block is named missing, never decoded wrongly.
  assert.equal(d.c.result.events.verdict, "incomplete_proof");
  const e = await cite(UNDECLARED, { codeMode: "every_block" });
  const ev = e.c.result.events;
  assert.equal(ev.code.mode, "every_block");
  assert.deepEqual(ev.code.swaps.map((s) => [s.block, s.kind, s.declared_by_digest]), [[105, "undeclared_code_change", false]]);
  assert.equal(ev.code.silent_swaps, 1);
  assert.equal(ev.verdict, "not_empty");
  assert.deepEqual(ev.missing, []);
  assert.equal(e.c.events.code.proofs.length, 8, "A..B-1");
  const v = await verifyWindow(e.c, { rpcs: [e.node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
});

/* ------------------------------ fold properties ------------------------------ */
test("order independence: shuffled code proofs, headers and event proofs verify to the same result; reads are a function of (reads, headers)", async () => {
  const { c, node } = await cite(SWAP, { codeMode: "every_block" });
  const s = clone(c);
  s.events.code.proofs.reverse(); s.events.proofs.reverse(); s.headers.reverse(); s.events.metadata.reverse();
  const v = await verifyWindow(s, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
  assert.deepEqual(v.result, c.result);
  const headers = c.headers;
  const reads = new Map([[100, "0xaa"], [105, "0xbb"], [103, "0xaa"]]);
  const reads2 = new Map([...reads].reverse());
  assert.deepEqual([...codeByHeight({ from: 100, to: 108, headers, reads, mode: "digest" })], [...codeByHeight({ from: 100, to: 108, headers, reads: reads2, mode: "digest" })]);
});

test("digest mode never carries across an unread digest block or from an unknown state; unknown stays unknown", () => {
  const hdr = (n, d = false) => ({ number: n, digest_logs: d ? ["0x08"] : [] });
  const headers = [hdr(10), hdr(11), hdr(12, true), hdr(13), hdr(14)];
  const by = codeByHeight({ from: 10, to: 14, headers, reads: new Map([[10, "0xaa"]]), mode: "digest" });
  assert.deepEqual([...by], [[10, "0xaa"], [11, "0xaa"], [12, null], [13, null], [14, null]]);
  const none = codeByHeight({ from: 10, to: 14, headers, reads: new Map(), mode: "digest" });
  assert.ok([...none.values()].every((x) => x === null));
  assert.deepEqual(codeReadPlan({ from: 10, to: 14, headers, mode: "digest" }), [10, 12]);
  assert.deepEqual(codeReadPlan({ from: 10, to: 14, headers, mode: "every_block" }), [10, 11, 12, 13]);
  assert.throws(() => codeReadPlan({ from: 10, to: 14, headers, mode: "sometimes" }), /code mode/);
});

test("terminal states never downgrade: a recorded swap stays when later evidence goes missing; a verified block is not unmade by a missing neighbour", async () => {
  const { c } = await cite(SWAP);
  const cut = await cite(SWAP, { retries: 0 }, { failEvents: { 107: true } });
  assert.deepEqual(cut.c.result.events.code.swaps, c.result.events.code.swaps);
  assert.deepEqual(cut.c.result.events.missing.map((m) => m.block), [107]);
  assert.deepEqual(cut.c.result.events.findings, c.result.events.findings, "blocks 105 and 106 stay verified");
  assert.equal(cut.c.result.events.verdict, "not_empty");
  const v = await verifyWindow(cut.c, { rpcs: [cut.node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
  assert.deepEqual(v.result.events.code.swaps, c.result.events.code.swaps);
});

/* ------------------------------------ tampering ------------------------------------ */
test("tampered :code evidence is invalid or fails closed, never silently accepted", async () => {
  const { c, node } = await cite(SWAP);
  const swapHash = c.headers.find((h) => h.number === 105).hash;
  const startHash = c.headers.find((h) => h.number === 100).hash;
  // 1. Hide the swap: replace the proof at 105 by the (valid) proof at 100.
  const a = clone(c);
  a.events.code.proofs.find((p) => p.block_hash === swapHash).proof = a.events.code.proofs.find((p) => p.block_hash === startHash).proof;
  const va = await verifyWindow(a, { rpcs: [node.rpc] });
  assert.equal(va.verdict, "invalid"); assert.match(failed(va).detail, /not in the proof|incomplete_proof/);
  // 2. Drop the swap block's :code proof: blocks after it cannot be pinned -> named missing, result no longer matches the claim.
  const b = clone(c);
  b.events.code.proofs = b.events.code.proofs.filter((p) => p.block_hash !== swapHash);
  const vb = await verifyWindow(b, { rpcs: [node.rpc] });
  assert.equal(vb.verdict, "invalid", "the recomputed result differs from the cited one");
  // 3. Two proofs for one block, a proof for a block that is not cited, a mode that does not exist.
  const d = clone(c); d.events.code.proofs.push(clone(d.events.code.proofs[0]));
  assert.equal((await verifyWindow(d, { rpcs: [node.rpc] })).verdict, "invalid");
  const e = clone(c); e.events.code.proofs[0].block_hash = "0x" + "ab".repeat(32);
  assert.match(failed(await verifyWindow(e, { rpcs: [node.rpc] })).detail, /no header in the proof/);
  const f = clone(c); f.events.code.mode = "sometimes";
  assert.equal((await verifyWindow(f, { rpcs: [node.rpc] })).verdict, "invalid");
  // 4. A pin that names another code hash, or a state whose code is not the pinned one.
  const g = clone(c); g.events.metadata[1].code_hash = g.events.metadata[0].code_hash;
  assert.equal((await verifyWindow(g, { rpcs: [node.rpc] })).verdict, "invalid");
  const h = clone(c); h.events.metadata[1].at = h.events.metadata[0].at;
  assert.equal((await verifyWindow(h, { rpcs: [node.rpc] })).verdict, "invalid");
  // 5. A node that serves other metadata for the swapped code is invalid.
  const liar = windowRpc(makeWindowChain(SWAP), { url: "https://liar.synthetic.example", metadata: toHex(syntheticMetadata({ ledgerIssuedIndex: 4 })) });
  const vl = await verifyWindow(c, { rpcs: [liar.rpc] });
  assert.equal(vl.verdict, "invalid");
});

/* ------------------------ reorgs, forks, finality ------------------------ */
test("a reorg across the swap: a citation from the fork WITHOUT the swap does not verify against a node whose chain has it (and the reverse)", async () => {
  const noSwap = { ...SWAP, envUpdated: {}, code: {}, metaByCode: {}, events: { 105: issued(2n * E), 106: issued(2n * E) } };
  const A = await cite(noSwap), B = await cite(SWAP);
  assert.equal(A.c.result.events.code.swaps.length, 0);
  assert.equal(B.c.result.events.code.swaps.length, 1);
  assert.equal(A.c.headers.find((h) => h.number === 104).hash, B.c.headers.find((h) => h.number === 104).hash, "the forks share history up to the fork point");
  assert.notEqual(A.c.headers.find((h) => h.number === 105).hash, B.c.headers.find((h) => h.number === 105).hash);
  const vAB = await verifyWindow(A.c, { rpcs: [B.node.rpc] });
  assert.equal(vAB.verdict, "invalid"); assert.match(failed(vAB).detail, /canonical|different|hash|finalized/i);
  const vBA = await verifyWindow(B.c, { rpcs: [A.node.rpc] });
  assert.equal(vBA.verdict, "invalid");
  // Splicing the other fork's :code proof (or headers) into a citation never verifies.
  const spliced = clone(B.c);
  spliced.events.code.proofs = A.c.events.code.proofs;
  const vs = await verifyWindow(spliced, { rpcs: [B.node.rpc] });
  assert.equal(vs.verdict, "invalid");
  const mixed = clone(B.c);
  const aHdr = A.c.headers.find((h) => h.number === 105);
  mixed.headers = mixed.headers.map((h) => (h.number === 105 ? aHdr : h));
  assert.equal((await verifyWindow(mixed, { rpcs: [B.node.rpc] })).verdict, "invalid");
  // Both forks in one chain-fold are a conflict, not a pick.
  const both = clone(B.c); both.headers.push(aHdr);
  assert.equal((await verifyWindow(both, { rpcs: [B.node.rpc] })).verdict, "invalid");
});

test("only finalized state is read: a window above the finalized head (the swap still on an unfinalized fork) is refused", async () => {
  const ch = makeWindowChain(SWAP);
  const node = windowRpc(ch, { finalizedHeight: 104 });
  clearMetadataCache();
  await assert.rejects(citeWindow(ALICE, { rpc: node.rpc, from: 100, to: 108, events: true }), /finalized/);
  clearMetadataCache();
  const ok = await citeWindow(ALICE, { rpc: node.rpc, from: 100, events: true });
  assert.equal(ok.result.to.number, 104, "defaults to the finalized head: the swap at 105 is not in the window yet");
  assert.deepEqual(ok.result.events.code.swaps, []);
  assert.equal(node.ctl.codeReads, 2, "reads at the window-start and window-end snapshots only; nothing above the finalized head");
});

/* ----------------------------------- pruned state ----------------------------------- */
test("pruned state: a :code read the node cannot serve is named, the blocks that need it are missing, never decoded by guess; the citation still verifies offline", async () => {
  const { c, node } = await cite(SWAP, { retries: 0 }, { pruned: { 105: true } });
  assert.equal(c.events.code.failed.length, 1);
  assert.match(c.events.code.failed[0].reason, /:code at state #105: .*discarded/);
  const ev = c.result.events;
  assert.equal(ev.verdict, "not_empty"); // blocks 101..105 still decode, and 105's events are found
  assert.deepEqual(ev.missing.map((m) => m.block), [106, 107, 108]);
  assert.match(ev.missing[0].reason, /the :code hash was not read there/);
  assert.match(ev.missing[1].reason, /no :code hash is pinned at the parent state #106/);
  assert.ok(ev.code.swaps.length === 0, "no swap is claimed or hidden: the swap block's state is unproven");
  const off = await verifyWindow(c, { offline: true, metadata: [syntheticMetadata()] });
  assert.equal(off.verdict, "proof_valid_finality_unchecked", JSON.stringify(failed(off)));
  assert.deepEqual(off.result, c.result);
  // Window-start snapshot pruned: storage layout at A cannot be pinned, so the cite is refused.
  await assert.rejects(cite(SWAP, { retries: 0 }, { pruned: { 100: true } }), /layout is not pinned|:code at #100/);
});

test("0.13.0: node metadata pruned at the pin no longer matters (metadata comes from executing the :code); a :code blob no node can serve names the blocks, verify online is metadata_unavailable, offline with --code is fine", async () => {
  // Metadata unservable at 105: the swapped code is executed from its blob instead; nothing is missing.
  const pm = await cite(SWAP, { retries: 0 }, { prunedMetadata: { 105: true } });
  assert.deepEqual(pm.c.result.events.missing, []);
  assert.ok(pm.c.events.metadata.every((p) => p.runtime.metadata_source === "local_execution"));
  // Swap and swap back: "swapped" is only in the states of 105 and 106. Its blob pruned there -> 106, 107 undecodable.
  const BACK = { ...SWAP, code: { 105: "swapped", 107: "code-spec-1014042" }, envUpdated: { 105: true, 107: true } };
  const { c } = await cite(BACK, { retries: 0 }, { prunedCodeBlob: { 105: true, 106: true } });
  assert.deepEqual(c.result.events.missing.map((m) => m.block), [106, 107]);
  assert.match(c.result.events.missing[0].reason, /no metadata pinned for :code/);
  const good = await cite(BACK);
  const ch = makeWindowChain(BACK);
  const gone = windowRpc(ch, { prunedCodeBlob: { 105: true } });
  clearMetadataCache();
  const v = await verifyWindow(good.c, { rpcs: [gone.rpc] });
  assert.equal(v.verdict, "metadata_unavailable", JSON.stringify(failed(v)));
  clearMetadataCache();
  const off = await verifyWindow(good.c, { offline: true, code: [ch.codeBytes("swapped"), ch.codeBytes("code-spec-1014042")] });
  assert.equal(off.verdict, "proof_valid_finality_unchecked", JSON.stringify(failed(off)));
  assert.ok(off.checks.some((x) => /re-executed/.test(x.detail ?? "")));
});

/* ------------------------- cross-checks on the code read ------------------------- */
test("a second node that serves a different :code hash at a cited state makes citing refuse; one that agrees is fine", async () => {
  const ch = makeWindowChain(SWAP);
  const chOther = makeWindowChain({ ...SWAP, code: { 105: "swapped-differently" } });
  const base = windowRpc(ch), agree = windowRpc(ch, { url: "https://agree.synthetic.example" });
  clearMetadataCache();
  const good = await citeWindow(ALICE, { rpc: base.rpc, crossRpcs: [agree.rpc], from: 100, events: true });
  assert.equal(good.result.events.code.swaps.length, 1);
  // The other node's chain differs from block 105 on, so it disagrees on block hashes first; either refusal stops citing.
  const bad = windowRpc(chOther, { url: "https://bad.synthetic.example" });
  clearMetadataCache();
  await assert.rejects(citeWindow(ALICE, { rpc: base.rpc, crossRpcs: [bad.rpc], from: 100, events: true }), /refusing|disagrees/);
});

/* ------------------------------ checkExecutingRuntime ------------------------------ */
test("checkExecutingRuntime with codeChanged: silent swap ok and labelled; spec bump without a code change refused; a code change with no digest is flagged undeclared", () => {
  const v42 = { spec_name: "flop-testnet", spec_version: 1014042 }, v47 = { spec_name: "flop-testnet", spec_version: 1014047 };
  const base = { number: 10, lru: v42, parentLru: v42 };
  assert.equal(checkExecutingRuntime({ ...base, parentCodeChange: true, codeChanged: true }).code_swap, "silent_code_swap");
  assert.equal(checkExecutingRuntime({ ...base, parentCodeChange: true, codeChanged: false }).code_swap, "noop_code_write");
  assert.match(checkExecutingRuntime({ ...base, parentCodeChange: true }).reason, /not read there/);
  assert.match(checkExecutingRuntime({ ...base, lru: v47, parentLru: v42, parentCodeChange: true, codeChanged: false }).reason, /:code hash did not change/);
  assert.equal(checkExecutingRuntime({ ...base, lru: v47, parentLru: v42, parentCodeChange: true, codeChanged: true }).code_swap, null);
  assert.equal(checkExecutingRuntime({ ...base, codeChanged: true }).code_swap, "undeclared_code_change");
  assert.equal(checkExecutingRuntime(base).code_swap, null);
  assert.equal(headerSignalsRuntimeEnvironmentUpdate({ digest_logs: ["0x08"] }), true);
});

test("code swapped and swapped back inside one window: three spans, two code hashes, two pins; the swap-back is recorded too", async () => {
  const { c, node } = await cite({ from: 100, to: 110, envUpdated: { 103: true, 107: true }, code: { 103: "y", 107: "code-spec-1014042" }, metaByCode: { y: { ledgerIssuedIndex: 9 } },
    balance: { 105: 12n * E, 109: 14n * E }, events: { 105: issued(2n * E), 109: issued(2n * E) } });
  const ev = c.result.events;
  assert.deepEqual(ev.code.swaps.map((s) => [s.block, s.kind]), [[103, "silent_code_swap"], [107, "silent_code_swap"]]);
  assert.equal(ev.code.executing_code_hashes.length, 2);
  assert.equal(c.events.metadata.length, 2);
  // A swap at block M puts the new code in M's state, so it executes M+1 on: Y (set at 103, undone at 107) runs 104..107; the original runs 101..103 and 108..110.
  assert.deepEqual(ev.code.decoded_by.map((x) => [x.first_block, x.last_block, x.blocks]).sort((a, b) => a[0] - b[0]), [[101, 110, 6], [104, 107, 4]]);
  assert.deepEqual(ev.findings.map((f) => `${f.block}:${f.kind}`), ["105:credit_issued", "105:asset_issued", "109:credit_issued", "109:asset_issued"]);
  assert.deepEqual(ev.missing, []);
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
});

test("digest mode refuses to carry a :code hash across a header it does not have", () => {
  const headers = [{ number: 10, digest_logs: [] }, { number: 12, digest_logs: [] }]; // #11 missing
  const by = codeByHeight({ from: 10, to: 12, headers, reads: new Map([[10, "0xaa"]]), mode: "digest" });
  assert.deepEqual([...by], [[10, "0xaa"], [11, null], [12, null]]);
});

test("a citation cannot smuggle junk through the :code oversize exemption: skipped nodes still count toward the proof budget", () => {
  const big = "0x" + Buffer.alloc(LIMITS.maxNodeBytes + 1, 1).toString("hex");
  const many = Array.from({ length: 20 }, () => big);
  assert.throws(() => proofDb(many, { skipOversize: true }), /too large/);
  assert.equal(proofDb([big], { skipOversize: true }).size, 0);
});

test("the pin cap and shape: at most 4 distinct codes per window are pinned", async () => {
  const spec = { from: 100, to: 112, envUpdated: { 102: true, 104: true, 106: true, 108: true, 110: true }, code: { 102: "c1", 104: "c2", 106: "c3", 108: "c4", 110: "c5" } };
  const err = await cite(spec).catch((e) => e);
  assert.ok(err instanceof Error && /at most 4 are pinned/.test(err.message), String(err?.message));
});
