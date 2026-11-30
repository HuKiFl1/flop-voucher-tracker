import { test } from "node:test";
import assert from "node:assert/strict";
import {
  planckToFlop, normalizeNetworkLeaderboard, collectPublicWallets, mergeWalletSet,
  observedSettlements, rankRows, nextSnapshot, retryAt, shouldRefresh,
  VOUCHER_BATCH, DATA_LIMITS,
} from "../src/leaderboard.mjs";
import { DEV } from "../src/demo-fixtures.mjs";

const T0 = Date.parse("2026-11-30T20:00:00Z");

test("planckToFlop reads explorer decimal strings", () => {
  assert.equal(planckToFlop("9000000000000000000"), 9);
  assert.equal(planckToFlop("9,000,000,000,000,000,000"), 9);
  assert.equal(planckToFlop("0"), 0);
  assert.equal(planckToFlop(""), 0);
});

test("normalizeNetworkLeaderboard reads flopmesh totals and not a fake agent top list", () => {
  const n = normalizeNetworkLeaderboard({
    ts: "2026-11-30T22:55:04.617Z",
    minerFee: { total: 55_013.57, wallets: 444, top15: [{ addr: DEV.dave, bal: 100 }] },
    minerBlock: { total: 0 },
    agent: { total: 64_721.85, wallets: 9685 },
  });
  assert.equal(n.ok, true);
  assert.equal(n.agentVouchers, 64_721.85);
  assert.equal(n.agentWallets, 9685);
  assert.equal(n.minerFeeWallets, 444);
  assert.equal(n.minerTop15, 1);
  assert.equal(normalizeNetworkLeaderboard(null).ok, false);
});

test("collectPublicWallets takes session owners and open senders, not settle senders or miner top lists", () => {
  const sessions = [
    { owner: DEV.alice, status: "active", created_at: T0, spent: "9000000000000000000" },
    { owner: DEV.bob, status: "revoked", created_at: T0 - 1000, spent: "0" },
    { owner: "not-an-address", status: "active", created_at: T0 },
  ];
  const txs = [
    { section: "computeChannel", method: "forceOpen", sender: DEV.charlie, success: true, timestamp: T0 + 50 },
    { section: "computeChannel", method: "openChannelWithProfiledOffer", sender: DEV.alice, success: true, timestamp: T0 + 80 },
    { section: "computeChannel", method: "settle", sender: DEV.dave, success: true, timestamp: T0 + 90 },
    { section: "balances", method: "transferKeepAlive", sender: DEV.eve, success: true, timestamp: T0 + 100 },
  ];
  const found = collectPublicWallets({ sessions, txs });
  const by = Object.fromEntries(found.map((w) => [w.address, w]));
  assert.deepEqual(Object.keys(by).sort(), [DEV.bob, DEV.alice, DEV.charlie].sort());
  assert.ok(by[DEV.alice].sources.includes("public_session"));
  assert.ok(by[DEV.alice].sources.includes("public_tx"));
  assert.equal(by[DEV.alice].openSessions, 1);
  assert.equal(by[DEV.alice].spentFlop, 9);
  assert.equal(by[DEV.bob].openSessions, 0);
  assert.equal(by[DEV.charlie].sources.join(), "public_tx");
  assert.equal(by[DEV.dave], undefined);
  assert.equal(by[DEV.eve], undefined);
});

test("mergeWalletSet keeps every opt-in address and caps only the public fill, with no favourite wallet", () => {
  const publicWallets = [
    { address: DEV.eve, sources: ["public_session"], lastActivityAt: T0, openSessions: 1, spentFlop: 0 },
    { address: DEV.ferdie, sources: ["public_tx"], lastActivityAt: T0 + 10, openSessions: 0, spentFlop: 0 },
    { address: DEV.dave, sources: ["public_session"], lastActivityAt: T0 - 10, openSessions: 1, spentFlop: 0 },
  ];
  const merged = mergeWalletSet({ optIn: [DEV.alice, DEV.bob], publicWallets, maxTotal: 4 });
  assert.equal(merged.optIn, 2);
  assert.equal(merged.capped, true);
  assert.equal(merged.wallets.length, 4);
  const addrs = merged.wallets.map((w) => w.address);
  assert.ok(addrs.includes(DEV.alice) && addrs.includes(DEV.bob));
  // Remaining slots go to the most recently active public wallets (ferdie, then eve). Dave is the oldest, so he is the one dropped.
  assert.ok(addrs.includes(DEV.ferdie) && addrs.includes(DEV.eve));
  assert.ok(!addrs.includes(DEV.dave));
  const alice = merged.wallets.find((w) => w.address === DEV.alice);
  assert.deepEqual(alice.sources, ["opt_in"]);
});

