// Voucher citations (0.8.0): proven per-leg voucher balances, the instrument
// set proven complete, and pending receipts proven one by one. Synthetic state
// uses public dev keys (Alice, Bob) on a made-up chain; the live fixture is a
// real finalized-block capture for the public faucet signer (no vouchers).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { toHex } from "../src/hashing.mjs";
import {
  citeVouchers, verifyCitation, CITATION_SCHEMA, VOUCHER_CITATION_SCHEMA, MAX_RECEIPTS, UNPROVEN_SOURCES,
} from "../src/chain-proof.mjs";
import {
  keys, encode, decodeCredit, decodeAssetAccount, decodeAssetDetails, decodeDescriptor, decodeOnHold, decodeU32,
  summarizeVouchers, formatVouchers, LEGS, PREFIXES, idFromSingleMapKey,
} from "../src/voucher-proof.mjs";
import { syntheticState, syntheticRpc, ALICE, ALICE_ID, BOB, BOB_ID, INSTR, SYN_GENESIS } from "./helpers/synthetic-vouchers.mjs";
import { FX_PRESENT, FX_GENESIS } from "./helpers/fake-chain.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const LIVE = JSON.parse(readFileSync(new URL("./fixtures/voucher-citation-finalized.json", import.meta.url), "utf8"));
const clone = (x) => structuredClone(x);
const failed = (r) => r.checks.find((c) => !c.ok)?.name;
const offline = (c) => verifyCitation(c, { offline: true });
const E = 10n ** 18n;

async function cite(opts = {}, ctl = {}) {
  const st = syntheticState(opts.state);
  const { rpc } = syntheticRpc(st, ctl);
  const ids = (opts.hints ?? []).map((n) => st.credits[n]?.id ?? n);
  const c = await citeVouchers(opts.address ?? ALICE, { rpc, receipts: ids });
  return { st, rpc, c };
}
/** A citation item for a credit the prover left out, with the value straight from state. */
function creditItem(st, name) {
  const cr = st.credits[name];
  const buf = encode.credit(cr.v);
  return { kind: "ledger_credit", credit_id: cr.id, storage: "Ledger::Credits", key: keys.credit(cr.id), value: toHex(buf), decoded: decodeCredit(buf) };
}

/* -------------------------------- layout -------------------------------- */
test("storage prefixes match the live FLOP Testnet keys (twox128 pallet ++ twox128 item)", () => {
  assert.equal(PREFIXES.ledgerInstruments, "0x422adb579f1dbf4f3886c5cfa3bb8cc4d068c0a1c60541255db53c2f2b0462a0");
  assert.equal(PREFIXES.ledgerCredits, "0x422adb579f1dbf4f3886c5cfa3bb8cc4b6207d906b333ba06d29301c344c097f");
  assert.equal(PREFIXES.assetsAccount, "0x682a59d51ab9e48a8c8cc418ff9708d2b99d880ec681799c0cf30e8886371da9");
  assert.equal(PREFIXES.holderOnHold, "0xc8eb592ac2d4d1733f5d34e439b13e4cea054aacc32ece6e888367287e12de1e");
  const id = "0x" + "12".repeat(32);
  assert.equal(idFromSingleMapKey(PREFIXES.ledgerInstruments, keys.instrument(id)), id);
  assert.equal(idFromSingleMapKey(PREFIXES.ledgerInstruments, keys.asset(id)), null, "another map's key is not an instrument");
});

test("decoders round-trip the encoders and reject wrong lengths and unknown enums", () => {
  const cr = { receipt: "0x" + "01".repeat(32), chain: "0x" + "02".repeat(32), block: "0x" + "03".repeat(32), index: 9, leg: "miner_inference_fee", instrument: "0x" + "04".repeat(32), beneficiary: ALICE_ID, units: 5n * E + 1n };
  const d = decodeCredit(encode.credit(cr));
  assert.equal(d.units, (5n * E + 1n).toString());
  assert.equal(d.units_vouchers, "5.000000000000000001");
  assert.equal(d.leg, "miner_inference_fee");
  assert.equal(d.beneficiary, ALICE_ID);
  assert.throws(() => decodeCredit(encode.credit(cr).subarray(1)), /181 bytes/);
  const bad = Buffer.from(encode.credit(cr)); bad[100] = 7;
  assert.throws(() => decodeCredit(bad), /EarningSource/);
  assert.equal(decodeAssetAccount(encode.assetAccount({ balance: 3n })).balance, "3");
  assert.throws(() => decodeAssetAccount(Buffer.concat([encode.assetAccount({ balance: 3n }), Buffer.from([0])])), /AssetAccount/);
  assert.throws(() => decodeAssetAccount(encode.assetAccount({ balance: 3n, status: 9 })), /status/);
  assert.equal(decodeDescriptor(encode.descriptor({ genesis: SYN_GENESIS, leg: "agent" })).leg, "agent");
  assert.throws(() => decodeDescriptor(Buffer.alloc(285)), /286 bytes/);
  assert.equal(decodeAssetDetails(encode.assetDetails({ owner: ALICE_ID, supply: 7n, accounts: 2 })).accounts, 2);
  assert.equal(decodeOnHold(encode.u128(4n * E)).on_hold_vouchers, "4");
  assert.equal(decodeU32(encode.u32(3)).count, 3);
  assert.equal(formatVouchers(0n), "0");
});

