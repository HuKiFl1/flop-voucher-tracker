import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { walletActivity, refillStatus, snapshot, diffWallet, parseOutputs, describeOutputs, maskUrl, deliver } from "../src/alerts.mjs";
import { DEV, FAUCET_SIGNER, DEMO_NOW, demoTxs, demoFetch, demoBalances } from "../src/demo-fixtures.mjs";
import { createApp, defaultConfig } from "../server/app.mjs";

const H = 3600e3;
const agent = { cooldownSeconds: 86400, rolloverRequiresSpend: true };
const act = (addr, now = DEMO_NOW) => walletActivity(demoTxs(now)[addr], { address: addr, faucetSigner: FAUCET_SIGNER });

test("walletActivity: grants from the faucet signer naming the wallet, opens and timeouts by the wallet", () => {
  const a = act(DEV.bob);
  assert.equal(a.grants.length, 1);
  assert.equal(a.lastGrant.at, DEMO_NOW - 26 * H);
  assert.equal(a.opens.length, 1);
  assert.equal(a.timeouts.length, 1);
  // a grant to someone else is not ours
  const other = walletActivity(demoTxs()[DEV.alice], { address: DEV.bob, faucetSigner: FAUCET_SIGNER });
  assert.equal(other.grants.length, 0);
  // failed txs and junk are ignored; seconds timestamps are accepted
  const w = walletActivity([{ section: "computeChannel", method: "forceOpen", sender: DEV.bob, success: false, timestamp: 1 }, null, { section: "computeChannel", method: "forceOpen", sender: DEV.bob, timestamp: 1796000000 }], { address: DEV.bob, faucetSigner: FAUCET_SIGNER });
  assert.equal(w.opens.length, 1);
  assert.equal(w.opens[0].at, 1796000000000);
  assert.equal(walletActivity({ error: "x" }, { address: DEV.bob }).txCount, 0);
});

test("refillStatus: cooldown, open after settled spend, refunded, pending, no grant", () => {
  assert.equal(refillStatus({ activity: act(DEV.charlie), faucetAgent: agent, now: DEMO_NOW }).state, "cooldown");
  const c = refillStatus({ activity: act(DEV.charlie), faucetAgent: agent, now: DEMO_NOW });
  assert.equal(c.cooldownLeftMs, 19 * H);
  assert.equal(c.opensAt, DEMO_NOW + 19 * H);
  assert.equal(refillStatus({ activity: act(DEV.alice), vouchersAtGrant: 30, agentVouchers: 38, faucetAgent: agent, now: DEMO_NOW }).state, "open");
  const pend = refillStatus({ activity: act(DEV.alice), vouchersAtGrant: 38, agentVouchers: 38, faucetAgent: agent, now: DEMO_NOW });
  assert.equal(pend.state, "awaiting_settlement");
  assert.equal(pend.spend, "pending");
  const bob = refillStatus({ activity: act(DEV.bob), vouchersAtGrant: 0, agentVouchers: 0, faucetAgent: agent, now: DEMO_NOW });
  assert.equal(bob.state, "needs_spend");
  assert.equal(bob.spend, "refunded");
  assert.match(bob.label, /timed out/);
  assert.equal(refillStatus({ activity: act(DEV.bob), faucetAgent: { ...agent, rolloverRequiresSpend: false }, now: DEMO_NOW }).state, "open");
  assert.equal(refillStatus({ activity: walletActivity([], { address: DEV.dave }), faucetAgent: agent, now: DEMO_NOW }).state, "no_grant");
});

test("diffWallet: no events on first sight; vouchers, grant, timeout and refill transitions", () => {
  const account = { agentVouchers: 30, freeFlop: 9.8 };
  const s1 = snapshot(undefined, { account, activity: act(DEV.alice), faucetAgent: agent, now: DEMO_NOW });
  assert.deepEqual(diffWallet(undefined, s1, { address: DEV.alice, now: DEMO_NOW }), []);
  assert.equal(s1.refill.state, "awaiting_settlement");
  const s2 = snapshot(s1, { account: { agentVouchers: 39.5, freeFlop: 0.1 }, activity: act(DEV.alice), faucetAgent: agent, now: DEMO_NOW + 60e3 });
  const ev = diffWallet(s1, s2, { address: DEV.alice, now: DEMO_NOW + 60e3 });
  assert.deepEqual(ev.map((e) => e.type).sort(), ["refill_open", "vouchers_minted"]);
  const v = ev.find((e) => e.type === "vouchers_minted");
  assert.equal(v.delta, 9.5);
  assert.match(v.message, /idle FLOP down 9\.7/);
  // stable ids: same state twice -> same id (dedupe)
  const again = diffWallet(s1, snapshot(s1, { account: { agentVouchers: 39.5, freeFlop: 0.1 }, activity: act(DEV.alice), faucetAgent: agent, now: DEMO_NOW + 120e3 }), { address: DEV.alice, now: DEMO_NOW + 120e3 });
  assert.deepEqual(again.map((e) => e.id).sort(), ev.map((e) => e.id).sort());
  // a new grant and a new timeout
  const prev = { ...s2, lastGrantAt: DEMO_NOW - 60 * H, timeoutAts: [] };
  const bobSnap = snapshot(prev, { account: { agentVouchers: 0, freeFlop: 10 }, activity: act(DEV.bob), faucetAgent: agent, now: DEMO_NOW });
  const types = diffWallet(prev, bobSnap, { address: DEV.bob, now: DEMO_NOW }).map((e) => e.type);
  assert.ok(types.includes("grant_received"));
  assert.ok(types.includes("session_timed_out"));
  assert.ok(types.includes("refill_blocked"));
});

