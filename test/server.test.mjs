import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, defaultConfig } from "../server/app.mjs";
import { DEV, demoFetch, demoReferralSettledEvents } from "../src/demo-fixtures.mjs";

function setup(state = {}, { now = () => Date.parse("2026-11-30T22:00:00Z"), config = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fvt-"));
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<!doctype html><title>t</title>");
  const calls = [];
  const f = demoFetch(state);
  const fetchImpl = (url, opts) => { calls.push(String(url)); return f(url, opts); };
  const cfg = { ...defaultConfig({}), port: 0, pollMs: 0, dataDir: join(dir, "data"), webDir: join(dir, "web"), ...config };
  return { app: createApp(cfg, { fetchImpl, now }), calls };
}

async function withServer(app, fn) {
  const addr = await app.start();
  try { return await fn(`http://127.0.0.1:${addr.port}`); } finally { await app.stop(); }
}

test("overview: vouchers, nudges, faucet, miners and reports in one call", async () => {
  const { app } = setup();
  const o = await app.overview(`${DEV.alice},${DEV.bob},${DEV.charlie},${DEV.dave},bogus`);
  assert.deepEqual(o.addresses.invalid.map((i) => i.address), ["bogus"]);
  const kinds = Object.fromEntries(o.vouchers.accounts.map((a) => [a.address, a.nudge.kind]));
  assert.deepEqual(kinds, { [DEV.alice]: "spend", [DEV.bob]: "starter", [DEV.charlie]: "claim", [DEV.dave]: "is_miner" });
  assert.equal(o.faucet.state, "open");
  assert.equal(o.miners.list.length, 4, "both miner sources merged");
  assert.equal(o.miners.concentration.singleOperator, false);
  assert.equal(o.reports.ok, true);
  assert.ok(o.reports.reports.some((r) => r.number === 2203));
  assert.equal(o.idleFlop, 9.81);
  assert.match(o.vouchers.accounts[0].explorer, /\/account\/5Grw/);
});

test("overview: tracked wallets count as own, so a tracked miner is never suggested", async () => {
  const { app } = setup();
  const o = await app.overview(`${DEV.alice},${DEV.eve}`);
  const alice = o.vouchers.accounts.find((a) => a.address === DEV.alice);
  assert.notEqual(alice.nudge.miner.miner, DEV.eve);
  const others = await app.overview(`${DEV.alice},${DEV.eve}`, { own: false });
  assert.equal(others.vouchers.accounts.find((a) => a.address === DEV.alice).nudge.miner.miner, DEV.eve);
});

test("overview: a failing miner source does not break the others", async () => {
  const { app } = setup({ minersBDown: true });
  const o = await app.overview(DEV.bob);
  assert.equal(o.miners.list.length, 3);
  assert.equal(o.vouchers.accounts[0].nudge.kind, "below_min");
  const ok = await setup().app.overview(DEV.bob);
  assert.equal(ok.vouchers.accounts[0].nudge.kind, "starter");
});

test("overview: no addresses skips the voucher call", async () => {
  const { app, calls } = setup();
  const o = await app.overview("");
  assert.equal(o.vouchers.accounts.length, 0);
  assert.ok(!calls.some((c) => c.includes("/api/vouchers")));
});

test("faucet failure modes surface as degraded/unreachable, not errors", async () => {
  const a = setup({ healthDown: false, health: { ready: false } }).app;
  assert.equal((await a.overview("")).faucet.state, "degraded");
  const b = setup({ limitsDown: true, healthDown: true }).app;
  assert.equal((await b.overview("")).faucet.state, "unreachable");
  const c = setup({ githubDown: true }).app;
  assert.equal((await c.overview("")).reports.ok, false);
});

test("probe records history and computes uptime", async () => {
  const { app } = setup();
  await app.probe();
  await app.probe();
  assert.equal(app.history.length, 2);
  const o = await app.overview("");
  assert.equal(o.faucet.uptime24hPct, 100);
  assert.equal(o.faucet.changes.length, 1);
});

test("caches upstream calls", async () => {
  const { app, calls } = setup();
  await app.overview(DEV.alice);
  await app.overview(DEV.alice);
  assert.equal(calls.filter((c) => c.includes("/api/vouchers")).length, 1);
  assert.equal(calls.filter((c) => c.endsWith("/limits")).length, 1);
  assert.equal(calls.filter((c) => c.includes("api.github.com")).length, 1);
});

test("http: api routes, read-only methods, static files and traversal", async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const o = await (await fetch(`${base}/api/overview?address=${DEV.alice}`)).json();
    assert.equal(o.vouchers.accounts[0].nudge.kind, "spend");
    assert.equal((await fetch(`${base}/api/faucet`)).status, 200);
    assert.equal((await fetch(`${base}/api/miners`)).status, 200);
    assert.equal((await fetch(`${base}/api/reports`)).status, 200);
    assert.equal((await fetch(`${base}/api/starter-slots`)).status, 200);
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    assert.equal((await fetch(`${base}/api/overview`, { method: "POST" })).status, 405);
    const html = await fetch(`${base}/`);
    assert.equal(html.status, 200);
    assert.match(await html.text(), /<title>t<\/title>/);
    assert.equal((await fetch(`${base}/..%2f..%2fetc%2fpasswd.txt`)).status, 404);
    assert.equal((await fetch(`${base}/api/overview`)).headers.get("cache-control"), "no-store");
  });
});