/* ------------------------------ live capture ----------------------------- */
test("live capture: a real finalized FLOP Testnet voucher citation verifies offline", async () => {
  assert.equal(LIVE.schema, VOUCHER_CITATION_SCHEMA);
  assert.equal(LIVE.chain.genesis_hash, FX_GENESIS);
  assert.equal(LIVE.finality.head, "finalized");
  const r = await offline(LIVE);
  assert.equal(r.verdict, "proof_valid_finality_unchecked", failed(r));
  assert.deepEqual(Object.keys(r.vouchers.legs).sort(), [...LEGS].sort(), "all three earning legs, from the chain's own descriptors");
  assert.equal(r.vouchers.instruments.count, 3);
  assert.equal(r.vouchers.address, FX_PRESENT);
  assert.ok(BigInt(r.vouchers.legs.agent.network_supply) > 0n, "real AssetDetails decode: agent supply");
  assert.ok(r.vouchers.legs.agent.network_holders > 0);
  assert.equal(r.vouchers.legs.agent.balance_proof, "proven_absent", "the faucet signer holds no vouchers: proven absent, i.e. 0");
  assert.equal(r.vouchers.receipts.credits_in_state, 0, "no pending per-receipt credits at that block");
  assert.equal(r.vouchers.receipts.complete, true);
});

test("live capture: a tampered network supply or a flipped leg fails", async () => {
  const t = clone(LIVE);
  t.vouchers.legs.agent.network_supply = "1";
  assert.equal(failed(await offline(t)), "vouchers: summary");
  const u = clone(LIVE);
  const ins = u.items.find((i) => i.kind === "ledger_instrument");
  ins.decoded.leg = ins.decoded.leg === "agent" ? "miner_block_reward" : "agent";
  assert.equal((await offline(u)).verdict, "invalid");
});

/* ----------------------------- honest prover ----------------------------- */
test("prove: balance, holds, supply and listed receipts; verifies online as valid", async () => {
  const { c, rpc } = await cite({ hints: ["c1", "c2"], state: { onHold: 4n * E } });
  const v = c.vouchers;
  assert.equal(v.agent_vouchers, "12.000000000000000345");
  assert.equal(v.legs.agent.on_hold_vouchers, "4");
  assert.equal(v.legs.agent.network_supply_vouchers, "1000");
  assert.equal(v.legs.miner_inference_fee.balance_proof, "proven_absent");
  assert.equal(v.receipts.pending_by_leg.agent.vouchers, "5");
  assert.equal(v.receipts.credits_in_state, 6);
  assert.equal(v.receipts.unlisted_credits_in_state, 4);
  assert.equal(v.receipts.complete, false, "four pending credits in state were not listed");
  assert.equal(v.completeness.balance, "complete");
  assert.equal(v.completeness.receipts, "partial");
  const r = await verifyCitation(c, { rpc });
  assert.equal(r.verdict, "valid", failed(r));
  assert.equal(r.terminal, true);
  assert.deepEqual(r.vouchers, v);
});

test("prove: listing every pending credit makes receipts complete", async () => {
  const { c } = await cite({ hints: ["c1", "c2", "c5"], state: { creditNames: ["c1", "c2", "c5"] } });
  assert.equal(c.vouchers.receipts.complete, true);
  assert.equal(c.vouchers.receipts.pending_by_leg.miner_inference_fee.vouchers, "1");
  assert.equal((await offline(c)).verdict, "proof_valid_finality_unchecked");
});

test("prove: a hinted id with no credit in state is proven absent and counted 0", async () => {
  const { c } = await cite({ hints: ["0x" + "ab".repeat(32)] });
  assert.deepEqual(c.vouchers.receipts.proven_absent, ["0x" + "ab".repeat(32)]);
  assert.equal(c.vouchers.receipts.pending_by_leg.agent.units, "0");
  assert.equal((await offline(c)).verdict, "proof_valid_finality_unchecked");
});