test("mergeWalletSet unions sources when an opt-in wallet is also public", () => {
  const merged = mergeWalletSet({
    optIn: [DEV.alice],
    publicWallets: [{ address: DEV.alice, sources: ["public_session"], lastActivityAt: T0, openSessions: 2, spentFlop: 1 }],
  });
  const a = merged.wallets[0];
  assert.deepEqual(a.sources.sort(), ["opt_in", "public_session"]);
  assert.equal(a.openSessions, 2);
  assert.equal(merged.public, 0);
  assert.equal(merged.optIn, 1);
});

test("observedSettlements counts one event per voucher increase, and starts at zero", () => {
  assert.equal(observedSettlements(undefined, 38), 0);
  assert.equal(observedSettlements({ agentVouchers: 38, settledSessions: 3 }, 38), 3);
  assert.equal(observedSettlements({ agentVouchers: 38, settledSessions: 3 }, 47.5), 4);
  assert.equal(observedSettlements({ agentVouchers: 38, settledSessions: 3 }, 37), 3);
});

test("rankRows sorts by vouchers, then settled sessions, then movement, then address, and never flags a favourite", () => {
  const accounts = [
    { address: DEV.bob, agentVouchers: 10, minerFeeVouchers: 0, freeFlop: 0 },
    { address: DEV.alice, agentVouchers: 20, minerFeeVouchers: 0, freeFlop: 1 },
    { address: DEV.charlie, agentVouchers: 10, minerFeeVouchers: 0, freeFlop: 0 },
  ];
  const prev = {
    baselineAt: T0,
    baseline: {
      [DEV.alice]: { rank: 2, agentVouchers: 10, settledSessions: 1 },
      [DEV.bob]: { rank: 1, agentVouchers: 20, settledSessions: 2 },
      [DEV.charlie]: { rank: 3, agentVouchers: 10, settledSessions: 0 },
    },
    current: {
      [DEV.alice]: { rank: 2, agentVouchers: 10, settledSessions: 1 },
      [DEV.bob]: { rank: 1, agentVouchers: 20, settledSessions: 2 },
      [DEV.charlie]: { rank: 3, agentVouchers: 10, settledSessions: 0 },
    },
  };
  const rows = rankRows({ accounts, prev, networkAgentTotal: 100, now: T0 + 3600e3 });
  // alice 20 (up from 10) first; bob and charlie both 10, bob keeps 2 observed settlements so ranks ahead.
  assert.deepEqual(rows.map((r) => r.address), [DEV.alice, DEV.bob, DEV.charlie]);
  assert.equal(rows[0].rank, 1);
  assert.equal(rows[0].address, DEV.alice);
  assert.equal(rows[0].movement, "up");
  assert.equal(rows[0].agentVouchersDelta, 10);
  assert.equal(rows[0].settledSessions, 2);
  assert.equal(rows[0].rankDelta, 1);
  assert.equal(rows[0].agentSharePct, 20);
  assert.ok(!("highlight" in rows[0]) && !("isOurs" in rows[0]) && !("featured" in rows[0]));
  const bob = rows.find((r) => r.address === DEV.bob);
  assert.equal(bob.movement, "down");
  assert.equal(bob.rankDelta, -1);
});

