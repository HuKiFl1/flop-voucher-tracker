import { test } from "node:test";
import assert from "node:assert/strict";
import {
  utcDayKey, utcDayStart, pushSample, loadHistory, seriesFromHistory, dailyDeltas,
  historyNote, referralStats, rankSponsors, rankEarners, firstSessionHref,
  presentDashboard, demoDashboardHistory, uniqueTransfers, DASHBOARD_WINDOW_DAYS,
  HISTORY_MIN_INTERVAL_MS,
} from "../src/dashboard.mjs";
import { extractTransfers, MIN_TRANSFER_FLOP } from "../src/referrals.mjs";
import { DEV, DEMO_NOW } from "../src/demo-fixtures.mjs";

const DAY = 86_400_000;
const H = 3600e3;

test("utcDayKey and utcDayStart are UTC, not local", () => {
  const ms = Date.parse("2026-11-30T22:00:00Z");
  assert.equal(utcDayKey(ms), "2026-11-30");
  assert.equal(utcDayStart(ms), Date.parse("2026-11-30T00:00:00Z"));
});

test("loadHistory drops malformed rows and sorts by time", () => {
  const rows = loadHistory([
    { at: 200, agentVouchers: 2, referralsSettled: 1 },
    { at: "x", agentVouchers: 1, referralsSettled: 0 },
    { at: 100, agentVouchers: 1, referralsSettled: 0 },
  ]);
  assert.deepEqual(rows.map((r) => r.at), [100, 200]);
});

test("pushSample updates the last point inside the interval, then appends, then caps", () => {
  let h = [];
  h = pushSample(h, { at: 1_000, agentVouchers: 10, referralsSettled: 1 }, { minIntervalMs: 60_000, max: 3 });
  h = pushSample(h, { at: 10_000, agentVouchers: 11, referralsSettled: 1 }, { minIntervalMs: 60_000, max: 3 });
  assert.equal(h.length, 1);
  assert.equal(h[0].agentVouchers, 11);
  h = pushSample(h, { at: 80_000, agentVouchers: 12, referralsSettled: 2 }, { minIntervalMs: 60_000, max: 3 });
  h = pushSample(h, { at: 160_000, agentVouchers: 13, referralsSettled: 2 }, { minIntervalMs: 60_000, max: 3 });
  h = pushSample(h, { at: 240_000, agentVouchers: 14, referralsSettled: 3 }, { minIntervalMs: 60_000, max: 3 });
  assert.equal(h.length, 3);
  assert.deepEqual(h.map((r) => r.agentVouchers), [12, 13, 14]);
});

test("seriesFromHistory fills forward by UTC day and leaves earlier days blank", () => {
  const now = Date.parse("2026-11-30T22:00:00Z");
  const history = [
    { at: now - 2 * DAY, agentVouchers: 100, referralsSettled: 1 },
    { at: now - 2 * DAY + H, agentVouchers: 110, referralsSettled: 1 },
    { at: now, agentVouchers: 130, referralsSettled: 2 },
  ];
  const series = seriesFromHistory(history, { now, days: 5, field: "agentVouchers" });
  assert.equal(series.length, 5);
  assert.deepEqual(series.map((p) => p.key), ["2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30"]);
  assert.equal(series[0].value, null);
  assert.equal(series[1].value, null);
  assert.equal(series[2].value, 110, "last sample of that UTC day wins");
  assert.equal(series[3].value, 110, "carried forward");
  assert.equal(series[4].value, 130);
});

test("dailyDeltas treat the first known day as a baseline, not a jump from zero", () => {
  const points = [
    { key: "a", value: null },
    { key: "b", value: 100 },
    { key: "c", value: 130 },
    { key: "d", value: 120 },
  ];
  const d = dailyDeltas(points);
  assert.equal(d[0].delta, 0);
  assert.equal(d[1].delta, 0);
  assert.equal(d[2].delta, 30);
  assert.equal(d[3].delta, 0, "drops do not become negative bars");
});