/* --------------------------- adversarial: receipts ------------------------ */
test("wrong owner: the prover drops another account's receipt and never sums it", async () => {
  const { c } = await cite({ hints: ["c1", "c3"] });
  assert.deepEqual(c.hints_rejected.map((h) => h.reason), ["receipt_owner"]);
  assert.equal(c.vouchers.receipts.pending_by_leg.agent.vouchers, "2");
  assert.equal((await offline(c)).verdict, "proof_valid_finality_unchecked");
});

test("wrong owner: a citation that counts Bob's receipt for Alice is invalid", async () => {
  const { c, st } = await cite({ hints: ["c1"] });
  c.items.push(creditItem(st, "c3"));
  const r = await offline(c);
  assert.equal(r.verdict, "invalid");
  assert.equal(failed(r), "vouchers: receipt_owner");
});

test("leg mismatch: a credit whose leg differs from its instrument's proven leg is dropped, and invalid if forced in", async () => {
  const { c, st } = await cite({ hints: ["c1", "c6"] });
  assert.deepEqual(c.hints_rejected.map((h) => h.reason), ["receipt_leg"]);
  c.items.push(creditItem(st, "c6"));
  assert.equal(failed(await offline(c)), "vouchers: receipt_leg");
});

test("duplicate receipt: the same receipt under a second credit id is counted once by the prover", async () => {
  const { c } = await cite({ hints: ["c1", "c4"] });
  assert.deepEqual(c.hints_rejected.map((h) => h.reason), ["receipt_distinct"]);
  assert.equal(c.vouchers.receipts.pending_by_leg.agent.vouchers, "2");
});

test("duplicate receipt: a citation counting it twice is invalid (receipt and earning event must be distinct)", async () => {
  const { c, st } = await cite({ hints: ["c1"] });
  c.items.push(creditItem(st, "c4"));
  const r = await offline(c);
  assert.equal(r.verdict, "invalid");
  assert.equal(failed(r), "vouchers: receipt_distinct");
});

test("duplicate receipt: the same credit id listed twice is invalid (duplicate key)", async () => {
  const { c } = await cite({ hints: ["c1"] });
  c.items.push(clone(c.items.find((i) => i.kind === "ledger_credit")));
  const r = await offline(c);
  assert.equal(r.verdict, "invalid");
  assert.match(failed(r), /distinct$/);
});

test("tampered receipt: changed units, value or beneficiary bytes fail before any sum", async () => {
  const { c } = await cite({ hints: ["c1", "c2"] });
  const at = c.items.findIndex((i) => i.kind === "ledger_credit");
  const a = clone(c); a.items[at].decoded.units = "999";
  assert.match(failed(await offline(a)), /decoded$/);
  const b = clone(c); b.items[at].value = b.items[at].value.replace(/..$/, "ff");
  assert.match(failed(await offline(b)), /value$/);
  const d = clone(c); d.vouchers.receipts.pending_by_leg.agent.units = "6000000000000000000";
  assert.equal(failed(await offline(d)), "vouchers: summary");
});

test("omitted receipt: dropping a listed credit without fixing the summary is invalid", async () => {
  const { c } = await cite({ hints: ["c1", "c2"] });
  const t = clone(c);
  t.items.splice(t.items.findIndex((i) => i.kind === "ledger_credit"), 1);
  assert.equal(failed(await offline(t)), "vouchers: summary");
});

test("omitted receipt: a consistent citation that leaves credits out is flagged incomplete by the proven counter", async () => {
  const { c } = await cite({ hints: ["c1"], state: { creditNames: ["c1", "c2"] } });
  assert.equal(c.vouchers.receipts.complete, false);
  assert.equal(c.vouchers.receipts.unlisted_credits_in_state, 1);
  assert.equal(c.vouchers.completeness.receipts, "partial");
  const r = await offline(c);
  assert.equal(r.verdict, "proof_valid_finality_unchecked", "honest about being partial, so still a valid proof");
  assert.equal(r.vouchers.receipts.complete, false);
});

test("receipt hints are validated before any network call", async () => {
  const st = syntheticState();
  const ctl = {};
  let calls = 0;
  const { fetchImpl } = syntheticRpc(st, ctl);
  const { createRpc } = await import("../src/chain-proof.mjs");
  const rpc = createRpc({ rpcUrl: "https://rpc.synthetic", fetchImpl: (...a) => { calls++; return fetchImpl(...a); } });
  await assert.rejects(citeVouchers(ALICE, { rpc, receipts: ["0x1234"] }), /32-byte hash/);
  await assert.rejects(citeVouchers(ALICE, { rpc, receipts: Array.from({ length: MAX_RECEIPTS + 1 }, (_, i) => "0x" + i.toString(16).padStart(64, "0")) }), /at most 64/);
  await assert.rejects(citeVouchers("nope", { rpc }), /SS58/);
  assert.equal(calls, 0);
});

