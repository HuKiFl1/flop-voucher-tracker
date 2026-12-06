// 0.11.0 events mode: a System::Events storage proof at every block of a
// window, decoded with metadata pinned per spec version. All synthetic: made-up
// genesis and runtime metadata, public dev keys, no real accounts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeWindowChain, windowRpc, credit, ALICE, ALICE_ID, BOB_ID, INSTR } from "./helpers/synthetic-window.mjs";
import { syntheticMetadata } from "./helpers/synthetic-metadata.mjs";
import { citeWindow, verifyWindow, foldWindow, clearMetadataCache, WINDOW_SCHEMA, WINDOW_EVENTS_SCHEMA } from "../src/window-proof.mjs";
import { foldEvents, MAX_EVENT_BLOCKS } from "../src/events-proof.mjs";
import { toHex } from "../src/hashing.mjs";

const E = 10n ** 18n;
const clone = (x) => JSON.parse(JSON.stringify(x));
const failed = (v) => v.checks.find((c) => !c.ok);
const issued = (n, units, who = ALICE_ID, ext = 1) => [
  { pallet: "Ledger", event: "Issued", phase: ext, fields: { instrument: INSTR.agent, beneficiary: who, units } },
  { pallet: "Assets", event: "Issued", phase: ext, fields: { asset_id: INSTR.agent, owner: who, amount: units } },
];
const transferOut = (units, to = BOB_ID, ext = 2) => [
  { pallet: "Ledger", event: "Transferred", phase: ext, fields: { instrument: INSTR.agent, from: ALICE_ID, to, units } },
  { pallet: "Assets", event: "Transferred", phase: ext, fields: { asset_id: INSTR.agent, from: ALICE_ID, to, amount: units } },
];
async function cite(spec, opts = {}, ctl = {}) {
  const ch = makeWindowChain(spec);
  const node = windowRpc(ch, ctl);
  const c = await citeWindow(opts.address ?? ALICE, { rpc: node.rpc, from: spec.from ?? 100, events: true, ...opts });
  return { ch, node, c };
}

test("quiet window: every block's Events proven and decoded -> complete_empty, gap empty, verifies online", async () => {
  const { c, node } = await cite({});
  assert.equal(c.schema, WINDOW_EVENTS_SCHEMA);
  assert.equal(c.events.proofs.length, 10);
  assert.equal(c.events.metadata.length, 1);
  assert.equal(c.events.metadata[0].known_release_pin, false); // synthetic runtime
  const ev = c.result.events;
  assert.equal(ev.verdict, "complete_empty");
  assert.equal(ev.blocks_in_window, 10); assert.equal(ev.blocks_proven, 10); assert.equal(ev.events_decoded, 10);
  assert.deepEqual(ev.missing, []);
  assert.equal(c.result.gap, "empty");
  assert.equal(c.result.coverage, "every_block_events");
  assert.ok(Object.values(ev.reconcile).every((r) => r.state === "reconciled"));
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
  assert.ok(v.checks.some((x) => x.name === "events: storage proofs" && x.ok));
});

test("the reviewer's case: vouchers issued and transferred out inside one block net to zero in state; 0.10 every_block says empty, events say not_empty", async () => {
  const spec = { events: { 104: [...issued(104, 2n * E), ...transferOut(2n * E)] } };
  const dense = await citeWindow(ALICE, { rpc: windowRpc(makeWindowChain(spec)).rpc, from: 100, everyBlock: true });
  assert.equal(dense.result.gap, "empty"); // what state roots alone can say
  const { c } = await cite(spec);
  assert.equal(c.result.gap, "not_empty");
  assert.equal(c.result.events.verdict, "not_empty");
  assert.deepEqual(c.result.events.findings.map((f) => [f.block, f.kind]), [[104, "credit_issued"], [104, "asset_issued"], [104, "voucher_transfer_out"], [104, "asset_transferred"]]);
  assert.equal(c.result.events.reconcile.agent.state, "reconciled"); // +2 -2 = 0, matches the unchanged balance
  assert.equal(c.result.events.findings[2].counterparty, BOB_ID);
});