test("leaderboard: opt-in plus public explorer wallets, ranked, no favourite flag", async () => {
  const { app, calls } = setup();
  const board = await app.leaderboard(`${DEV.alice},${DEV.bob}`);
  const addrs = board.rows.map((r) => r.address);
  assert.ok(addrs.includes(DEV.alice) && addrs.includes(DEV.bob));
  assert.ok(addrs.includes(DEV.eve) && addrs.includes(DEV.ferdie) && addrs.includes(DEV.charlie), "public session owners and open senders appear");
  assert.ok(!addrs.includes(DEV.dave), "miner settle sender is not added as an agent");
  assert.equal(board.rows[0].address, DEV.alice);
  assert.equal(board.rows[0].rank, 1);
  assert.equal(board.rows[0].agentVouchers, 38);
  assert.ok(board.rows[0].sources.includes("opt_in"));
  assert.ok(board.rows[0].sources.includes("public_session"));
  assert.equal(board.network.ok, true);
  assert.equal(board.network.agentWallets, 128);
  assert.equal(board.coverage.optIn, 2);
  assert.ok(board.limits.notes.length >= 5);
  assert.ok(!board.rows.some((r) => "highlight" in r || "isOurs" in r || "featured" in r));
  assert.ok(calls.some((c) => c.includes("/api/leaderboard")));
  assert.ok(calls.some((c) => c.includes("/api/sessions")));
  assert.ok(calls.some((c) => c.includes("/api/transactions")));
  assert.ok(calls.filter((c) => c.includes("/api/vouchers")).length >= 1);
});

test("leaderboard: second pass records movement and a settlement event", async () => {
  const state = { balances: {
    [DEV.alice]: { freeFlop: 0.3, agentVouchers: 38, minerFeeVouchers: 0, minerBlockVouchers: 0 },
    [DEV.eve]: { freeFlop: 0.2, agentVouchers: 19, minerFeeVouchers: 0, minerBlockVouchers: 0 },
  } };
  const now = { t: Date.parse("2026-11-30T20:00:00Z") };
  const { app } = setup(state, { now: () => now.t });
  const first = await app.leaderboard(DEV.alice);
  const alice0 = first.rows.find((r) => r.address === DEV.alice);
  assert.equal(alice0.movement, "new");
  assert.equal(alice0.settledSessions, 0);
  state.balances[DEV.alice].agentVouchers = 47.5;
  now.t += 3600e3;
  const second = await app.leaderboard(DEV.alice);
  const alice = second.rows.find((r) => r.address === DEV.alice);
  assert.equal(alice.movement, "up");
  assert.equal(alice.agentVouchersDelta, 9.5);
  assert.equal(alice.settledSessions, 1);
  assert.equal(alice.settledSessionsDelta, 1);
});

