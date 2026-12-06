// Claim basis (0.9.0): windowed voucher samples, a recomputed sizing basis,
// finalized remarks (bind / pledge) proven by extrinsics_root inclusion, and the
// verdicts. Synthetic chain with public dev keys; adversarial cases throughout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  citeClaimBasis, verifyClaimBasis, foldBasis, remarkView, publicHttpsUrl, BasisError,
  CLAIM_BASIS_SCHEMA, MAX_SAMPLES, MAX_SPACING,
} from "../src/claim-basis.mjs";
import { citeVouchers } from "../src/chain-proof.mjs";
import { readClaimExtrinsic } from "../src/claim-remark.mjs";
import {
  makeChain, chainRpc, signedRemark, inherent, bindPayload, pledgePayload,
  ALICE, ALICE_ID, BOB_ID, SYN_GENESIS, EVM_A, EVM_B,
} from "./helpers/synthetic-chain.mjs";

const E = 10n ** 18n;
const clone = (x) => structuredClone(x);
const h = (s) => "0x" + createHash("sha256").update(s).digest("hex");
const failed = (r) => r.checks.find((c) => !c.ok)?.name;
const shuffle = (xs) => [...xs].reverse();
const RPC_METHODS = new Set(["chain_getFinalizedHead", "chain_getHeader", "chain_getBlockHash", "chain_getBlock", "state_getReadProof", "state_getRuntimeVersion", "state_getKeysPaged",
  // 0.13.0: the :code blob to execute locally, the node metadata it is cross-checked against, the node's chain spec (if exposed).
  "state_getStorage", "state_getMetadata", "sync_state_genSyncSpec"]);

const HEIGHTS = [1000, 1600, 2200];
function standard(extra = {}) {
  return makeChain({ heights: HEIGHTS, balance: { 1000: 8n * E, 1600: 10n * E, 2200: 12n * E }, ...extra });
}
async function cite(chain, opts = {}, ctl = {}) {
  const node = chainRpc(chain, ctl);
  const c = await citeClaimBasis(opts.address ?? ALICE, { rpc: node.rpc, samples: 3, spacing: 600, ...opts });
  return { c, node, chain };
}
const verifyOn = (c, chain, ctl = {}, o = {}) => verifyClaimBasis(c, { rpcs: [chainRpc(chain, ctl).rpc], ...o });

/* --------------------------------- happy path ----------------------------- */
test("cite: three finalized samples 600 blocks apart; basis is the window minimum; verifies online as valid", async () => {
  const { c, chain } = await cite(standard());
  assert.equal(c.schema, CLAIM_BASIS_SCHEMA);
  assert.deepEqual(c.samples.map((s) => s.block.number), [1000, 1600, 2200]);
  assert.equal(c.basis.window.span_blocks, 1200);
  assert.equal(c.basis.window.min_spacing_blocks, 600);
  assert.equal(c.basis.legs.agent.min_vouchers, "8");
  assert.equal(c.basis.legs.agent.latest_vouchers, "12");
  assert.equal(c.basis.legs.agent.non_decreasing, true);
  assert.equal(c.basis.sizing.basis_vouchers, "8");
  assert.equal(c.basis.sizing.confidence, "windowed");
  assert.equal(c.finality.gadget.includes("AlephBFT"), true);
  assert.equal(c.finality.reorg_depth_assumed, 0);
  const v = await verifyOn(c, chain);
  assert.equal(v.verdict, "valid");
  assert.equal(v.terminal, true);
  assert.deepEqual(v.basis, c.basis);
  assert.equal(v.finality_sources.confirmed, 1);
});
test("offline verification passes every check except finality and says so (retry, not terminal)", async () => {
  const { c } = await cite(standard());
  const v = await verifyClaimBasis(c, { offline: true });
  assert.equal(v.verdict, "proof_valid_finality_unchecked");
  assert.equal(v.terminal, false);
  assert.equal(failed(v), "finality");
  assert.ok(v.checks.filter((x) => !x.ok).length === 1);
});
test("a window minimum beats a one-block spike: a balance that is high only in the newest block does not size the claim", async () => {
  const { c } = await cite(makeChain({ heights: HEIGHTS, balance: { 1000: 12n * E, 1600: 3n * E, 2200: 12n * E } }));
  assert.equal(c.basis.sizing.basis_vouchers, "3");
  assert.equal(c.basis.legs.agent.latest_vouchers, "12");
  assert.equal(c.basis.legs.agent.non_decreasing, false);
});
test("vouchers on hold are reported, never added to the sizing figure", async () => {
  const { c } = await cite(makeChain({ heights: HEIGHTS, balance: { 1000: 8n * E, 1600: 8n * E, 2200: 8n * E }, hold: { 2200: 4n * E } }));
  assert.equal(c.basis.sizing.basis_vouchers, "8");
  assert.equal(c.basis.legs.agent.on_hold_latest_units, (4n * E).toString());
  assert.equal(c.basis.legs.agent.on_hold_max_units, (4n * E).toString());
});
test("a single sample is labelled single_block, not windowed", async () => {
  const { c, chain } = await cite(standard(), { samples: 1 });
  assert.equal(c.basis.sizing.confidence, "single_block");
  assert.equal(c.basis.window.min_spacing_blocks, null);
  assert.equal((await verifyOn(c, chain)).verdict, "valid");
});
test("read-only: the prover and verifier use only chain/state read methods", async () => {
  const chain = makeChain({ heights: HEIGHTS, balance: {}, body: { 2200: [inherent(1), signedRemark({ payload: bindPayload() })] } });
  const ctl = {};
  const node = chainRpc(chain, ctl);
  const c = await citeClaimBasis(ALICE, { rpc: node.rpc, samples: 3, spacing: 600, remarks: ["2200:1"] });
  await verifyClaimBasis(c, { rpcs: [node.rpc] });
  assert.ok(Object.keys(ctl.calls).every((m) => RPC_METHODS.has(m)), Object.keys(ctl.calls).join(","));
});

