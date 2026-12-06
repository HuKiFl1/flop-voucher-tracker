// 0.12.0: prove_balance, prove_vouchers, prove_claim_basis and windows without
// events pin the executing :code hash at each cited state, use it for the
// storage-layout check, detect a same-spec swap, and fail closed when the hash
// cannot be proven. Pre-0.12 citations (no `code` field) still verify.
import { test } from "node:test";
import assert from "node:assert/strict";
import { citeAccounts, verifyCitation } from "../src/chain-proof.mjs";
import { citeVouchers } from "../src/chain-proof.mjs";
import { citeClaimBasis, verifyClaimBasis } from "../src/claim-basis.mjs";
import { citeWindow, verifyWindow, clearMetadataCache } from "../src/window-proof.mjs";
import { syntheticState, syntheticRpc, runtimeInfo, ALICE, ALICE_ID } from "./helpers/synthetic-vouchers.mjs";
import { FX_ABSENT } from "./helpers/fake-chain.mjs";
import { makeChain, chainRpc } from "./helpers/synthetic-chain.mjs";
import { makeWindowChain, windowRpc } from "./helpers/synthetic-window.mjs";
import { blake2_256, toHex } from "../src/hashing.mjs";

const E = 10n ** 18n;
const HEIGHTS = [1000, 1600, 2200];

// 0.13.0: each label is a real synthetic wasm runtime (helpers/synthetic-runtime.mjs).
const codeBytes = (label) => runtimeInfo(label).blob;
const HASH_A = runtimeInfo("code-spec-1014042").hash;
const HASH_B = runtimeInfo("swapped").hash;

/* ------------------------------- prove_balance ------------------------------- */
test("prove_balance: pins executing :code at the cited state; a pre-0.12 citation still verifies", async () => {
  const st = syntheticState({ systemAccount: true, free: 7n });
  const { rpc } = syntheticRpc(st);
  const c = await citeAccounts([ALICE, FX_ABSENT], { rpc });
  assert.equal(c.code.executing_hash, HASH_A);
  assert.equal(c.code.hash, HASH_A);
  assert.equal(c.code.set_code_block, false);
  assert.equal(c.code.storage_layout, "verified_by_execution");
  assert.ok(c.code.proof.length >= 1);
  assert.equal((await verifyCitation(c, { rpc })).verdict, "valid");
  const { code, ...old } = c;
  const off = await verifyCitation(old, { offline: true });
  assert.equal(off.verdict, "proof_valid_finality_unchecked");
  assert.ok(off.checks.some((x) => x.name === "code" && /predates 0\.12\.0/.test(x.detail)));
});

test("prove_balance: same-spec swap with the layout unchanged cites and verifies; one with it changed is refused", async () => {
  const ok = syntheticState({ systemAccount: true, free: 7n, code: "swapped" });
  const { rpc } = syntheticRpc(ok);
  const c = await citeAccounts([ALICE], { rpc });
  assert.equal(c.code.executing_hash, HASH_B);
  assert.notEqual(c.code.executing_hash, HASH_A);
  assert.equal(c.items[1].decoded.free, "7");
  assert.equal((await verifyCitation(c, { rpc })).verdict, "valid");

  const wide = Buffer.alloc(96, 1);
  wide.writeUInt32LE(3, 0); wide.writeUInt32LE(1, 8);
  const bad = syntheticState({ systemAccount: true, free: 7n, code: "swapped" });
  // Rebuild with a wide AccountInfo by citing a state that already has the 80-byte one:
  // syntheticState has no wide-system option; pad via a dedicated state.
  const { systemAccountKey } = await import("../src/chain-proof.mjs");
  const { buildTrie } = await import("./helpers/synthetic-trie.mjs");
  const { CODE_KEY: CK } = await import("../src/events-proof.mjs");
  const { TIMESTAMP_NOW_KEY, headerHash } = await import("../src/chain-proof.mjs");
  const ts = Buffer.alloc(8); ts.writeBigUInt64LE(1_764_600_000_000n);
  const entries = [[TIMESTAMP_NOW_KEY, ts], [CK, codeBytes("swapped")], [systemAccountKey(ALICE_ID), wide]];
  const trie = buildTrie(entries);
  const block = { number: 1000, parent_hash: "0x" + "11".repeat(32), state_root: trie.root, extrinsics_root: "0x" + "22".repeat(32), digest_logs: [] };
  const st = { block, hash: headerHash(block), nodes: trie.nodes, entries };
  const node = syntheticRpc(st);
  await assert.rejects(citeAccounts([ALICE], { rpc: node.rpc }), /80 bytes|layout|AccountInfo/);
});

