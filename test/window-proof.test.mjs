// Window proofs (0.10.0): absence across a block window, against two (or every)
// state roots, with linked headers and nonce accounting. All synthetic: made-up
// genesis, public dev keys, no real accounts or transactions.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  makeWindowChain, windowRpc, credit, signedOther, signedRemark, pledgePayload, bindPayload, ALICE, ALICE_ID, BOB, BOB_ID,
} from "./helpers/synthetic-window.mjs";
import {
  citeWindow, verifyWindow, foldWindow, snapshotAt, extrinsicSigner, decodeLastRuntimeUpgrade, encodeLastRuntimeUpgrade,
  WINDOW_SCHEMA, MAX_DENSE_BLOCKS, AUTO_LINK_BLOCKS,
} from "../src/window-proof.mjs";
import { encodeCompact } from "../src/trie.mjs";

const E = 10n ** 18n;
const clone = (x) => JSON.parse(JSON.stringify(x));
const failed = (v) => v.checks.find((c) => !c.ok);
async function cite(spec, opts = {}, ctl = {}) {
  const ch = makeWindowChain(spec);
  const node = windowRpc(ch, ctl);
  const c = await citeWindow(opts.address ?? ALICE, { rpc: node.rpc, from: spec.from ?? 100, ...opts });
  return { ch, node, c };
}

test("LastRuntimeUpgrade codec round-trips the live layout (compact spec_version + name)", () => {
  const b = encodeLastRuntimeUpgrade({ spec_version: 1014042, spec_name: "flop-testnet" }, encodeCompact);
  assert.equal(b.toString("hex"), "6ae43d0030666c6f702d746573746e6574"); // as read from the public testnet node
  assert.deepEqual(decodeLastRuntimeUpgrade(b), { spec_version: 1014042, spec_name: "flop-testnet" });
  assert.throws(() => decodeLastRuntimeUpgrade(Buffer.concat([b, Buffer.from([0])])), /bad length/);
});

test("extrinsicSigner reads the signer of a signed v4 extrinsic and null for an unsigned one", () => {
  assert.equal(extrinsicSigner(signedOther({})), ALICE_ID);
  assert.equal(extrinsicSigner(signedRemark({ signerId: BOB_ID, payload: bindPayload() })), BOB_ID);
  assert.equal(extrinsicSigner(Buffer.from([0x0c, 0x04, 0x03, 0x00])), null);
});

test("every_block: a quiet window is proven empty, linked, and verifies", async () => {
  const { c, node } = await cite({}, { everyBlock: true });
  assert.equal(c.schema, WINDOW_SCHEMA);
  assert.equal(c.result.coverage, "every_block");
  assert.equal(c.result.proven_blocks, 11);
  assert.equal(c.result.linked, true);
  assert.equal(c.result.gap, "empty");
  assert.equal(c.result.signed_extrinsics.state, "none");
  assert.deepEqual(c.result.findings, []);
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
  assert.equal(v.terminal, true);
  const off = await verifyWindow(c, { offline: true });
  assert.equal(off.verdict, "proof_valid_finality_unchecked");
  assert.equal(off.terminal, false);
});

test("endpoints: two roots only; the gap is labelled as covered at the proven blocks only", async () => {
  const { c, node } = await cite({});
  assert.equal(c.result.coverage, "proven_blocks");
  assert.equal(c.result.proven_blocks, 2);
  assert.equal(c.result.linked, true, `windows up to ${AUTO_LINK_BLOCKS} blocks carry linked headers`);
  assert.equal(c.result.gap, "empty_at_proven_blocks_only");
  assert.ok(c.result.open.some((o) => o.startsWith("transients")));
  assert.equal((await verifyWindow(c, { rpcs: [node.rpc] })).verdict, "valid");
});

test("the transient the endpoints miss: a credit that appears at #105 and is gone by #106 is caught by every_block", async () => {
  const spec = { credits: { 105: [credit("t1")] } };
  const ends = await cite(spec);
  assert.equal(ends.c.result.gap, "empty_at_proven_blocks_only"); // two roots cannot see it, and say so
  const dense = await cite(spec, { everyBlock: true });
  assert.equal(dense.c.result.gap, "not_empty");
  const f = dense.c.result.findings.find((x) => x.kind === "pending_credit");
  assert.equal(f.block, 105);
  assert.equal(dense.c.result.vouchers.network_pending_credits.max, 1);
  assert.equal((await verifyWindow(dense.c, { rpcs: [dense.node.rpc] })).verdict, "valid");
});