/* ------------------------- adversarial: balances ------------------------- */
test("tampered balance: decoded balance, stored value or summary edits are invalid", async () => {
  const { c } = await cite();
  const at = c.items.findIndex((i) => i.kind === "assets_account" && i.instrument === INSTR.agent);
  const a = clone(c); a.items[at].decoded.balance = "1";
  assert.match(failed(await offline(a)), /decoded$/);
  const b = clone(c); b.vouchers.agent_vouchers = "1000";
  assert.equal(failed(await offline(b)), "vouchers: summary");
});

test("wrong owner: Bob's balance item relabelled as Alice's fails the address/key checks", async () => {
  const { c: bob } = await cite({ address: BOB });
  const { c } = await cite();
  const at = c.items.findIndex((i) => i.kind === "assets_account" && i.instrument === INSTR.agent);
  const fromBob = bob.items.find((i) => i.kind === "assets_account" && i.instrument === INSTR.agent);
  const a = clone(c); a.items[at].value = fromBob.value; a.items[at].decoded = fromBob.decoded;
  assert.match(failed(await offline(a)), /value$/, "Alice's key, Bob's value: the proof gives Alice's");
  const b = clone(c); b.items[at].account_id = BOB_ID; b.items[at].key = fromBob.key; b.items[at].value = fromBob.value; b.items[at].decoded = fromBob.decoded;
  assert.match(failed(await offline(b)), /address$/, "Bob's key under Alice's address");
});

test("omitted leg: dropping an instrument (even with a recomputed summary) fails the proven instrument counter", async () => {
  const { c } = await cite();
  const t = clone(c);
  t.items = t.items.filter((i) => i.instrument !== INSTR.miner_inference_fee);
  const s = summarizeVouchers(t.items.map((i) => ({ ...i, found: i.value !== null })), { genesis: t.chain.genesis_hash });
  assert.equal(s.ok, false);
  assert.equal(s.check, "instruments_complete");
  const r = await offline(t);
  assert.equal(r.verdict, "invalid");
  assert.equal(failed(r), "vouchers: instruments_complete");
});

test("omitted leg: dropping just one Account item is invalid", async () => {
  const { c } = await cite();
  const t = clone(c);
  t.items.splice(t.items.findIndex((i) => i.kind === "holder_on_hold"), 1);
  assert.equal(failed(await offline(t)), "vouchers: leg_items");
});

test("prover refuses state that does not check out: a counter above the listed instruments, or another chain's instruments", async () => {
  await assert.rejects(cite({ state: { instrumentCount: 4 } }), /instruments_complete/);
  await assert.rejects(cite({ state: { instrumentGenesis: "0x" + "77".repeat(32) } }), /instrument_chain/);
});

/* --------------------------- finality and schema ------------------------- */
test("stale / non-final: no finalized head means no citation (never the best head)", async () => {
  await assert.rejects(cite({}, { mode: "no-finalized" }), /no finalized head|Method not found/);
});

test("stale / non-final: a node that has not finalized the block yet is a retry, a fork is invalid", async () => {
  const { c, st } = await cite();
  const behind = syntheticRpc(st, { finalizedNumber: st.block.number - 5 });
  assert.equal((await verifyCitation(c, { rpc: behind.rpc })).verdict, "not_finalized_on_node");
  const fork = syntheticRpc(st, { canonical: "0x" + "44".repeat(32) });
  const r = await verifyCitation(c, { rpc: fork.rpc });
  assert.equal(r.verdict, "invalid");
  assert.equal(failed(r), "canonical");
  const down = syntheticRpc(st, { mode: "down" });
  assert.equal((await verifyCitation(c, { rpc: down.rpc })).verdict, "proof_valid_finality_unchecked");
});

test("stale / non-final: a best-head voucher citation is rejected outright", async () => {
  const { c } = await cite();
  c.finality.head = "best";
  assert.equal(failed(await offline(c)), "shape");
});

test("schema confusion: voucher items under the balance schema, or no summary, are invalid", async () => {
  const { c } = await cite();
  const a = clone(c); a.schema = CITATION_SCHEMA;
  assert.equal(failed(await offline(a)), "shape");
  const b = clone(c); delete b.vouchers;
  assert.equal(failed(await offline(b)), "shape");
});

