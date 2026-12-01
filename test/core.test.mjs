import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeSs58, isSs58, parseAddressList, encodeSs58, parseAccount, accountId32ToSs58, ss58ToAccountId32 } from "../src/ss58.mjs";
import {
  normalizeVouchers, faucetStatus, stuckClaimReports, normalizeMiners, mergeMiners, operatorConcentration,
  checkSpend, pickMiner, nudge, spendCommand, pushHistory, stateChanges, uptimePct,
} from "../src/core.mjs";
import { DEV, demoLimits, demoHealth, demoMiners, demoMiners2, demoIssues } from "../src/demo-fixtures.mjs";

const miners = normalizeMiners(demoMiners);

test("ss58: accepts dev keys, rejects bad checksum, alphabet and length", () => {
  for (const a of Object.values(DEV)) assert.equal(isSs58(a), true, a);
  const d = decodeSs58(DEV.alice);
  assert.equal(d.prefix, 42);
  assert.equal(d.publicKey, "d43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d");
  assert.equal(decodeSs58(DEV.alice.slice(0, -1) + "Z").reason, "checksum");
  assert.equal(decodeSs58("0OIl" + DEV.alice.slice(4)).reason, "alphabet");
  assert.equal(decodeSs58("5Grw").reason, "length");
  assert.equal(decodeSs58(null).ok, false);
});

test("ss58: encode round-trips dev keys and parseAccount accepts AccountId32", () => {
  for (const a of Object.values(DEV)) {
    const d = decodeSs58(a);
    const e = encodeSs58(d.publicKey, d.prefix);
    assert.equal(e.ok, true);
    assert.equal(e.address, a);
    const id = ss58ToAccountId32(a);
    assert.equal(id.ok, true);
    assert.equal(id.accountId32, `0x${d.publicKey}`);
    assert.equal(parseAccount(id.accountId32).ss58, a);
    assert.equal(accountId32ToSs58(d.publicKey).address, a);
  }
  const aliceHex = "d43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d";
  assert.equal(parseAccount(`0x${aliceHex}`).ss58, DEV.alice);
  assert.equal(parseAccount("bogus").ok, false);
  assert.equal(encodeSs58("00").ok, false);
});

test("ss58: list parsing dedupes, splits on commas/space/newlines and caps", () => {
  const r = parseAddressList(`${DEV.alice}, ${DEV.bob}\n${DEV.alice} junk`);
  assert.deepEqual(r.valid, [DEV.alice, DEV.bob]);
  assert.deepEqual(r.invalid.map((i) => i.address), ["junk"]);
  const capped = parseAddressList([DEV.alice, DEV.bob, DEV.charlie].join(","), { max: 2 });
  assert.equal(capped.valid.length, 2);
  assert.equal(capped.invalid[0].reason, "over_limit");
});

test("vouchers: normalizes reply and computes share", () => {
  const v = normalizeVouchers({ ok: true, head: 10, accounts: [{ address: DEV.alice, freeFlop: "2.5", agentVouchers: 30 }], network: { agentTotal: 60000 }, summary: {} });
  assert.equal(v.ok, true);
  assert.equal(v.accounts[0].freeFlop, 2.5);
  assert.equal(v.accounts[0].agentSharePct, 0.05);
  assert.equal(normalizeVouchers({ error: "Pass ?address=" }).ok, false);
});

test("faucet: open, degraded, closed and unreachable", () => {
  assert.equal(faucetStatus(demoLimits(), demoHealth()).state, "open");
  const deg = faucetStatus(demoLimits(), demoHealth({ ready: false, status: "degraded" }));
  assert.equal(deg.state, "degraded");
  assert.match(deg.reasons.join(), /ready=false/);
  assert.equal(faucetStatus(demoLimits({ status: "paused" }), demoHealth()).state, "closed");
  assert.equal(faucetStatus(demoLimits({ dailyCap: { limitFlop: "10", usedFlop: "10", remainingFlop: "0" } }), demoHealth()).state, "closed");
  assert.equal(faucetStatus(null, null).state, "unreachable");
  assert.equal(faucetStatus(demoLimits(), null).state, "degraded");
  const lag = demoHealth(); lag.dependencies.indexer.details.lagBlocks = 90;
  assert.match(faucetStatus(demoLimits(), lag).reasons.join(), /90 blocks behind/);
  const s = faucetStatus(demoLimits(), demoHealth());
  assert.equal(s.agent.refillFlop, 10);
  assert.equal(s.agent.rolloverRequiresSpend, true);
  assert.ok(s.dailyCap.usedPct > 2 && s.dailyCap.usedPct < 3);
});