/* ----------------------------- order independence ------------------------- */
test("order independent: shuffling samples and remarks in the citation changes nothing", async () => {
  const chain = makeChain({ heights: HEIGHTS, balance: { 1000: 8n * E, 1600: 10n * E, 2200: 12n * E }, body: { 1600: [inherent(1), signedRemark({ payload: pledgePayload({ noteId: h("n1") }) })], 2200: [inherent(2), signedRemark({ payload: bindPayload() }), signedRemark({ payload: pledgePayload({ noteId: h("n2") }), nonce: 1 })] } });
  const { c } = await cite(chain, { remarks: ["2200:1", "2200:2", "1600:1"] });
  assert.equal(c.remarks.length, 3);
  const d = clone(c); d.samples = shuffle(d.samples); d.remarks = shuffle(d.remarks);
  const v = await verifyOn(d, chain);
  assert.equal(v.verdict, "valid");
  assert.deepEqual(v.basis, c.basis);
  assert.deepEqual(v.liens, c.liens);
  assert.deepEqual(v.binding, c.binding);
});
test("foldBasis: every permutation of the samples and duplicates give the same basis", async () => {
  const { c } = await cite(standard());
  const fold = c.samples.map((s) => ({ number: s.block.number, hash: s.block.hash, time: s.block.time, spec_version: s.chain.spec_version, legs: Object.fromEntries(Object.entries(s.vouchers.legs).map(([l, v]) => [l, { instrument: v.instrument, balance: BigInt(v.balance), on_hold: BigInt(v.on_hold) }])) }));
  const ref = JSON.stringify(foldBasis(fold));
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  for (const p of perms) assert.equal(JSON.stringify(foldBasis(p.map((i) => fold[i]))), ref);
  assert.equal(JSON.stringify(foldBasis([...fold, fold[1], fold[0]])), ref, "the same block twice counts once");
});