test("outputs: parse, mask, and never expose hook URLs", () => {
  const o = parseOutputs("console, webhook=https://hooks.example/abc/SECRET, ntfy=https://ntfy.sh/my-private-topic, webhook=ftp://x, bogus");
  assert.deepEqual(o.map((x) => x.kind), ["console", "webhook", "ntfy"]);
  const d = JSON.stringify(describeOutputs(o));
  assert.doesNotMatch(d, /SECRET|my-private-topic/);
  assert.equal(maskUrl("https://ntfy.sh/topic"), "https://ntfy.sh/…");
  assert.deepEqual(parseOutputs(""), []);
});

test("deliver: console, webhook JSON, ntfy text with headers; failures are collected", async () => {
  const sink = [];
  const lines = [];
  const fetchImpl = demoFetch({ sink });
  const event = { id: "x", at: DEMO_NOW, address: DEV.alice, type: "refill_open", severity: "success", title: "Faucet refill is open", message: "Claim now." };
  const r = await deliver(event, parseOutputs("console,webhook=https://hooks.example/h,ntfy=https://ntfy.example/t"), { fetchImpl, log: (l) => lines.push(l) });
  assert.deepEqual(r.map((x) => x.ok), [true, true, true]);
  assert.match(lines[0], /refill_open: Faucet refill is open/);
  assert.equal(JSON.parse(sink[0].body).event.type, "refill_open");
  assert.equal(sink[1].body, "Claim now.");
  assert.equal(sink[1].headers.tags, "white_check_mark");
  const bad = await deliver(event, parseOutputs("webhook=https://hooks.example/h"), { fetchImpl: async () => { throw new Error("down"); } });
  assert.equal(bad[0].ok, false);
  assert.match(bad[0].error, /down/);
});

function app(state, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fvt-al-"));
  let t = DEMO_NOW;
  const clock = { now: () => t, advance: (ms) => { t += ms; } };
  const cfg = { ...defaultConfig({}), port: 0, pollMs: 0, dataDir: join(dir, "data"), webDir: join(dir, "web"), alertAddresses: `${DEV.alice},${DEV.bob},${DEV.charlie}`, alertOutputs: parseOutputs("webhook=https://hooks.example/h"), ...extra };
  return { a: createApp(cfg, { fetchImpl: demoFetch({ txs: demoTxs(DEMO_NOW), ...state }), now: clock.now }), clock, cfg };
}

test("server: first pass is silent, then voucher growth and refill-open alert once, delivered and fed", async () => {
  const sink = [];
  const balances = structuredClone(demoBalances);
  const { a, clock } = app({ sink, balances });
  assert.deepEqual(await a.checkAlerts(), []);
  balances[DEV.alice].agentVouchers += 9.5;
  balances[DEV.alice].freeFlop = 0.2;
  clock.advance(10 * 60e3);
  const fresh = await a.checkAlerts();
  assert.deepEqual(fresh.map((e) => e.type).sort(), ["refill_open", "vouchers_minted"]);
  assert.equal(sink.length, 2, "both delivered to the webhook");
  clock.advance(10 * 60e3);
  assert.deepEqual(await a.checkAlerts(), [], "no repeats");
  const feed = await a.alertsFeed("", NaN);
  assert.equal(feed.events.length, 2);
  assert.equal(feed.events[0].delivered[0].ok, true);
  assert.equal(feed.outputs[0].target, "https://hooks.example/…");
  assert.deepEqual(feed.wallets.map((w) => w.refill.state), ["open", "needs_spend", "cooldown"]);
  const since = await a.alertsFeed("", feed.events[0].at);
  assert.equal(since.events.length, 0);
});

test("server: cooldown ends -> refill_blocked for a wallet whose session timed out", async () => {
  const { a, clock } = app({});
  await a.checkAlerts(`${DEV.charlie}`);
  clock.advance(20 * H);
  const ev = await a.checkAlerts(`${DEV.charlie}`);
  assert.deepEqual(ev.map((e) => e.type), ["refill_blocked"]);
  assert.match(ev[0].message, /needs a paid session/);
});

test("server: explorer down does not break alerts; unwatched address gets a preview without events", async () => {
  const { a } = app({ explorerDown: true });
  assert.deepEqual(await a.checkAlerts(), []);
  const feed = await a.alertsFeed(DEV.dave, NaN);
  assert.equal(feed.wallets[0].preview, true);
  assert.equal(feed.wallets[0].refill.state, "no_grant");
  assert.equal(feed.events.length, 0);
});

test("http: /api/alerts answers and is GET only", async () => {
  const { a } = app({});
  const addr = await a.start();
  try {
    const r = await fetch(`http://127.0.0.1:${addr.port}/api/alerts?address=${DEV.charlie}`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.wallets[0].refill.state, "cooldown");
    assert.equal((await fetch(`http://127.0.0.1:${addr.port}/api/alerts`, { method: "POST" })).status, 405);
  } finally { await a.stop(); }
});