test("a balance that rises and falls back inside the window is seen block by block", async () => {
  const spec = { balance: { 103: 12n * E, 107: 10n * E } };
  assert.equal((await cite(spec)).c.result.gap, "empty_at_proven_blocks_only");
  const { c } = await cite(spec, { everyBlock: true });
  assert.equal(c.result.gap, "not_empty");
  assert.deepEqual(c.result.findings.filter((x) => x.kind === "balance_change").map((x) => [x.block, x.from, x.to]),
    [[103, (10n * E).toString(), (12n * E).toString()], [107, (12n * E).toString(), (10n * E).toString()]]);
});

test("a lasting balance change is found in either mode, block-dated", async () => {
  const { c } = await cite({ balance: { 104: 11n * E } });
  assert.equal(c.result.gap, "not_empty");
  assert.deepEqual(c.result.findings.map((f) => [f.kind, f.block, f.between]), [["balance_change", 110, [100, 110]]]);
  const d = await cite({ balance: { 104: 11n * E } }, { everyBlock: true });
  assert.deepEqual(d.c.result.findings.map((f) => [f.kind, f.block]), [["balance_change", 104]]);
});

test("another account's credit is in the proven range but is not this account's finding", async () => {
  const { c } = await cite({ credits: { 100: [credit("bob", { beneficiary: BOB_ID })], 110: [credit("bob", { beneficiary: BOB_ID })] } });
  assert.equal(c.result.vouchers.network_pending_credits.from, 1);
  assert.equal(c.result.vouchers.pending_credits_seen, 0);
  assert.equal(c.result.gap, "empty_at_proven_blocks_only");
});

test("nonce accounting: every signed extrinsic proven -> the remark set is complete; a pledge makes the gap not empty", async () => {
  const body = { 103: [signedRemark({ payload: pledgePayload(), nonce: 3 })], 106: [signedOther({ nonce: 4 })] };
  const spec = { nonce: { 103: 4, 106: 5 }, body };
  const all = await cite(spec, { everyBlock: true, extrinsics: ["103:0", "106:0"] });
  assert.equal(all.c.result.signed_extrinsics.state, "all_accounted");
  assert.equal(all.c.result.signed_extrinsics.claim_remarks, 1);
  assert.equal(all.c.result.gap, "not_empty");
  assert.equal((await verifyWindow(all.c, { rpcs: [all.node.rpc] })).verdict, "valid");

  const some = await cite(spec, { everyBlock: true, extrinsics: ["106:0"] });
  assert.equal(some.c.result.signed_extrinsics.state, "unaccounted");
  assert.equal(some.c.result.gap, "empty_at_proven_blocks_only");
  assert.ok(some.c.result.open.some((o) => o.startsWith("remarks: 1 signed")));

  const quiet = await cite({ nonce: { 106: 4 }, body: { 106: [signedOther({ nonce: 3 })] } }, { everyBlock: true, extrinsics: ["106:0"] });
  assert.equal(quiet.c.result.signed_extrinsics.state, "all_accounted");
  assert.equal(quiet.c.result.gap, "empty", "a non-remark extrinsic, fully accounted, leaves the voucher gap empty");
});

test("more proven signed extrinsics than the nonce allows is a contradiction (refused, and invalid if forged)", async () => {
  const body = { 103: [signedOther({ nonce: 3 }), signedOther({ nonce: 4 })] };
  await assert.rejects(cite({ nonce: { 103: 4 }, body }, { everyBlock: true, extrinsics: ["103:0", "103:1"] }), /nonce/);
  // Forge: take an honest proof with one extrinsic and duplicate it under another index.
  const ok = await cite({ nonce: { 103: 4 }, body }, { everyBlock: true, extrinsics: ["103:0"] });
  const forged = clone(ok.c);
  forged.extrinsics.push({ ...forged.extrinsics[0], index: 1, extrinsic: "0x" + signedOther({ nonce: 4 }).toString("hex") });
  const v = await verifyWindow(forged, { offline: true });
  assert.equal(v.verdict, "invalid");
});

test("hints for someone else's or an out-of-window extrinsic are rejected, never counted", async () => {
  const body = { 103: [signedOther({ signerId: BOB_ID, nonce: 9 })] };
  const { c } = await cite({ body }, { everyBlock: true, extrinsics: ["103:0", "99:0", "103:5"] });
  assert.equal(c.extrinsics.length, 0);
  assert.equal(c.extrinsic_hints_rejected.length, 3);
  assert.match(c.extrinsic_hints_rejected.map((r) => r.reason).join("|"), /different account/);
});