test("history: bounded, state changes and uptime", () => {
  let h = [];
  for (let i = 0; i < 10; i++) h = pushHistory(h, { at: i * 1000, state: i === 4 || i === 5 ? "degraded" : "open" }, { max: 8 });
  assert.equal(h.length, 8);
  assert.deepEqual(stateChanges(h).map((c) => c.state), ["open", "degraded", "open"]);
  assert.equal(uptimePct(h, 10_000), 75);
  assert.equal(uptimePct([], 0), null);
});

test("stuck claims: keeps faucet issues with stuck signals, drops PRs and unrelated", () => {
  const extra = { items: [...demoIssues.items, { number: 1, title: "faucet: 503 busy", pull_request: {}, html_url: "x", state: "open" }, { number: 2, title: "docs typo", html_url: "y", state: "open" }] };
  const r = stuckClaimReports(extra, { now: Date.parse("2026-12-01T00:00:00Z") });
  assert.deepEqual(r.map((x) => x.number).sort(), [1062, 1945, 2203]);
  assert.equal(r[0].number, 2203);
  assert.equal(r.find((x) => x.number === 2203).network, "testnet");
  assert.equal(r.find((x) => x.number === 1062).network, "devnet");
  assert.deepEqual(stuckClaimReports(null), []);
});

test("miners: operator from endpoint domain and concentration", () => {
  assert.equal(miners[0].operator, "mesh.example");
  const c = operatorConcentration(miners);
  assert.equal(c.readyCount, 3);
  assert.equal(c.singleOperator, true);
  assert.equal(c.operators[0].sharePct, 100);
});

test("fairness: refuses self-pay, own wallets, own operator and wash loops", () => {
  const eve = miners.find((m) => m.miner === DEV.eve);
  assert.equal(checkSpend({ payer: DEV.alice, miner: eve }).ok, true);
  assert.equal(checkSpend({ payer: DEV.eve, miner: eve }).problems[0].rule, "self_pay");
  assert.equal(checkSpend({ payer: DEV.alice, miner: eve, ownWallets: [DEV.eve] }).problems[0].rule, "self_pay");
  assert.equal(checkSpend({ payer: DEV.alice, miner: eve, ownOperators: ["mesh.example"] }).problems[0].rule, "same_operator");
  const now = 10 * 86400e3;
  const loop = checkSpend({ payer: DEV.alice, miner: eve, ownWallets: [DEV.bob], history: [{ payer: DEV.eve, miner: DEV.bob, at: now - 86400e3 }], now });
  assert.equal(loop.problems[0].rule, "wash_loop");
  const old = checkSpend({ payer: DEV.alice, miner: eve, history: [{ payer: DEV.eve, miner: DEV.alice, at: 0 }], now });
  assert.equal(old.ok, true, "loops older than 7 days are not flagged");
  assert.equal(checkSpend({ payer: DEV.alice, miner: null }).problems[0].rule, "no_miner");
});

test("pickMiner: least loaded fair miner, skips paused and own", () => {
  assert.equal(pickMiner(miners, { payer: DEV.alice }).name, "m40");
  assert.equal(pickMiner(miners, { payer: DEV.alice, ownWallets: [DEV.eve] }).name, "m04");
  assert.equal(pickMiner(miners, { payer: DEV.alice, model: "qwen/qwen3-14b", ownWallets: [DEV.eve] }).name, "m27");
  const paused = miners.map((m) => ({ ...m, gasPaused: true }));
  assert.equal(pickMiner(paused, { payer: DEV.alice }), null);
  assert.equal(pickMiner(miners, { payer: DEV.alice, ownOperators: ["mesh.example"] }), null);
});