test("rankRows breaks a tie on settled sessions, then on recent movement, then on address", () => {
  const accounts = [
    { address: DEV.bob, agentVouchers: 5, minerFeeVouchers: 0, freeFlop: 0 },
    { address: DEV.alice, agentVouchers: 5, minerFeeVouchers: 0, freeFlop: 0 },
    { address: DEV.charlie, agentVouchers: 5, minerFeeVouchers: 0, freeFlop: 0 },
  ];
  const snap = (addr, settled, vouchers) => ({ [addr]: { rank: 1, agentVouchers: vouchers, settledSessions: settled } });
  const current = { ...snap(DEV.alice, 2, 4), ...snap(DEV.bob, 2, 5), ...snap(DEV.charlie, 1, 5) };
  const rows = rankRows({
    accounts,
    prev: { baseline: { ...snap(DEV.alice, 2, 4), ...snap(DEV.bob, 2, 5), ...snap(DEV.charlie, 1, 5) }, current },
  });
  // alice: 5 vouchers, settled 3 (increased), delta +1
  // bob: 5 vouchers, settled 2, delta 0
  // charlie: 5 vouchers, settled 1, delta 0
  assert.deepEqual(rows.map((r) => r.address), [DEV.alice, DEV.bob, DEV.charlie]);
  assert.equal(rows[0].settledSessions, 3);
});

test("nextSnapshot keeps a baseline for 24h so movement is not just the last poll", () => {
  const rows = [{ address: DEV.alice, rank: 1, agentVouchers: 10, settledSessions: 1 }];
  const first = nextSnapshot(rows, { now: T0, prev: null });
  assert.equal(first.baselineAt, T0);
  assert.equal(first.baseline[DEV.alice].agentVouchers, 10);
  const later = nextSnapshot(
    [{ address: DEV.alice, rank: 1, agentVouchers: 20, settledSessions: 2 }],
    { now: T0 + 3600e3, prev: first },
  );
  assert.equal(later.baselineAt, T0);
  assert.equal(later.baseline[DEV.alice].agentVouchers, 10);
  assert.equal(later.current[DEV.alice].agentVouchers, 20);
  const rolled = nextSnapshot(
    [{ address: DEV.alice, rank: 1, agentVouchers: 20, settledSessions: 2 }],
    { now: T0 + 25 * 3600e3, prev: later },
  );
  assert.equal(rolled.baselineAt, T0 + 25 * 3600e3);
  assert.equal(rolled.baseline[DEV.alice].agentVouchers, 20);
});

test("retryAt and shouldRefresh back off on 429/503 and honour Retry-After", () => {
  const now = T0;
  assert.equal(retryAt(200, {}, now), null);
  assert.equal(retryAt(429, { get: () => "30" }, now), now + 30_000);
  assert.equal(retryAt(503, {}, now), now + 15_000);
  assert.equal(shouldRefresh({ lastAt: now, ttlMs: 60_000, now: now + 10_000 }), false);
  assert.equal(shouldRefresh({ lastAt: now, ttlMs: 60_000, now: now + 61_000 }), true);
  assert.equal(shouldRefresh({ lastAt: now, ttlMs: 0, retryAfterAt: now + 20_000, now: now + 5_000 }), false);
  assert.equal(shouldRefresh({ lastAt: 0, ttlMs: 60_000, now }), true);
});

test("DATA_LIMITS explain why this is not a complete holder list", () => {
  assert.ok(DATA_LIMITS.length >= 5);
  assert.ok(DATA_LIMITS.some((s) => s.includes("does not list holders")));
  assert.ok(DATA_LIMITS.some((s) => /opted in|opt-in/i.test(s)));
  assert.equal(VOUCHER_BATCH, 50);
});

test("rankRows carries a referralsSettled column and delta from the snapshot", () => {
  const stats = new Map([[DEV.alice, { sources: ["opt_in"], referralsSettled: 2 }]]);
  const first = rankRows({ accounts: [{ address: DEV.alice, agentVouchers: 38 }], stats, now: 1 });
  assert.equal(first[0].referralsSettled, 2);
  assert.equal(first[0].referralsSettledDelta, 0);
  const snap = nextSnapshot(first, { now: 1 });
  const later = rankRows({
    accounts: [{ address: DEV.alice, agentVouchers: 38 }],
    stats: new Map([[DEV.alice, { sources: ["opt_in"], referralsSettled: 3 }]]),
    prev: snap,
    now: 2,
  });
  assert.equal(later[0].referralsSettled, 3);
  assert.equal(later[0].referralsSettledDelta, 1);
});