test("a pending credit that lands and settles between two samples: Credited then Issued, Ledger::Credits empty at both ends", async () => {
  const cr = credit("between");
  const spec = { credits: { 103: [cr] }, balance: { 105: 12n * E }, events: {
    103: [{ pallet: "Ledger", event: "Credited", phase: 1, fields: { instrument: INSTR.agent, beneficiary: ALICE_ID, units: 2n * E, replay_key: cr.v.receipt } }],
    105: issued(105, 2n * E),
  } };
  const { c } = await cite(spec);
  const k = c.result.events.findings.map((f) => `${f.block}:${f.kind}`);
  assert.deepEqual(k, ["103:credit_pending", "105:credit_issued", "105:asset_issued"]);
  assert.equal(c.result.events.findings[0].replay_key, cr.v.receipt);
  assert.equal(c.result.events.reconcile.agent.state, "reconciled");
});

test("a block the node will not prove is named: incomplete_proof, never empty; the honest citation still verifies", async () => {
  const { c, node } = await cite({}, { retries: 0 }, { failEvents: { 104: true } });
  assert.equal(c.result.events.verdict, "incomplete_proof");
  assert.deepEqual(c.result.events.missing.map((m) => m.block), [104]);
  assert.equal(c.result.gap, "empty_at_proven_blocks_only");
  assert.match(c.result.open[0], /#104/);
  assert.deepEqual(c.events.failed.map((f) => f.block), [104]);
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid");
});

test("undecodable events, or EventCount that disagrees, make that block missing (fail closed)", async () => {
  const garbage = Buffer.from([4, 0, 0, 0, 0, 0, 152, 99]);
  const a = await cite({ rawEvents: { 106: garbage }, eventCount: { 106: 1 } });
  assert.equal(a.c.result.events.verdict, "incomplete_proof");
  assert.match(a.c.result.events.missing[0].reason, /undecodable/);
  const b = await cite({ eventCount: { 107: 3 } });
  assert.deepEqual(b.c.result.events.missing.map((m) => [m.block, /EventCount is 3/.test(m.reason)]), [[107, true]]);
});

test("a balance that moves with no matching event is unreconciled -> incomplete_proof (events are not the whole story)", async () => {
  const { c } = await cite({ balance: { 105: 13n * E } });
  assert.equal(c.result.events.verdict, "incomplete_proof");
  assert.deepEqual(c.result.events.unreconciled_legs, ["agent"]);
  assert.equal(c.result.events.complete, false);
  assert.equal(c.result.gap, "not_empty"); // the endpoint state change is still a finding
  assert.ok(c.result.open.some((o) => /different amount than the events/.test(o)));
});

test("holds and unknown asset events: reported, balance reconciliation not claimed; Ledger hold events are counted as unattributed", async () => {
  const { c } = await cite({ events: {
    103: [{ pallet: "Holder", event: "Held", phase: 1, fields: { who: ALICE_ID, asset_id: INSTR.agent, amount: 1n * E } }, { pallet: "Ledger", event: "Reserved", phase: 1, fields: { hold: "0x" + "77".repeat(32), units: 1n * E } }],
    104: [{ pallet: "Assets", event: "Mystery", phase: 1, fields: { asset_id: INSTR.miner_inference_fee, who: ALICE_ID, amount: 5n } }],
  } });
  const ev = c.result.events;
  assert.deepEqual(ev.findings.map((f) => f.kind), ["hold_held", "asset_mystery"]);
  assert.equal(ev.reconcile.agent.state, "not_checked");
  assert.equal(ev.reconcile.miner_inference_fee.state, "not_checked");
  assert.equal(ev.ledger_hold_events_unattributed, 1);
  assert.ok(c.result.open.some((o) => /keyed by hold id/.test(o)));
});

test("events naming the account outside vouchers are mentions, not findings; other accounts' credits are not this account's", async () => {
  const { c } = await cite({ events: { 102: [{ pallet: "System", event: "NewAccount", phase: 0, fields: { account: ALICE_ID } }, ...issued(102, 1n * E, BOB_ID)] } });
  assert.equal(c.result.events.verdict, "complete_empty");
  assert.deepEqual(c.result.events.mentions.map((m) => `${m.block}:${m.pallet}.${m.event}`), ["102:System.NewAccount"]);
  assert.equal(c.result.gap, "empty");
});

test("tampering is invalid: dropped events proof, dropped proof node, edited verdict, foreign block, moved pin", async () => {
  const { c, node } = await cite({ events: { 105: issued(105, 2n * E) }, balance: { 105: 12n * E } });
  const rpcs = [node.rpc];
  const drop = clone(c); drop.events.proofs = drop.events.proofs.filter((p) => p.block_hash !== c.headers.find((h) => h.number === 105).hash);
  let v = await verifyWindow(drop, { rpcs });
  assert.equal(v.verdict, "invalid"); assert.equal(failed(v).name, "window: recomputed");
  const node1 = clone(c); const p = node1.events.proofs[0]; p.proof = p.proof.slice(1);
  v = await verifyWindow(node1, { rpcs }); assert.equal(v.verdict, "invalid"); assert.match(failed(v).name, /events\[0\]: proof/);
  const edit = clone(drop); edit.result = clone(c.result); edit.result.events.verdict = "complete_empty";
  v = await verifyWindow(edit, { rpcs }); assert.equal(v.verdict, "invalid");
  const foreign = clone(c); foreign.events.proofs.push({ block_hash: "0x" + "ee".repeat(32), proof: [] });
  v = await verifyWindow(foreign, { rpcs }); assert.equal(v.verdict, "invalid"); assert.match(failed(v).detail, /no header/);
  const pin = clone(c); pin.events.metadata[0].hash = "0x" + "12".repeat(32);
  v = await verifyWindow(pin, { rpcs }); assert.equal(v.verdict, "invalid"); assert.match(failed(v).detail, /not the pinned|does not match the pin|disagrees|different metadata_hash|hashes to/);
  const at = clone(c); at.events.metadata[0].at = "0x" + "34".repeat(32);
  v = await verifyWindow(at, { rpcs }); assert.equal(v.verdict, "invalid");
  const v1 = clone(c); v1.schema = WINDOW_SCHEMA;
  v = await verifyWindow(v1, { rpcs }); assert.equal(v.verdict, "invalid"); assert.match(failed(v).detail, /only allowed in an events window proof/);
  const v2 = clone(c); delete v2.events;
  v = await verifyWindow(v2, { rpcs }); assert.equal(v.verdict, "invalid");
});

test("metadata: a node that serves other metadata or another runtime at the pinned block is invalid; no :code blob is a retry; no metadata is only an unanswered cross-check (0.13.0)", async () => {
  const { c, ch } = await cite({});
  const liar = windowRpc(ch, { url: "https://liar.synthetic.example", metadata: toHex(syntheticMetadata({ ledgerIssuedIndex: 9 })) });
  let v = await verifyWindow(c, { rpcs: [liar.rpc] });
  assert.equal(v.verdict, "invalid"); assert.match(failed(v).detail, /not the pinned|does not match the pin|disagrees|different metadata_hash|hashes to/);
  const wrongRt = windowRpc(ch, { url: "https://rt.synthetic.example", runtimeVersion: 1014043 });
  v = await verifyWindow(c, { rpcs: [wrongRt.rpc] });
  assert.equal(v.verdict, "invalid");
  const none = windowRpc(ch, { url: "https://none.synthetic.example", noMetadata: true });
  clearMetadataCache();
  v = await verifyWindow(c, { rpcs: [none.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
  assert.ok(v.checks.some((x) => /cross-check unanswered/.test(x.detail ?? "")));
  const noBlob = windowRpc(ch, { url: "https://noblob.synthetic.example", noCodeBlob: true });
  clearMetadataCache();
  v = await verifyWindow(c, { rpcs: [noBlob.rpc] });
  assert.ok(["metadata_unavailable", "runtime_unavailable"].includes(v.verdict), v.verdict); assert.equal(v.terminal, false);
});

test("offline: needs metadata hashing to the pin (supplied, or already loaded); otherwise metadata_unavailable, never a guess", async () => {
  const { c } = await cite({});
  clearMetadataCache();
  let v = await verifyWindow(c, { offline: true });
  assert.equal(v.verdict, "metadata_unavailable");
  v = await verifyWindow(c, { offline: true, metadata: [syntheticMetadata({ ledgerIssuedIndex: 9 })] });
  assert.equal(v.verdict, "metadata_unavailable"); // wrong bytes are ignored, not trusted
  v = await verifyWindow(c, { offline: true, metadata: [toHex(syntheticMetadata())] });
  assert.equal(v.verdict, "proof_valid_finality_unchecked");
  v = await verifyWindow(c, { offline: true, metadata: [JSON.stringify({ jsonrpc: "2.0", id: 1, result: toHex(syntheticMetadata()) })] });
  assert.equal(v.verdict, "proof_valid_finality_unchecked");
});

test("decoding is pinned to the spec version: a runtime change inside the window fails closed", async () => {
  await assert.rejects(cite({ spec: { 106: 1014043 }, metaOpts: { 1014043: { ledgerIssuedIndex: 9 } } }), /runtime changed inside the window/);
});

test("a cross-check node serving different metadata for the pinned block makes citing refuse", async () => {
  const ch = makeWindowChain({});
  const a = windowRpc(ch, { url: "https://a.synthetic.example" });
  const b = windowRpc(ch, { url: "https://b.synthetic.example", metadata: toHex(syntheticMetadata({ ledgerIssuedIndex: 9 })) });
  await assert.rejects(citeWindow(ALICE, { rpc: a.rpc, crossRpcs: [b.rpc], from: 100, events: true }), /serves different metadata|disagrees with the executed runtime/);
});

test("order independence: shuffled events proofs, headers and pins verify to the same result", async () => {
  const { c, node } = await cite({ events: { 103: issued(103, 1n * E), 108: transferOut(1n * E) }, balance: { 103: 11n * E, 108: 10n * E } });
  const s = clone(c);
  s.events.proofs.reverse(); s.headers.reverse(); s.anchors.reverse();
  const v = await verifyWindow(s, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
  assert.deepEqual(v.result, c.result);
});

test("monotone and terminal: more verified blocks only move incomplete -> complete; a verified block beats a missing one in any order", () => {
  const legs = { agent: { instrument: INSTR.agent, balance: "1", on_hold: "0" } };
  const A = { number: 10, runtime: { spec_version: 1, spec_name: "x" }, legs }, B = { number: 13, runtime: A.runtime, legs };
  const okb = (n) => ({ number: n, hash: `h${n}`, ok: true, runtime: A.runtime, spec: "x/1", event_count: 1, found: [], mentions: [], holds_unattributed: 0 });
  const bad = (n) => ({ number: n, hash: `h${n}`, ok: false, runtime: A.runtime, reason: "undecodable" });
  const part = foldEvents({ blocks: [okb(11), okb(13)], linked: true, A, B });
  assert.equal(part.verdict, "incomplete_proof"); assert.deepEqual(part.missing.map((m) => m.block), [12]);
  const full = foldEvents({ blocks: [okb(11), okb(12), okb(13)], linked: true, A, B });
  assert.equal(full.verdict, "complete_empty");
  const x = foldEvents({ blocks: [bad(12), okb(11), okb(12), okb(13)], linked: true, A, B });
  const y = foldEvents({ blocks: [okb(13), okb(12), okb(11), bad(12)], linked: true, A, B });
  assert.deepEqual(x, y); assert.equal(x.verdict, "complete_empty");
  assert.equal(foldEvents({ blocks: [okb(11), okb(12), okb(13)], linked: false, A, B }).verdict, "incomplete_proof");
  assert.throws(() => foldEvents({ blocks: [okb(11), { ...okb(11), hash: "other" }], linked: true, A, B }), /two different blocks/);
  assert.throws(() => foldEvents({ blocks: [okb(14)], linked: true, A, B }), /outside the window/);
  const found = { ...okb(12), found: [{ block: 12, event_index: 0, kind: "credit_issued", leg: "agent", pallet: "Ledger" }] };
  // A finding stays a finding whatever else is added: not_empty is never undone.
  assert.equal(foldEvents({ blocks: [found], linked: true, A, B }).verdict, "not_empty");
  assert.equal(foldEvents({ blocks: [found, okb(11), okb(13)], linked: true, A, B }).verdict, "not_empty");
});

test("limits: events need linked headers, at most MAX_EVENT_BLOCKS (or the caller's cap); 0.10 citations are unchanged", async () => {
  await assert.rejects(cite({}, { link: false }), /needs linked headers/);
  await assert.rejects(cite({}, { maxEvents: 4 }), /at most 4 blocks/);
  assert.equal(MAX_EVENT_BLOCKS, 120);
  const plain = await citeWindow(ALICE, { rpc: windowRpc(makeWindowChain({})).rpc, from: 100, everyBlock: true });
  assert.equal(plain.schema, WINDOW_SCHEMA);
  assert.equal(plain.events, undefined);
  assert.equal(plain.result.events, undefined);
  assert.ok(plain.result.open.some((o) => /needs per-block System::Events proofs/.test(o)));
});

test("fold: events evidence at a height where a header names another block is a conflict", () => {
  const ch = makeWindowChain({});
  const hs = [...ch.blocks.values()].map((b) => ({ number: b.block.number, hash: b.hash, parent_hash: b.block.parent_hash }));
  assert.throws(() => foldWindow({ snapshots: [], headers: hs, events: { blocks: [{ number: 105, hash: "0xdead" }], pins: [] } }), /two different blocks at height 105/);
});

test("a hold that moves with no Holder event naming the account is unreconciled (never complete_empty)", async () => {
  const { c } = await cite({ hold: { 105: 1n * E } });
  assert.equal(c.result.events.reconcile.agent.state, "unreconciled");
  assert.equal(c.result.events.verdict, "incomplete_proof");
  assert.equal(c.result.gap, "not_empty"); // the 0.10 hold_change finding
});

test("verify refuses pins that no proven block uses, or that sit outside [from, to)", async () => {
  const { c, node } = await cite({});
  const extra = clone(c); extra.events.metadata.push({ ...c.events.metadata[0], spec_version: 1 });
  let v = await verifyWindow(extra, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "invalid"); assert.match(failed(v).detail, /unused metadata pin/);
  const late = clone(c); late.events.metadata[0].at = c.headers.find((h) => h.number === 110).hash;
  v = await verifyWindow(late, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "invalid");
});

test("events windows retry transient RPC failures (timeouts, resets) but not JSON-RPC errors", async () => {
  const ch = makeWindowChain({});
  const node = windowRpc(ch);
  let n = 0;
  const flaky = { ...node.rpc, batch: async (calls) => { if (++n % 3 === 1) throw Object.assign(new Error("RPC timeout"), { transient: true }); return node.rpc.batch(calls); }, call: async (m, p) => (await flaky.batch([[m, p]]))[0] };
  const c = await citeWindow(ALICE, { rpc: flaky, from: 100, events: true, retries: 2 });
  assert.equal(c.result.events.verdict, "complete_empty");
});