test("a runtime upgrade inside the window fails closed", async () => {
  await assert.rejects(cite({ spec: { 105: 1014043 } }), /runtime changed/);
  // Endpoint-equal LastRuntimeUpgrade is the evidence there was none in between.
  const { c } = await cite({});
  assert.deepEqual(c.result.runtime, { spec_version: 1014042, spec_name: "flop-testnet" });
});

test("a reaped-and-recreated account (nonce goes down) makes the remark count unknown", async () => {
  const { c } = await cite({ nonce: { 100: 5, 105: 0 } }, { everyBlock: true });
  assert.equal(c.result.signed_extrinsics.state, "unknown_nonce_reset");
  assert.ok(c.result.findings.some((f) => f.kind === "nonce_reset" && f.block === 105));
  assert.notEqual(c.result.gap, "empty");
});

test("a node that leaves a credit out of its key listing cannot hide it: the range proof is incomplete and citing refuses", async () => {
  const spec = { credits: { 105: [credit("hid1"), credit("hid2")] } };
  const ch = makeWindowChain(spec);
  const { PREFIXES } = await import("../src/voucher-proof.mjs");
  const node = windowRpc(ch, { keysPaged: (prefix, n) => (n === 105 && prefix === PREFIXES.ledgerCredits ? [] : null) });
  await assert.rejects(citeWindow(ALICE, { rpc: node.rpc, from: 100, everyBlock: true }), /incomplete_proof|not in the proof|CounterForCredits/);
});

test("tampering is invalid: dropped proof node, edited result, removed anchor, edited header, foreign anchor", async () => {
  const { c } = await cite({ credits: { 105: [credit("x")] } }, { everyBlock: true });
  const t1 = clone(c); t1.anchors[5].proof = t1.anchors[5].proof.slice(1);
  assert.equal((await verifyWindow(t1, { offline: true })).verdict, "invalid");
  const t2 = clone(c); t2.result.gap = "empty";
  assert.match(failed(await verifyWindow(t2, { offline: true })).name, /recomputed/);
  const t3 = clone(c); t3.anchors.splice(5, 1);
  const v3 = await verifyWindow(t3, { offline: true });
  assert.equal(v3.verdict, "invalid", "dropping the block with the credit changes coverage and the result");
  const t4 = clone(c); t4.headers[3].state_root = "0x" + "34".repeat(32);
  assert.match(failed(await verifyWindow(t4, { offline: true })).name, /hash/);
  const t5 = clone(c); t5.anchors[2].block_hash = "0x" + "12".repeat(32);
  assert.match(failed(await verifyWindow(t5, { offline: true })).name, /header/);
  const t6 = clone(c); t6.account = { address: BOB, account_id: BOB_ID };
  assert.equal((await verifyWindow(t6, { offline: true })).verdict, "invalid", "the same proofs read for another account give another result");
});

test("broken linkage and two blocks at one height are invalid", async () => {
  const { c } = await cite({}, { everyBlock: true });
  const other = makeWindowChain({ balance: { 100: 1n } });
  const t = clone(c);
  const hb = other.blocks.get(104);
  t.headers[4] = { hash: hb.hash, ...hb.block };
  const v = await verifyWindow(t, { offline: true });
  assert.equal(v.verdict, "invalid");
  const t2 = clone(c);
  t2.headers.push({ hash: hb.hash, ...hb.block });
  assert.equal((await verifyWindow(t2, { offline: true })).verdict, "invalid");
});

test("order independence: shuffled anchors, headers and extrinsics verify to the same result", async () => {
  const body = { 103: [signedRemark({ payload: pledgePayload(), nonce: 3 })], 106: [signedOther({ nonce: 4 })] };
  const { c, node } = await cite({ nonce: { 103: 4, 106: 5 }, body, credits: { 104: [credit("o")] }, balance: { 108: 12n * E } }, { everyBlock: true, extrinsics: ["106:0", "103:0"] });
  const s = clone(c);
  s.anchors.reverse(); s.headers.reverse(); s.extrinsics.reverse();
  s.anchors.push(s.anchors[0]); // a duplicate counts once
  const a = await verifyWindow(c, { rpcs: [node.rpc] }), b = await verifyWindow(s, { rpcs: [node.rpc] });
  assert.equal(a.verdict, "valid"); assert.equal(b.verdict, "valid");
  assert.deepEqual(a.result, b.result);
});