test("leaderboard: explorer 503 is not retried until Retry-After, even after the cache TTL", async () => {
  const now = { t: Date.parse("2026-11-30T20:00:00Z") };
  const { app, calls } = setup(
    { sessionsDown: true, sessionsRetryAfter: 30 },
    { now: () => now.t, config: { leaderboardCacheMs: 1_000 } },
  );
  const a = await app.leaderboard(DEV.alice);
  const n = calls.filter((c) => c.includes("/api/sessions")).length;
  assert.ok(n >= 1);
  assert.ok(a.warnings.some((w) => /sessions/.test(w) && /503/.test(w)));
  now.t += 5_000; // past the 1s cache TTL, still inside the 30s Retry-After
  const b = await app.leaderboard(DEV.alice);
  assert.equal(calls.filter((c) => c.includes("/api/sessions")).length, n, "respects Retry-After after a 503");
  assert.ok(a.rows.some((r) => r.address === DEV.alice) && b.rows.some((r) => r.address === DEV.alice));
});

test("http: GET /api/leaderboard is read-only and listed", async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/api/leaderboard?address=${DEV.alice}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const board = await res.json();
    assert.ok(Array.isArray(board.rows));
    assert.ok(board.rows[0].rank >= 1);
    assert.equal((await fetch(`${base}/api/leaderboard`, { method: "POST" })).status, 405);
  });
});

test("starter-slots: advertised pick, choice for a new 1 FLOP wallet, no spend", async () => {
  const { app, calls } = setup();
  const body = await app.starterSlots(DEV.bob);
  assert.equal(body.readOnly, true);
  assert.ok(body.slots.some((s) => s.miner === DEV.seven && s.status === "advertised" && s.starterMaxFlop === 0.9));
  assert.equal(body.accounts[0].choice.address, DEV.seven);
  assert.equal(body.accounts[0].choice.maxFlop, 0.9);
  assert.match(body.accounts[0].choice.warning, /not published/);
  assert.ok(calls.some((c) => c.includes("/pick")));
  assert.ok(!calls.some((c) => /session\/open|session\/run/.test(c)));
});

test("starter-slots: 402 used-up pick reports exhausted and does not choose a miner", async () => {
  const { app } = setup({ starterExhausted: true });
  const body = await app.starterSlots(DEV.bob);
  assert.ok(body.slots.every((s) => s.miner !== DEV.seven || s.status === "exhausted"));
  assert.equal(body.accounts[0].choice.miner, null);
  assert.equal(body.accounts[0].choice.reason, "exhausted");
  const o = await app.overview(DEV.bob);
  assert.equal(o.vouchers.accounts[0].nudge.kind, "below_min");
});

test("starter-slots: published remaining capacity is passed through", async () => {
  const { app } = setup({ starterRemaining: 2 });
  const body = await app.starterSlots(DEV.bob);
  const slot = body.slots.find((s) => s.miner === DEV.seven);
  assert.equal(slot.remainingCapacity, 2);
  assert.equal(slot.capacityPublished, true);
  assert.equal(body.accounts[0].choice.warning, null);
});

test("http: GET /api/starter-slots is read-only", async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const r = await fetch(`${base}/api/starter-slots?address=${DEV.bob}`);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.readOnly, true);
    assert.ok(body.slots.length >= 1);
    assert.equal((await fetch(`${base}/api/starter-slots`, { method: "POST" })).status, 405);
  });
});

test("referrals: Alice's demo transfer to eight is settled, nine is still pending", async () => {
  const { app } = setup();
  const body = await app.referrals(DEV.alice);
  assert.equal(body.readOnly, true);
  assert.equal(body.sponsor, DEV.alice);
  assert.match(body.link, new RegExp(`[?&]ref=${DEV.alice}`));
  assert.equal(body.steps.length, 4);
  assert.equal(body.bySponsor[DEV.alice].referralsSettled, 1);
  const eight = body.pairs.find((r) => r.newcomer === DEV.eight);
  const nine = body.pairs.find((r) => r.newcomer === DEV.nine);
  assert.equal(eight.state, "settled");
  assert.equal(eight.source, "observed");
  assert.equal(nine.state, "pending");
  assert.equal(nine.reason, "awaiting_first_session");
});