test("prove_balance: a pruned :code read is refused, never cited with an unpinned layout", async () => {
  const st = syntheticState({ systemAccount: true, free: 7n });
  const { rpc } = syntheticRpc(st, { prunedCode: true });
  await assert.rejects(citeAccounts([ALICE], { rpc }), /layout is not pinned|:code/);
});

/* ------------------------------ prove_vouchers ------------------------------ */
test("prove_vouchers: pins executing :code; same-spec swap with unchanged layout verifies; changed layout and pruned :code are refused; pre-0.12 still verifies", async () => {
  const st = syntheticState();
  const { rpc } = syntheticRpc(st);
  const c = await citeVouchers(ALICE, { rpc });
  assert.equal(c.code.executing_hash, HASH_A);
  assert.ok(c.vouchers);
  assert.equal((await verifyCitation(c, { rpc })).verdict, "valid");
  const { code, ...old } = c;
  assert.equal((await verifyCitation(old, { offline: true })).verdict, "proof_valid_finality_unchecked");

  const swapped = syntheticState({ code: "swapped" });
  const ok = await citeVouchers(ALICE, { rpc: syntheticRpc(swapped).rpc });
  assert.equal(ok.code.executing_hash, HASH_B);
  assert.equal((await verifyCitation(ok, { rpc: syntheticRpc(swapped).rpc })).verdict, "valid");

  const changed = syntheticState({ code: "swapped", wideAccount: true });
  await assert.rejects(citeVouchers(ALICE, { rpc: syntheticRpc(changed).rpc }), /bytes|layout|AssetAccount/);

  await assert.rejects(citeVouchers(ALICE, { rpc: syntheticRpc(st, { prunedCode: true }).rpc }), /layout is not pinned|:code/);
});