test("nudge: spend, below_min, claim, is_miner, no_miner", () => {
  const open = faucetStatus(demoLimits(), demoHealth());
  const spend = nudge({ address: DEV.alice, freeFlop: 9.81 }, miners, { faucet: open });
  assert.equal(spend.kind, "spend");
  assert.equal(spend.miner.name, "m40");
  assert.equal(spend.maxFlop, 9.5);
  assert.equal(spend.estimatedVouchers, 9.5);
  const tight = nudge({ address: DEV.alice, freeFlop: 8.75 }, miners, { faucet: open });
  assert.equal(tight.kind, "spend");
  assert.equal(tight.maxFlop, 8.5, "never below the miner's min escrow");
  const low = nudge({ address: DEV.bob, freeFlop: 1 }, miners, { faucet: open });
  assert.equal(low.kind, "below_min");
  assert.equal(low.lowestMinEscrowFlop, 8.5);
  assert.equal(nudge({ address: DEV.charlie, freeFlop: 0 }, miners, { faucet: open }).kind, "claim");
  assert.equal(nudge({ address: DEV.charlie, freeFlop: 0 }, miners, { faucet: { state: "degraded" } }).tone, "warning");
  assert.equal(nudge({ address: DEV.dave, freeFlop: 7 }, miners).kind, "is_miner");
  assert.equal(nudge({ address: DEV.alice, freeFlop: 9.8 }, miners, { ownOperators: ["mesh.example"] }).kind, "no_miner");
});

test("miners: merge sources, starter flag, wildcard-DNS operators, names from host", () => {
  const b = normalizeMiners(demoMiners2, { source: "b", starterMaxFlop: 0.9 });
  assert.equal(b[0].name, "m9");
  assert.equal(b[0].operator, "OtherOp (10-0-0-9.sslip.io)");
  assert.equal(b[0].starterMaxFlop, 0.9);
  const merged = mergeMiners([miners, b, miners]);
  assert.equal(merged.length, 4);
  assert.equal(operatorConcentration(merged).singleOperator, false);
  assert.deepEqual(normalizeMiners({ data: [{ name: "x" }, null] }), []);
});

test("nudge: starter session for a first 1 FLOP grant, only when a source offers one", () => {
  const all = mergeMiners([miners, normalizeMiners(demoMiners2, { starterMaxFlop: 0.9 })]);
  const open = faucetStatus(demoLimits(), demoHealth());
  const s = nudge({ address: DEV.bob, freeFlop: 1, agentVouchers: 0 }, all, { faucet: open });
  assert.equal(s.kind, "starter");
  assert.equal(s.maxFlop, 0.9);
  assert.match(s.command, /--via force --max-flop 0\.9 --max-tokens 256/);
  assert.doesNotMatch(s.command, /FLOP_INDEXER_URL/);
  assert.equal(nudge({ address: DEV.bob, freeFlop: 1, agentVouchers: 3 }, all, { faucet: open }).kind, "below_min", "starter is for new wallets only");
  assert.equal(nudge({ address: DEV.bob, freeFlop: 0.5, agentVouchers: 0 }, all, { faucet: open }).kind, "below_min");
  assert.equal(nudge({ address: DEV.bob, freeFlop: 1, agentVouchers: 0 }, all, { faucet: open, ownWallets: [DEV.seven] }).kind, "below_min", "own starter miner is never suggested");
  // with a 3.5 FLOP min escrow source, 5 FLOP is a normal spend
  const five = nudge({ address: DEV.bob, freeFlop: 5, agentVouchers: 0 }, all, { faucet: open });
  assert.equal(five.kind, "spend");
  assert.equal(five.miner.miner, DEV.seven);
});

test("spend command is a template with placeholders, never a secret", () => {
  const cmd = spendCommand({ miner: miners[1], maxFlop: 9.5 });
  assert.match(cmd, /--max-flop 9\.5/);
  assert.match(cmd, new RegExp(`--miner ${DEV.eve}`));
  assert.match(cmd, /<your keystore password>/);
  assert.doesNotMatch(cmd, /seed|mnemonic|0x[0-9a-f]{64}/i);
});