test("referral-link: keyless URL, no network, rejects a bad address", async () => {
  const { app, calls } = setup();
  const ok = await app.referralLink(DEV.alice, { origin: "https://tracker.example" });
  assert.equal(ok.ok, true);
  assert.equal(ok.link, `https://tracker.example/?ref=${DEV.alice}&tab=first-session`);
  assert.equal(ok.readOnly, true);
  const bad = await app.referralLink("bogus");
  assert.equal(bad.ok, false);
  assert.equal(calls.length, 0, "building a link must not touch the network");
});

test("leaderboard: referrals settled column for a sponsor, no favourite flag", async () => {
  const { app } = setup();
  const board = await app.leaderboard(DEV.alice);
  const alice = board.rows.find((r) => r.address === DEV.alice);
  assert.equal(alice.referralsSettled, 1);
  assert.equal(alice.referralsSettledDelta, 0);
  assert.ok(board.limits.notes.some((n) => /Referrals settled/.test(n)));
  assert.ok(!board.rows.some((r) => "highlight" in r || "isOurs" in r || "featured" in r));
});

test("alerts: a newly settled referral fires once after the baseline pass", async () => {
  const state = { balances: structuredClone((await import("../src/demo-fixtures.mjs")).demoBalances), txs: (await import("../src/demo-fixtures.mjs")).demoTxs(Date.parse("2026-11-30T22:00:00Z")) };
  // Start with nine still pending (as in the demo fixtures), then settle it on the second pass.
  const now = { t: Date.parse("2026-11-30T22:00:00Z") };
  const { app } = setup(state, { now: () => now.t });
  const first = await app.checkAlerts(DEV.alice, { send: false });
  assert.ok(!first.some((e) => e.type === "referral_settled"));
  const H = 3600e3;
  const nine = DEV.nine;
  const alice = DEV.alice;
  const transfer = state.txs[nine][0];
  state.txs[nine] = [
    { hash: "0xopen9", section: "computeChannel", method: "forceOpen", sender: nine, params: [], success: true, timestamp: now.t + H },
    transfer,
  ];
  state.balances[nine] = { freeFlop: 0.2, agentVouchers: 3.5, minerFeeVouchers: 0, minerBlockVouchers: 0 };
  now.t += 2 * H;
  const second = await app.checkAlerts(DEV.alice, { send: false });
  const ev = second.filter((e) => e.type === "referral_settled");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].address, alice);
  assert.equal(ev[0].newcomer, nine);
  const third = await app.checkAlerts(DEV.alice, { send: false });
  assert.ok(!third.some((e) => e.type === "referral_settled"));
});

test("http: GET /api/referral-link and /api/referrals are read-only", async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const link = await (await fetch(`${base}/api/referral-link?sponsor=${DEV.alice}&origin=https://tracker.example`)).json();
    assert.equal(link.ok, true);
    assert.match(link.link, /ref=/);
    const refs = await (await fetch(`${base}/api/referrals?sponsor=${DEV.alice}`)).json();
    assert.equal(refs.readOnly, true);
    assert.equal(refs.bySponsor[DEV.alice].referralsSettled, 1);
    assert.equal((await fetch(`${base}/api/referrals`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${base}/api/referral-link`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${base}/api/referral-link`)).status, 200); // still 200, body.ok false
  });
});