/* ----------------------------- prove_claim_basis ----------------------------- */
test("prove_claim_basis: same-spec swap with unchanged layout is recorded and the basis still verifies", async () => {
  const chain = makeChain({ heights: HEIGHTS, balance: { 1000: 8n * E, 1600: 10n * E, 2200: 12n * E }, code: { 1600: "swapped" } });
  const { rpc } = chainRpc(chain);
  const c = await citeClaimBasis(ALICE, { rpc, samples: 3, spacing: 600 });
  assert.equal(c.samples.length, 3);
  assert.ok(c.samples.every((s) => s.code.executing_hash));
  assert.equal(c.samples[0].code.executing_hash, HASH_A);
  assert.equal(c.samples[1].code.executing_hash, HASH_B);
  assert.equal(c.samples[2].code.executing_hash, HASH_B);
  assert.equal(c.basis.code.swaps.length, 1);
  assert.deepEqual(c.basis.code.swaps[0].between, [1000, 1600]);
  assert.equal(c.basis.code.swaps[0].kind, "silent_code_swap");
  assert.equal(c.basis.code.storage_layout, "verified_by_execution");
  assert.equal(c.basis.sizing.basis_vouchers, "8");
  const v = await verifyClaimBasis(c, { rpcs: [rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(v.checks.filter((x) => !x.ok)));
  assert.deepEqual(v.basis.code, c.basis.code);
});

test("prove_claim_basis: a same-spec swap that changes the layout is refused; a pruned :code at a sample is refused", async () => {
  const changed = makeChain({ heights: HEIGHTS, balance: { 1000: 8n * E, 1600: 10n * E, 2200: 12n * E }, code: { 1600: "swapped" }, wideAccount: { 1600: true, 2200: true } });
  await assert.rejects(citeClaimBasis(ALICE, { rpc: chainRpc(changed).rpc, samples: 3, spacing: 600 }), /bytes|layout|AssetAccount/);

  const chain = makeChain({ heights: HEIGHTS, balance: { 1000: 8n * E, 1600: 10n * E, 2200: 12n * E } });
  await assert.rejects(citeClaimBasis(ALICE, { rpc: chainRpc(chain, { prunedCode: [1600] }).rpc, samples: 3, spacing: 600 }), /layout is not pinned|:code/);
});

test("prove_claim_basis: pre-0.12 samples (no code field) still fold and verify", async () => {
  const chain = makeChain({ heights: HEIGHTS, balance: { 1000: 8n * E, 1600: 10n * E, 2200: 12n * E } });
  const { rpc } = chainRpc(chain);
  const c = await citeClaimBasis(ALICE, { rpc, samples: 3, spacing: 600 });
  const old = JSON.parse(JSON.stringify(c));
  for (const s of old.samples) delete s.code;
  delete old.basis.code;
  const v = await verifyClaimBasis(old, { offline: true });
  assert.equal(v.verdict, "proof_valid_finality_unchecked");
  assert.equal(v.basis.code, undefined);
  assert.equal(v.basis.sizing.basis_vouchers, "8");
});

/* -------------------------- windows without events -------------------------- */
test("window without events: same-spec swap with unchanged layout is recorded; the citation verifies; pre-0.12 still verifies", async () => {
  clearMetadataCache();
  const ch = makeWindowChain({ from: 100, to: 110, envUpdated: { 105: true }, code: { 105: "swapped" } });
  const node = windowRpc(ch);
  const c = await citeWindow(ALICE, { rpc: node.rpc, from: 100, events: false });
  assert.ok(c.code.proofs.length >= 2);
  assert.equal(c.result.code.swaps.length, 1);
  assert.equal(c.result.code.swaps[0].kind, "silent_code_swap");
  assert.deepEqual(c.result.code.swaps[0].between, [100, 110]);
  assert.ok(c.result.open.some((o) => /silent code swap between #100 and #110/.test(o)));
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(v.checks.filter((x) => !x.ok)));
  assert.deepEqual(v.result, c.result);

  const old = JSON.parse(JSON.stringify(c));
  delete old.code;
  for (const k of ["code"]) if (old.result[k]) delete old.result[k];
  old.result.open = old.result.open.filter((o) => !o.startsWith("code:"));
  const off = await verifyWindow(old, { offline: true });
  assert.equal(off.verdict, "proof_valid_finality_unchecked");
  assert.equal(off.result.code, undefined);
});

test("window without events: a same-spec swap that changes the layout is refused; a pruned :code at a snapshot is refused", async () => {
  clearMetadataCache();
  // Endpoint snapshots are 100 and 110; 110 has the new code. Make the END state's account wide.
  const endWide = makeWindowChain({ from: 100, to: 110, code: { 105: "swapped" }, wideAccount: { 110: true } });
  await assert.rejects(citeWindow(ALICE, { rpc: windowRpc(endWide).rpc, from: 100, events: false }), /bytes|layout|AssetAccount/);

  const ch = makeWindowChain({ from: 100, to: 110 });
  await assert.rejects(citeWindow(ALICE, { rpc: windowRpc(ch, { pruned: { 100: true } }).rpc, from: 100, events: false, retries: 0 }), /layout is not pinned|:code/);
});

test("window without events: a set_code snapshot uses the parent's :code for the executing layout, not the post-state hash", async () => {
  clearMetadataCache();
  // Digest at the window end (110): storage at 110 was written by the old code, :code in 110's state is the new one.
  const ch = makeWindowChain({ from: 100, to: 110, envUpdated: { 110: true }, code: { 110: "swapped" } });
  const node = windowRpc(ch);
  const c = await citeWindow(ALICE, { rpc: node.rpc, from: 100, events: false });
  const end = c.code.proofs.find((p) => p.block_hash === c.result.to.hash);
  assert.equal(end.set_code_block ?? c.result.code.snapshots.find((s) => s.number === 110).set_code_block, true);
  const snap = c.result.code.snapshots.find((s) => s.number === 110);
  assert.equal(snap.executing_hash, HASH_A, "storage at the set_code block was written by the parent code");
  assert.equal(end.hash, HASH_B);
  assert.equal(end.executing_hash, HASH_A);
  assert.equal(c.result.code.swaps.length, 0, "executing hash is unchanged across the endpoints");
  assert.equal((await verifyWindow(c, { rpcs: [node.rpc] })).verdict, "valid");
});