test("monotone evidence: more proven blocks can only turn 'empty at proven blocks' into 'empty' or 'not_empty', never the reverse", async () => {
  const scenarios = [{}, { credits: { 104: [credit("m")] } }, { balance: { 102: 11n * E } }, { balance: { 102: 11n * E, 103: 10n * E } }, { hold: { 107: 1n } }, { hold: { 107: 1n, 108: 0n } }];
  for (const [si, spec] of scenarios.entries()) {
    const ch = makeWindowChain(spec);
    const { rpc } = windowRpc(ch);
    const full = await citeWindow(ALICE, { rpc, from: 100, everyBlock: true });
    const hdrs = full.headers.map((h) => ({ number: h.number, hash: h.hash, parent_hash: h.parent_hash }));
    const snaps = full.anchors.map((a) => snapshotAt(full.headers.find((h) => h.hash === a.block_hash), a.proof, ALICE_ID));
    const rank = { empty: 2, not_empty: 2, empty_at_proven_blocks_only: 1 };
    let prev = null;
    // Grow the anchor set from the two ends to every block.
    for (let k = 2; k <= snaps.length; k++) {
      const subset = [snaps[0], ...snaps.slice(1, k - 1), snaps[snaps.length - 1]];
      const r = foldWindow({ snapshots: subset, headers: hdrs });
      if (prev === "not_empty") assert.equal(r.gap, "not_empty", `scenario ${si}`);
      if (prev) assert.ok(rank[r.gap] >= rank[prev], `${prev} -> ${r.gap} for scenario ${si}`);
      prev = r.gap;
    }
    assert.equal(prev, full.result.gap);
  }
});

test("online: a node with another block at the top height is invalid (terminal); one not finalized yet is a retry", async () => {
  const { c, ch } = await cite({}, { everyBlock: true });
  const liar = windowRpc(ch, { url: "https://rpc-x.synthetic.example", canonical: { 110: "0x" + "ab".repeat(32) } });
  assert.equal((await verifyWindow(c, { rpcs: [liar.rpc] })).verdict, "invalid");
  const slow = windowRpc(ch, { url: "https://rpc-y.synthetic.example", finalizedHeight: 105 });
  assert.equal((await verifyWindow(c, { rpcs: [slow.rpc] })).verdict, "not_finalized_on_node");
  const one = windowRpc(ch, { url: "https://rpc-z.synthetic.example" });
  const v = await verifyWindow(c, { rpcs: [one.rpc], requireSources: 2 });
  assert.equal(v.verdict, "proof_valid_finality_unchecked");
});

test("unlinked endpoints (link=false): the verifier asks the node about both ends", async () => {
  const { c, ch } = await cite({}, { link: false });
  assert.equal(c.result.linked, false);
  assert.equal(c.headers.length, 2);
  const ctl = {};
  const node = windowRpc(ch, ctl);
  assert.equal((await verifyWindow(c, { rpcs: [node.rpc] })).verdict, "valid");
  const liar = windowRpc(ch, { canonical: { 100: "0x" + "cd".repeat(32) } });
  assert.equal((await verifyWindow(c, { rpcs: [liar.rpc] })).verdict, "invalid");
});

test("limits and refusals", async () => {
  await assert.rejects(cite({ from: 100, to: 100 + MAX_DENSE_BLOCKS }, { everyBlock: true }), /at most/);
  await assert.rejects(cite({}, { from: 110 }), /lower block to a higher/);
  await assert.rejects(cite({}, { to: 111 }), /above the finalized head|no block hash|is above/);
  await assert.rejects(cite({}, { address: "not-an-address" }), /SS58/);
  const many = Array.from({ length: 257 }, (_, i) => credit(`n${i}`, { beneficiary: BOB_ID }));
  await assert.rejects(cite({ from: 100, to: 101, credits: { 100: many } }), /more than 256 pending credits/);
  await assert.rejects(cite({ creditCount: { 100: 5 } }), /CounterForCredits/);
});