test("dashboard: demo series, reason counts, miner escrow, wallet refill and keyless CTA", async () => {
  const { app } = setup({}, { config: { demo: true } });
  const d = await app.dashboard("", { ref: DEV.alice, origin: "https://tracker.example" });
  assert.equal(d.readOnly, true);
  assert.equal(d.keyless, true);
  assert.equal(d.demo, true);
  assert.equal(d.vouchers.series.length, 14);
  assert.equal(d.vouchers.networkTotal, 60357.27);
  assert.ok(d.vouchers.earnedInWindow > 0);
  assert.equal(d.referrals.settled, 1);
  assert.equal(d.referrals.pending, 1);
  assert.ok(d.referrals.rejected >= 2, "prior_session plus dust");
  assert.ok(d.referrals.reasons.some((r) => r.reason === "prior_session"));
  assert.ok(d.referrals.reasons.some((r) => r.reason === "dust"));
  assert.equal(d.referrals.topSponsors[0].address, DEV.alice);
  assert.ok(d.vouchers.topEarners.some((r) => r.address === DEV.alice));
  assert.ok(d.miners.ready >= 1);
  assert.equal(d.miners.lowestMinEscrowFlop, 3.5);
  assert.equal(d.faucet.state, "open");
  assert.equal(d.cta.href, `https://tracker.example/?ref=${DEV.alice}&tab=first-session`);
  assert.ok(d.alerts.events.length >= 1);
  assert.equal(d.wallet, null);
});

test("dashboard: looked-up wallet includes faucet refill countdown", async () => {
  const { app } = setup({}, { config: { demo: true } });
  const d = await app.dashboard(DEV.charlie);
  assert.equal(d.wallet.address, DEV.charlie);
  assert.equal(d.wallet.refill.state, "cooldown");
  assert.ok(d.wallet.refill.opensAt > Date.parse("2026-11-30T22:00:00Z"));
  assert.deepEqual(d.addresses.valid, [DEV.charlie]);
});

test("dashboard: live mode records a history sample and notes a short series", async () => {
  const { app } = setup(); // demo defaults to false via defaultConfig({})
  assert.equal(app.dashboardHistory.length, 0);
  const d = await app.dashboard("");
  assert.equal(d.demo, false);
  assert.equal(app.dashboardHistory.length, 1);
  assert.equal(app.dashboardHistory[0].agentVouchers, 60357.27);
  assert.match(d.note, /began sampling|begins sampling/);
});

test("http: GET /api/dashboard is read-only and /dashboard serves the UI", async () => {
  const { app } = setup({}, { config: { demo: true } });
  await withServer(app, async (base) => {
    const d = await (await fetch(`${base}/api/dashboard?address=${DEV.alice}&ref=${DEV.alice}`)).json();
    assert.equal(d.readOnly, true);
    assert.equal(d.wallet.address, DEV.alice);
    assert.equal((await fetch(`${base}/api/dashboard`, { method: "POST" })).status, 405);
    const page = await fetch(`${base}/dashboard`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type"), /html/);
  });
});


test("http: GET /api/sponsored fails closed without a log, and lists events from a file", async () => {
  const { app } = setup();
  await withServer(app, async (base) => {
    const missing = await (await fetch(`${base}/api/sponsored?address=${DEV.alice}`)).json();
    assert.equal(missing.readOnly, true);
    assert.equal(missing.available, false);
    assert.equal(missing.reason, "no event log");
    assert.deepEqual(missing.asSponsor, []);
    assert.equal((await fetch(`${base}/api/sponsored`, { method: "POST" })).status, 405);
  });

  const evFile = join(mkdtempSync(join(tmpdir(), "fvt-ev-")), "referral-settled.json");
  writeFileSync(evFile, JSON.stringify({ referral_events: demoReferralSettledEvents(Date.parse("2026-11-30T22:00:00Z")) }));
  const { app: withLog } = setup({}, { config: { referralEventsPath: evFile } });
  await withServer(withLog, async (base) => {
    const hit = await (await fetch(`${base}/api/sponsored?address=${DEV.alice}`)).json();
    assert.equal(hit.available, true);
    assert.equal(hit.asSponsorCount, 1);
    assert.equal(hit.asSponsor[0].newcomer, DEV.eight);
    assert.equal(hit.asSponsor[0].v, "agentwork.referral-settled/1");
    const bob = await (await fetch(`${base}/api/sponsored?address=${DEV.bob}`)).json();
    assert.equal(bob.available, true);
    assert.equal(bob.asSponsorCount, 0);
  });
});