test("the voucher index is still labelled unproven and points at prove_vouchers", () => {
  assert.match(UNPROVEN_SOURCES.vouchers, /prove_vouchers/);
});

/* ------------------------------ CLI / HTTP / MCP ------------------------- */
function runCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, ["src/cli.mjs", ...args], { cwd: root, timeout: 20_000, env: { ...process.env, FLOP_RPC_URL: "http://127.0.0.1:9" } }, (e, stdout) => resolve({ code: e?.code ?? 0, out: JSON.parse(stdout) }));
  });
}

test("CLI: verify a voucher citation offline (exit 3), tampered (exit 1); prove-vouchers rejects bad input (exit 2)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fvt-vcite-"));
  const good = join(dir, "good.json"); writeFileSync(good, JSON.stringify(LIVE));
  const t = clone(LIVE); t.vouchers.agent_vouchers = "5"; const bad = join(dir, "bad.json"); writeFileSync(bad, JSON.stringify(t));
  const a = await runCli(["verify", good, "--offline"]);
  assert.equal(a.code, 3);
  assert.equal(a.out.vouchers.address, FX_PRESENT);
  assert.equal((await runCli(["verify", bad, "--offline"])).code, 1);
  const p = await runCli(["prove-vouchers", "nope"]);
  assert.equal(p.code, 2);
  assert.equal(p.out.proof, null);
  const q = await runCli(["prove-vouchers", ALICE, "--receipts", "0x12"]);
  assert.equal(q.code, 2);
});

function synApp() {
  return import("../server/app.mjs").then(({ createApp, defaultConfig }) => {
    const st = syntheticState();
    const syn = syntheticRpc(st);
    const dir = mkdtempSync(join(tmpdir(), "fvt-vhttp-"));
    mkdirSync(join(dir, "web"), { recursive: true });
    writeFileSync(join(dir, "web/index.html"), "<!doctype html><title>t</title>");
    const cfg = { ...defaultConfig({}), port: 0, host: "127.0.0.1", pollMs: 0, alertPollMs: 0, dataDir: join(dir, "data"), webDir: join(dir, "web"), rpcUrl: syn.url };
    return { app: createApp(cfg, { fetchImpl: (u, init) => (String(u).startsWith(syn.url) ? syn.fetchImpl(u, init) : Promise.resolve({ ok: false, status: 503, text: async () => "" })) }), st, cfg };
  });
}

test("GET /api/prove-vouchers returns a voucher citation that verifies; bad input is a 400", async () => {
  const { app, st } = await synApp();
  const { port } = await app.start();
  try {
    const ok = await fetch(`http://127.0.0.1:${port}/api/prove-vouchers?address=${ALICE}&receipts=${st.credits.c1.id},${st.credits.c3.id}`);
    assert.equal(ok.status, 200);
    const c = await ok.json();
    assert.equal(c.vouchers.agent_vouchers, "12.000000000000000345");
    assert.equal(c.hints_rejected[0].reason, "receipt_owner");
    assert.equal((await verifyCitation(c, { offline: true })).verdict, "proof_valid_finality_unchecked");
    const two = await fetch(`http://127.0.0.1:${port}/api/prove-vouchers?address=${ALICE},${BOB}`);
    assert.equal(two.status, 400);
    const badHint = await fetch(`http://127.0.0.1:${port}/api/prove-vouchers?address=${ALICE}&receipts=0x1`);
    assert.equal(badHint.status, 400);
    assert.equal((await badHint.json()).proof, null);
  } finally { await app.stop(); }
});

test("MCP prove_vouchers returns a citation with proven provenance; verify_citation checks it", async () => {
  const { app, cfg, st } = await synApp();
  const { createTrackerMcpServer } = await import("../src/mcp.mjs");
  const { server } = await createTrackerMcpServer({ app, config: cfg, optional: {} });
  const [ct, stt] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(stt), client.connect(ct)]);
  try {
    const r = JSON.parse((await client.callTool({ name: "prove_vouchers", arguments: { address: ALICE, receipts: [st.credits.c2.id] } })).content[0].text);
    assert.equal(r.citation.schema, VOUCHER_CITATION_SCHEMA);
    assert.equal(r.citation.vouchers.receipts.pending_by_leg.agent.vouchers, "3");
    assert.equal(r.provenance.data_path.proven, true);
    const v = JSON.parse((await client.callTool({ name: "verify_citation", arguments: { citation: r.citation, offline: true } })).content[0].text);
    assert.equal(v.verdict, "proof_valid_finality_unchecked");
    assert.equal(v.vouchers.agent_vouchers, "12.000000000000000345");
  } finally { await client.close(); await server.close(); }
});