test("finality: never the best head; the window ends at or below the node's finalized head", async () => {
  const ch = makeWindowChain({});
  const node = windowRpc(ch, { finalizedHeight: 106 });
  const c = await citeWindow(ALICE, { rpc: node.rpc, from: 100 });
  assert.equal(c.result.to.number, 106);
  assert.equal(c.finality.head, "finalized");
  assert.equal(c.finality.reorg_depth_assumed, 0);
  await assert.rejects(citeWindow(ALICE, { rpc: node.rpc, from: 100, to: 108 }), /above the finalized head/);
});

/* ---------- foldWindow directly: each fail-closed rule on its own ---------- */
async function denseParts(spec = {}) {
  const ch = makeWindowChain(spec);
  const { rpc } = windowRpc(ch);
  const c = await citeWindow(ALICE, { rpc, from: spec.from ?? 100, everyBlock: true });
  const headers = c.headers.map((h) => ({ number: h.number, hash: h.hash, parent_hash: h.parent_hash }));
  const snapshots = c.anchors.map((a) => snapshotAt(c.headers.find((h) => h.hash === a.block_hash), a.proof, ALICE_ID));
  return { ch, c, headers, snapshots };
}
const throwsCheck = (fn, check) => assert.throws(fn, (e) => e.check === check, check);

test("fold: a header whose parent_hash does not match the block below is a linkage error", async () => {
  const { headers, snapshots } = await denseParts();
  const bad = headers.map((h) => (h.number === 105 ? { ...h, parent_hash: "0x" + "77".repeat(32) } : h));
  throwsCheck(() => foldWindow({ snapshots, headers: bad }), "linkage");
});

test("fold: two hashes at one height (header vs snapshot, or two headers) is a conflict", async () => {
  const { headers, snapshots } = await denseParts();
  throwsCheck(() => foldWindow({ snapshots, headers: [...headers, { ...headers[4], hash: "0x" + "55".repeat(32) }] }), "conflicting_blocks");
  throwsCheck(() => foldWindow({ snapshots: [...snapshots, { ...snapshots[3], hash: "0x" + "56".repeat(32) }], headers }), "conflicting_blocks");
});

test("fold: without linked headers, proving every height is still not every_block coverage", async () => {
  const { headers, snapshots } = await denseParts();
  const r = foldWindow({ snapshots, headers: [headers[0], headers[headers.length - 1]] });
  assert.equal(r.linked, false);
  assert.equal(r.coverage, "proven_blocks");
  assert.equal(r.gap, "empty_at_proven_blocks_only");
});

test("fold: more signed extrinsics than the nonce moved is a contradiction even in endpoint mode", async () => {
  const { headers, snapshots } = await denseParts({ nonce: { 104: 4 } });
  const ends = [snapshots[0], snapshots[snapshots.length - 1]];
  const ex = (n, i) => ({ number: n, hash: headers.find((h) => h.number === n).hash, index: i, claim: null });
  assert.equal(foldWindow({ snapshots: ends, headers, extrinsics: [ex(104, 0)] }).signed_extrinsics.state, "all_accounted");
  throwsCheck(() => foldWindow({ snapshots: ends, headers, extrinsics: [ex(104, 0), ex(106, 1)] }), "nonce_contradiction");
  // Dense: the extrinsic must sit in a block where the nonce actually moved.
  throwsCheck(() => foldWindow({ snapshots, headers, extrinsics: [ex(106, 0)] }), "nonce_contradiction");
  // Outside (A, B]: block A itself does not belong to the window.
  throwsCheck(() => foldWindow({ snapshots: ends, headers, extrinsics: [ex(100, 0)] }), "extrinsic_window");
});

test("verify: a forged extrinsic signed by someone else is invalid even with a recomputed result", async () => {
  const { orderedTrie } = await import("../src/ordered-trie.mjs");
  const bobEx = signedOther({ signerId: BOB_ID, nonce: 9 });
  const spec = { nonce: { 103: 4 }, body: { 103: [bobEx] } };
  const { c, ch, headers, snapshots } = await denseParts(spec);
  const blk = ch.blocks.get(103);
  const forged = clone(c);
  forged.extrinsics = [{ block_hash: blk.hash, index: 0, extrinsic: "0x" + bobEx.toString("hex"), proof: orderedTrie(blk.body, 0).path(0) }];
  forged.result = clone(foldWindow({ snapshots, headers, extrinsics: [{ number: 103, hash: blk.hash, index: 0, claim: null }] }));
  const v = await verifyWindow(forged, { offline: true });
  assert.equal(v.verdict, "invalid");
  assert.match(failed(v).name, /signer/);
});