/* --------------------------------- adversarial ---------------------------- */
test("adversarial: tampering with a sample's proven balance, the basis, or the sizing figure is invalid", async () => {
  const { c } = await cite(standard());
  const a = clone(c); a.samples[1].items.find((i) => i.kind === "assets_account").value = "0x" + "00".repeat(18);
  assert.equal((await verifyClaimBasis(a, { offline: true })).verdict, "invalid");
  const b = clone(c); b.basis.sizing.basis_units = (99n * E).toString(); b.basis.sizing.basis_vouchers = "99";
  const rb = await verifyClaimBasis(b, { offline: true });
  assert.equal(rb.verdict, "invalid");
  assert.equal(failed(rb), "basis: recomputed");
  const d = clone(c); d.basis.legs.agent.min_units = (E * 100n).toString();
  assert.equal((await verifyClaimBasis(d, { offline: true })).verdict, "invalid");
});
test("adversarial: a sample for another account is refused (the basis is for one account)", async () => {
  const chain = standard();
  const { c } = await cite(chain);
  const bob = await citeVouchers("5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty", { rpc: chainRpc(chain).rpc, at: c.samples[0].block.hash });
  const d = clone(c); d.samples[0] = bob;
  const r = await verifyClaimBasis(d, { offline: true });
  assert.equal(r.verdict, "invalid");
  assert.match(failed(r), /account|citation/);
});
test("adversarial: two different blocks at one height make the citation invalid, never 'pick one'", async () => {
  const a = standard(), b = makeChain({ heights: HEIGHTS, balance: { 1000: 8n * E, 1600: 1n * E, 2200: 12n * E } });
  const { c } = await cite(a);
  const { c: other } = await cite(b);
  assert.equal(c.samples[0].block.hash, other.samples[0].block.hash, "same first block");
  assert.notEqual(c.samples[1].block.hash, other.samples[1].block.hash, "different block at the same height");
  const d = clone(c); d.samples.push(other.samples[1]);
  const r = await verifyClaimBasis(d, { offline: true });
  assert.equal(r.verdict, "invalid");
  assert.match(failed(r), /conflicting_blocks/);
  assert.throws(() => foldBasis([{ number: 5, hash: h("a"), time: null, spec_version: 1, legs: {} }, { number: 5, hash: h("b"), time: null, spec_version: 1, legs: {} }]), (e) => e instanceof BasisError && e.check === "conflicting_blocks");
});
test("adversarial: a runtime upgrade inside the window is refused by the prover and invalid for the verifier", async () => {
  const chain = makeChain({ heights: HEIGHTS, specVersion: { 2200: 1014043 } });
  await assert.rejects(cite(chain), /runtime version changed/);
  const { c } = await cite(standard());
  const d = clone(c); d.samples[2].chain.spec_version = 1014043;
  const r = await verifyClaimBasis(d, { offline: true });
  assert.equal(r.verdict, "invalid");
  // 0.13.0: the sample's own check catches it first (its chain label must be its executed runtime's).
  assert.match(failed(r), /spec_version_uniform|samples\[2\]: citation/);
  assert.match(JSON.stringify(r.checks), /chain label|spec_version_uniform/);
});
test("adversarial: block time that does not increase with height is refused", async () => {
  await assert.rejects(cite(makeChain({ heights: HEIGHTS, time: { 1600: 1_764_000_000_000 } })), /block time does not increase/);
});
test("adversarial: a different instrument set between samples cannot be folded", () => {
  const leg = (i) => ({ agent: { instrument: h(i), balance: 1n, on_hold: 0n } });
  assert.throws(() => foldBasis([
    { number: 1, hash: h("1"), time: null, spec_version: 1, legs: leg("x") },
    { number: 2, hash: h("2"), time: null, spec_version: 1, legs: leg("y") },
  ]), (e) => e.check === "instruments_uniform");
  assert.throws(() => foldBasis([]), (e) => e.check === "samples");
});
test("adversarial: a sample on a different genesis is invalid", async () => {
  const { c } = await cite(standard());
  const d = clone(c); d.samples[0].chain.genesis_hash = h("another-chain");
  assert.equal((await verifyClaimBasis(d, { offline: true })).verdict, "invalid");
});
test("adversarial: malformed citations are invalid, not exceptions", async () => {
  const { c } = await cite(standard());
  for (const bad of [null, "x", {}, { ...c, schema: "nope" }, { ...c, samples: [] }, { ...c, samples: new Array(MAX_SAMPLES + 1).fill(c.samples[0]) }, { ...c, account: { address: ALICE, account_id: "0x" + "11".repeat(32) } }, { ...c, finality: { head: "best" } }, { ...c, basis: null }, { ...c, remarks: "x" }, { ...c, samples: [{ schema: "flop-voucher-tracker/citation@1" }] }]) {
    const r = await verifyClaimBasis(bad, { offline: true });
    assert.equal(r.verdict, "invalid");
  }
});