test("historyNote explains an empty series and a late start", () => {
  const now = Date.parse("2026-11-30T22:00:00Z");
  assert.match(historyNote([], { now, days: 14 }), /begins sampling/);
  const late = historyNote([{ at: now - DAY, agentVouchers: 1, referralsSettled: 0 }], { now, days: 14 });
  assert.match(late, /began sampling/);
  assert.equal(historyNote(demoDashboardHistory(now), { now, days: 14 }), null);
});

test("referralStats counts pending, settled, rejected reasons, and unique dust", () => {
  const pairs = [
    { state: "settled", reason: null },
    { state: "pending", reason: "awaiting_first_session" },
    { state: "claimed_unverified", reason: null },
    { state: "rejected", reason: "self" },
    { state: "rejected", reason: "prior_session" },
  ];
  const dust = [
    { at: 1, hash: "0x1", from: "a", to: "b", amountFlop: 0.1 },
    { at: 1, hash: "0x1", from: "a", to: "b", amountFlop: 0.1 },
  ];
  const s = referralStats(pairs, { dust });
  assert.equal(s.settled, 1);
  assert.equal(s.pending, 2, "claimed_unverified sits with pending");
  assert.equal(s.claimedUnverified, 1);
  assert.equal(s.rejected, 3, "two rejects plus one unique dust");
  assert.deepEqual(s.reasons.map((r) => [r.reason, r.label, r.count]), [
    ["dust", "Dust", 1],
    ["prior_session", "Prior session", 1],
    ["self", "Self-referral", 1],
  ]);
  assert.equal(uniqueTransfers(dust).length, 1);
});

test("rankSponsors and rankEarners are stable and capped", () => {
  const sponsors = rankSponsors({
    z: { address: "z", referralsSettled: 2, pending: 0, rejected: 0 },
    a: { address: "a", referralsSettled: 2, pending: 1, rejected: 0 },
    b: { address: "b", referralsSettled: 0, pending: 3, rejected: 0 },
  }, { limit: 2 });
  assert.deepEqual(sponsors.map((r) => r.address), ["a", "z"]);
  assert.equal(sponsors[0].rank, 1);
  const earners = rankEarners([
    { rank: 1, address: "x", agentVouchers: 9, referralsSettled: 1, settledSessions: 2, movement: "up", explorer: "https://ex/x" },
    { rank: 2, address: "y", agentVouchers: 8 },
    { rank: 3, address: "z", agentVouchers: 7 },
  ], { limit: 2 });
  assert.equal(earners.length, 2);
  assert.equal(earners[0].explorer, "https://ex/x");
  assert.equal(earners[1].referralsSettled, 0);
});

test("firstSessionHref is relative, keeps ?ref=, and prefixes an origin when given", () => {
  assert.equal(firstSessionHref({}), "/?tab=first-session");
  assert.equal(firstSessionHref({ ref: DEV.alice }), `/?ref=${DEV.alice}&tab=first-session`);
  assert.equal(
    firstSessionHref({ ref: DEV.alice, origin: "https://tracker.example" }),
    `https://tracker.example/?ref=${DEV.alice}&tab=first-session`,
  );
});

test("demoDashboardHistory is 14 UTC days ending at the given totals", () => {
  const now = DEMO_NOW;
  const h = demoDashboardHistory(now, { endVouchers: 60357.27, endReferrals: 12 });
  assert.equal(h.length, DASHBOARD_WINDOW_DAYS);
  assert.equal(h[0].at < h[h.length - 1].at, true);
  assert.equal(h[h.length - 1].at, now);
  assert.equal(h[h.length - 1].agentVouchers, 60357.27);
  assert.equal(h[h.length - 1].referralsSettled, 12);
  assert.equal(h[0].referralsSettled, 0);
  assert.ok(h[0].agentVouchers < 60357.27);
});