/* ------------------------------ finality verdicts ------------------------- */
test("finality: a node that has not finalized the newest block says retry; once it has, valid; the verdicts are the same set as verify_citation", async () => {
  const { c, chain } = await cite(standard());
  const behind = await verifyOn(c, chain, { finalizedHeight: 1600 });
  assert.equal(behind.verdict, "not_finalized_on_node");
  assert.equal(behind.terminal, false);
  const caught = await verifyOn(c, chain, {});
  assert.equal(caught.verdict, "valid");
});
test("finality: a different canonical block at a cited height is terminal invalid", async () => {
  const { c, chain } = await cite(standard());
  const r = await verifyOn(c, chain, { canonical: { 1600: h("fork") } });
  assert.equal(r.verdict, "invalid");
  assert.equal(r.terminal, true);
  assert.match(r.finality_sources.nodes[0].detail, /#1600/);
});
test("finality: a node on another chain is invalid; a node that cannot answer is retry", async () => {
  const { c, chain } = await cite(standard());
  assert.equal((await verifyOn(c, chain, { genesis: h("other") })).verdict, "invalid");
  assert.equal((await verifyOn(c, chain, { down: true })).verdict, "proof_valid_finality_unchecked");
  assert.equal((await verifyClaimBasis(c, { rpcs: [] })).verdict, "proof_valid_finality_unchecked");
});
test("terminal verdicts never downgrade: invalid stays invalid whatever a later node says, valid is only ever withdrawn by a contradicting node (invalid), never by silence", async () => {
  const { c, chain } = await cite(standard());
  const bad = clone(c); bad.basis.sizing.basis_vouchers = "9999";
  for (let i = 0; i < 3; i++) assert.equal((await verifyOn(bad, chain)).verdict, "invalid");
  assert.equal((await verifyOn(c, chain)).verdict, "valid");
  assert.equal((await verifyOn(c, chain, { down: true })).verdict, "proof_valid_finality_unchecked", "a silent node is a retry, not a verdict about the blocks");
  assert.equal((await verifyOn(c, chain, { canonical: { 2200: h("fork") } })).verdict, "invalid");
});

/* ------------------------------- two sources ------------------------------ */
test("two independent RPCs: both confirm -> valid with 2 sources; one contradicts -> invalid; one behind -> retry; one down -> retry", async () => {
  const { c, chain } = await cite(standard());
  const a = (ctl = {}) => chainRpc(chain, { url: "https://rpc-a.synthetic.example", ...ctl }).rpc;
  const b = (ctl = {}) => chainRpc(chain, { url: "https://rpc-b.synthetic.example", ...ctl }).rpc;
  const ok = await verifyClaimBasis(c, { rpcs: [a(), b()], requireSources: 2 });
  assert.equal(ok.verdict, "valid");
  assert.equal(ok.finality_sources.confirmed, 2);
  assert.equal((await verifyClaimBasis(c, { rpcs: [a(), b({ canonical: { 1000: h("fork") } })], requireSources: 2 })).verdict, "invalid");
  assert.equal((await verifyClaimBasis(c, { rpcs: [a(), b({ finalizedHeight: 1000 })], requireSources: 2 })).verdict, "not_finalized_on_node");
  assert.equal((await verifyClaimBasis(c, { rpcs: [a(), b({ down: true })], requireSources: 2 })).verdict, "proof_valid_finality_unchecked");
  assert.equal((await verifyClaimBasis(c, { rpcs: [a()], requireSources: 2 })).verdict, "proof_valid_finality_unchecked");
});
test("two sources must be distinct hosts: the same host twice counts once", async () => {
  const { c, chain } = await cite(standard());
  const a1 = chainRpc(chain, { url: "https://rpc-a.synthetic.example" }).rpc, a2 = chainRpc(chain, { url: "https://rpc-a.synthetic.example/other" }).rpc;
  const r = await verifyClaimBasis(c, { rpcs: [a1, a2], requireSources: 2 });
  assert.equal(r.verdict, "proof_valid_finality_unchecked");
  assert.equal(r.finality_sources.nodes.length, 1);
});
test("cite with a cross-check node: agreement is recorded; disagreement is a refusal; a down node is recorded, not fatal", async () => {
  const chain = standard();
  const a = chainRpc(chain, { url: "https://rpc-a.synthetic.example" });
  const agree = await citeClaimBasis(ALICE, { rpc: a.rpc, crossRpcs: [chainRpc(chain, { url: "https://rpc-b.synthetic.example" }).rpc], samples: 3, spacing: 600 });
  assert.deepEqual(agree.sources.map((s) => [s.role, s.verdict]), [["primary", "valid"], ["cross-check", "valid"]]);
  await assert.rejects(citeClaimBasis(ALICE, { rpc: a.rpc, crossRpcs: [chainRpc(chain, { url: "https://rpc-b.synthetic.example", canonical: { 1600: h("fork") } }).rpc], samples: 3, spacing: 600 }), /disagrees about block #1600/);
  const down = await citeClaimBasis(ALICE, { rpc: a.rpc, crossRpcs: [chainRpc(chain, { url: "https://rpc-b.synthetic.example", down: true }).rpc], samples: 3, spacing: 600 });
  assert.equal(down.sources[1].verdict, "proof_valid_finality_unchecked");
  const same = await citeClaimBasis(ALICE, { rpc: a.rpc, crossRpcs: [chainRpc(chain, { url: "https://rpc-a.synthetic.example/x" }).rpc], samples: 3, spacing: 600 });
  assert.equal(same.sources.length, 1, "same host as the primary is not a second source");
});

/* ---------------------------------- remarks ------------------------------- */
function remarkChain(extraBody = {}, layout = 0) {
  return makeChain({
    heights: HEIGHTS, layout, balance: { 1000: 8n * E, 1600: 10n * E, 2200: 12n * E },
    body: {
      1600: [inherent(1), signedRemark({ payload: pledgePayload({ noteId: h("n1") }) })],
      2200: [inherent(2), signedRemark({ payload: bindPayload() }), signedRemark({ payload: pledgePayload({ noteId: h("n2"), nonce: 3 }), nonce: 1, callIndex: 0 }), signedRemark({ signerId: BOB_ID, payload: pledgePayload({ noteId: h("bob") }) })],
      ...extraBody,
    },
  });
}
test("remarks: a bind and two pledges are proven; binding and liens come out block-dated", async () => {
  const chain = remarkChain();
  const { c } = await cite(chain, { remarks: ["2200:1", "2200:2", "1600:1"] });
  assert.equal(c.remark_hints_rejected.length, 0);
  assert.equal(c.binding.current.evm_address, EVM_A);
  assert.equal(c.binding.current.block_number, 2200);
  assert.deepEqual(c.liens.ordered.map((l) => [l.priority, l.block_number, l.note_id]), [[1, 1600, h("n1")], [2, 2200, h("n2")]]);
  const v = await verifyOn(c, chain);
  assert.equal(v.verdict, "valid");
  assert.equal(v.checks.filter((x) => /inclusion$/.test(x.name)).length, 3);
});
test("remarks: block number or hash both work as hints; LayoutV1 bodies verify too", async () => {
  for (const layout of [0, 1]) {
    const chain = remarkChain({}, layout);
    const hash = chain.blocks.get(1600).hash;
    const { c } = await cite(chain, { remarks: [`${hash}:1`] });
    assert.equal(c.remarks.length, 1, `layout ${layout}`);
    assert.equal((await verifyOn(c, chain)).verdict, "valid");
  }
});
test("remarks: hints are never trusted: someone else's remark, an inherent, an out-of-range index, a wrong chain, a future block and junk are listed as rejected", async () => {
  const chain = remarkChain({ 1600: [inherent(1), signedRemark({ payload: pledgePayload({ genesis: h("other") }) }), signedRemark({ payload: pledgePayload({ noteId: h("n1") }) })] });
  const { c } = await cite(chain, { remarks: ["2200:3", "2200:0", "2200:9", "1600:1", "99999:0"] });
  assert.equal(c.remarks.length, 0);
  const reasons = Object.fromEntries(c.remark_hints_rejected.map((r) => [r.hint, r.reason]));
  assert.match(reasons["2200:3"], /different account/);
  assert.match(reasons["2200:0"], /signed v4/);
  assert.match(reasons["2200:9"], /no index 9/);
  assert.match(reasons["1600:1"], /different chain/);
  assert.match(reasons["99999:0"], /above the finalized head/);
  await assert.rejects(cite(chain, { remarks: ["junk"] }), /remark hint/);
  await assert.rejects(cite(chain, { remarks: ["1:2:3"] }), /remark hint/);
});
test("remarks: a body that does not reproduce the header's extrinsics_root is rejected", async () => {
  const chain = remarkChain();
  chain.blocks.get(2200).body = [inherent(5), ...chain.blocks.get(2200).body.slice(1)];
  const { c } = await cite(chain, { remarks: ["2200:1"] });
  assert.equal(c.remarks.length, 0);
  assert.match(c.remark_hints_rejected[0].reason, /extrinsics_root/);
});
test("adversarial: tampered remark evidence is invalid (another extrinsic, edited payload, edited binding, someone else's signature, other chain)", async () => {
  const chain = remarkChain();
  const { c } = await cite(chain, { remarks: ["2200:1", "1600:1"] });
  const bind = (x) => x.remarks.findIndex((r) => r.index === 1 && r.block.number === 2200);
  // swap in Bob's extrinsic with the old proof
  const a = clone(c); a.remarks[bind(a)].extrinsic = "0x" + Buffer.from(chain.blocks.get(2200).body[3]).toString("hex");
  assert.match(failed(await verifyClaimBasis(a, { offline: true })), /inclusion/);
  // edit the recorded payload
  const b = clone(c); b.remarks[bind(b)].payload = b.remarks[bind(b)].payload.replace(/.$/, "f");
  assert.equal((await verifyClaimBasis(b, { offline: true })).verdict, "invalid");
  // edit the binding the citation reports
  const d = clone(c); d.binding.current.evm_address = EVM_B;
  assert.equal(failed(await verifyClaimBasis(d, { offline: true })), "remarks: binding and liens");
  // header fields no longer hash to the cited block hash
  const e = clone(c); e.remarks[0].block.state_root = h("x");
  assert.match(failed(await verifyClaimBasis(e, { offline: true })), /header_hash/);
  // drop a lien from the report
  const f = clone(c); f.liens.ordered = [];
  assert.equal((await verifyClaimBasis(f, { offline: true })).verdict, "invalid");
});
test("adversarial: a remark from another account is invalid even with a valid inclusion proof", async () => {
  const chain = remarkChain();
  const { c } = await cite(chain, { remarks: ["2200:1"] });
  const bobEx = Buffer.from(chain.blocks.get(2200).body[3]);
  const d = clone(c);
  d.remarks[0].index = 3; d.remarks[0].extrinsic = "0x" + bobEx.toString("hex"); d.remarks[0].proof = chain.blocks.get(2200).trie.path(3);
  const r = await verifyClaimBasis(d, { offline: true });
  assert.equal(r.verdict, "invalid");
  assert.match(failed(r), /signer|recorded/);
});
test("adversarial: a genuinely included remark from another account, with every recorded field and the binding rewritten to match, is still invalid (signer check alone)", async () => {
  const chain = remarkChain();
  const { c } = await cite(chain, { remarks: ["2200:1"] });
  const bobEx = Buffer.from(chain.blocks.get(2200).body[3]);
  const read = readClaimExtrinsic(bobEx);
  assert.equal(read.ok, true);
  const d = clone(c);
  Object.assign(d.remarks[0], { index: 3, extrinsic: "0x" + bobEx.toString("hex"), proof: chain.blocks.get(2200).trie.path(3), payload: read.payload, call: read.call, remark: read.remark });
  const view = remarkView([{ remark: read.remark, block_number: 2200, block_hash: chain.blocks.get(2200).hash, index: 3 }], d.basis.window.last_block.number);
  d.binding = view.binding; d.liens = view.liens;
  const r = await verifyClaimBasis(d, { offline: true });
  assert.equal(r.verdict, "invalid");
  assert.match(failed(r), /signer/);
});
test("adversarial: a remark block at the same height as a sample but with a different hash is invalid", async () => {
  const chain = remarkChain();
  const { c } = await cite(chain, { remarks: ["1600:1"] });
  const fork = remarkChain({ 1600: [inherent(1), signedRemark({ payload: pledgePayload({ noteId: h("n1") }) }), inherent(9)] });
  const { c: forked } = await cite(fork, { remarks: ["1600:1"] });
  const d = clone(c); d.remarks = forked.remarks;
  const r = await verifyClaimBasis(d, { offline: true });
  assert.equal(r.verdict, "invalid");
  assert.equal(failed(r), "blocks: one per height");
});
test("adversarial: online, a node that does not know a remark's block does not confirm it (retry or invalid, never valid)", async () => {
  const chain = remarkChain();
  const { c } = await cite(chain, { remarks: ["1600:1"] });
  const other = remarkChain({ 1600: [inherent(1), signedRemark({ payload: pledgePayload({ noteId: h("n1") }) }), inherent(9)] });
  const r = await verifyClaimBasis(c, { rpcs: [chainRpc(other).rpc] });
  assert.notEqual(r.verdict, "valid");
});
test("remarkView: bind history and a later bind do not rewrite the binding at an earlier block", () => {
  const mk = (action, block, index, remark = {}) => ({ remark: { action, evm_address: EVM_A, contract: "0x" + "00".repeat(20), evm_chain_id: "998", nonce: "1", genesis: SYN_GENESIS, ...(action === "pledge" ? { note_id: h(`n${block}${index}`) } : {}), ...remark }, block_number: block, block_hash: h(`b${block}`), index });
  const v = remarkView([mk("bind", 2000, 0, { evm_address: EVM_B }), mk("bind", 1000, 0)], 1500);
  assert.equal(v.binding.current.evm_address, EVM_A);
  assert.equal(v.binding.history.length, 2);
  assert.throws(() => remarkView([{ ...mk("bind", 5, 0), block_hash: h("a") }, { ...mk("pledge", 5, 1), block_hash: h("b") }], 10), (e) => e.check === "conflicting_blocks");
});

/* ---------------------------------- limits -------------------------------- */
test("limits and bad input: samples, spacing, window below block 1, address, too many hints, pruned state", async () => {
  const chain = standard();
  const node = chainRpc(chain).rpc;
  await assert.rejects(citeClaimBasis(ALICE, { rpc: node, samples: 0 }), /samples must/);
  await assert.rejects(citeClaimBasis(ALICE, { rpc: node, samples: MAX_SAMPLES + 1 }), /samples must/);
  await assert.rejects(citeClaimBasis(ALICE, { rpc: node, samples: 2, spacing: 0 }), /spacing must/);
  await assert.rejects(citeClaimBasis(ALICE, { rpc: node, samples: 2, spacing: MAX_SPACING + 1 }), /spacing must/);
  await assert.rejects(citeClaimBasis(ALICE, { rpc: node, samples: 5, spacing: 600 }), /go below block 1|no block hash/);
  await assert.rejects(citeClaimBasis("not-an-address", { rpc: node }), /SS58/);
  await assert.rejects(citeClaimBasis(ALICE, { rpc: node, samples: 1, remarks: Array.from({ length: 17 }, (_, i) => `1000:${i}`) }), /at most 16/);
  await assert.rejects(cite(chain, {}, { noState: [1600] }), /State already discarded/);
  await assert.rejects(cite(chain, {}, { finalizedHeight: undefined, down: true }), /429|Too many/);
});
test("finalized only: the newest sample is the node's finalized head, never a later block", async () => {
  const chain = makeChain({ heights: [1000, 1600, 2200, 2300] });
  const { c } = await cite(chain, {}, { finalizedHeight: 2200 });
  assert.equal(c.samples[2].block.number, 2200);
  assert.equal(c.finality.head, "finalized");
});
test("claim text and account are pinned: the citation says which account and which blocks", async () => {
  const { c } = await cite(standard());
  assert.equal(c.account.address, ALICE);
  assert.equal(c.account.account_id, ALICE_ID);
  assert.match(c.claim, /3 finalized voucher samples from #1000 to #2200/);
  assert.equal(c.chain.genesis_hash, SYN_GENESIS);
});

/* -------------------------------- URL guard -------------------------------- */
test("publicHttpsUrl: public https only (no http, localhost, private or link-local IPs, credentials, odd ports)", () => {
  assert.equal(publicHttpsUrl("https://testnet.flop.network").ok, true);
  assert.equal(publicHttpsUrl("https://rpc.example.org/path/").url, "https://rpc.example.org/path");
  for (const bad of ["http://testnet.flop.network", "ftp://x", "not a url", "https://localhost", "https://foo.localhost", "https://127.0.0.1", "https://10.0.0.5", "https://192.168.1.1", "https://172.16.0.1", "https://169.254.169.254", "https://100.64.0.1", "https://0.0.0.0", "https://[::1]", "https://user:pw" + "@" + "rpc.example.org", "https://rpc.example.org:8545", "https://metadata.internal", "https://printer.local", "https://224.0.0.1"]) {
    assert.equal(publicHttpsUrl(bad).ok, false, bad);
  }
});