test("presentDashboard builds chart series, leaders, miner totals and a keyless CTA", () => {
  const now = DEMO_NOW;
  const body = presentDashboard({
    now,
    history: demoDashboardHistory(now),
    pairs: [
      { state: "settled", sponsor: DEV.alice, newcomer: DEV.eight },
      { state: "pending", sponsor: DEV.alice, newcomer: DEV.nine, reason: "awaiting_first_session" },
      { state: "rejected", sponsor: DEV.alice, newcomer: DEV.bob, reason: "prior_session" },
    ],
    bySponsor: { [DEV.alice]: { address: DEV.alice, referralsSettled: 1, pending: 1, rejected: 1, newcomers: [DEV.eight] } },
    dust: [{ at: now, hash: "0xd", from: DEV.alice, to: DEV.ferdie, amountFlop: 0.1 }],
    leaderboard: {
      network: { ok: true, agentVouchers: 60357.27, agentWallets: 128 },
      rows: [{ rank: 1, address: DEV.alice, agentVouchers: 38, referralsSettled: 1, settledSessions: 1, movement: "steady" }],
    },
    miners: [
      { name: "m9", miner: DEV.seven, ready: true, minEscrowFlop: 3.5, operator: "OtherOp", waiting: 0 },
      { name: "m27", miner: DEV.dave, ready: true, minEscrowFlop: 8.5, operator: "A", waiting: 2 },
    ],
    slotsFeed: { summary: { advertised: 1, ready: 1, exhausted: 0 }, slots: [{ miner: DEV.seven, status: "advertised", starterMaxFlop: 0.9, ready: true }] },
    faucet: { state: "open", reasons: [], dailyCap: { usedPct: 2 }, pendingGrants: 16, agent: { refillFlop: 10 } },
    alerts: [{ id: "e1", type: "referral_settled", title: "Referral settled" }],
    demo: true,
    ref: DEV.alice,
    origin: "https://tracker.example",
  });
  assert.equal(body.readOnly, true);
  assert.equal(body.keyless, true);
  assert.equal(body.demo, true);
  assert.equal(body.vouchers.networkTotal, 60357.27);
  assert.ok(body.vouchers.earnedInWindow > 0);
  assert.equal(body.vouchers.series.length, 14);
  assert.equal(body.vouchers.series[13].values.total, 60357.27);
  assert.equal(body.vouchers.topEarners[0].address, DEV.alice);
  assert.equal(body.referrals.settled, 1);
  assert.equal(body.referrals.pending, 1);
  assert.equal(body.referrals.rejected, 2);
  assert.ok(body.referrals.reasons.some((r) => r.reason === "dust" && r.count === 1));
  assert.ok(body.referrals.reasons.some((r) => r.reason === "prior_session"));
  assert.equal(body.referrals.topSponsors[0].address, DEV.alice);
  assert.equal(body.miners.ready, 2);
  assert.equal(body.miners.lowestMinEscrowFlop, 3.5);
  assert.equal(body.miners.slotsAdvertised, 1);
  assert.equal(body.cta.label, "Get your first voucher");
  assert.equal(body.cta.href, `https://tracker.example/?ref=${DEV.alice}&tab=first-session`);
  assert.equal(body.alerts.events.length, 1);
  assert.equal(body.note, null);
});

test("presentDashboard notes an empty live history and still returns a CTA", () => {
  const body = presentDashboard({ now: DEMO_NOW, history: [], demo: false });
  assert.match(body.note, /begins sampling/);
  assert.equal(body.vouchers.series.length, 0);
  assert.equal(body.cta.href, "/?tab=first-session");
});

test("extractTransfers surfaces dust separately so the dashboard can count it", () => {
  const txs = {
    data: [
      { section: "balances", method: "transferKeepAlive", sender: DEV.alice, timestamp: DEMO_NOW, hash: "0xa", params: [{ dest: { Id: DEV.ferdie }, value: String(BigInt(Math.round(0.1 * 1e18))) }] },
      { section: "balances", method: "transferKeepAlive", sender: DEV.alice, timestamp: DEMO_NOW - H, hash: "0xb", params: [{ dest: { Id: DEV.eight }, value: String(BigInt(Math.round(3.5 * 1e18))) }] },
    ],
  };
  const { inbound, outbound, dust } = extractTransfers(txs, { address: DEV.alice });
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].to, DEV.eight);
  assert.equal(dust.length, 1);
  assert.equal(dust[0].to, DEV.ferdie);
  assert.ok(dust[0].amountFlop < MIN_TRANSFER_FLOP);
  assert.equal(inbound.length, 0);
});
