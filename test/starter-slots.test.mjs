import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseMinerSource, derivePickUrl, extractStarterPolicy, toFlop,
  isExhaustedMessage, parseRemainingCapacity, normalizePick,
  slotFromMiner, buildStarterSlots, summarizeSlots,
  starterEligibility, chooseStarterMiner, offerMinByMiner, presentSlots,
} from "../src/starter-slots.mjs";
import { normalizeMiners, mergeMiners, nudge, faucetStatus } from "../src/core.mjs";
import { DEV, demoMiners, demoMiners2, demoLimits, demoHealth, demoTerms, demoPick } from "../src/demo-fixtures.mjs";

const mesh = normalizeMiners(demoMiners, { source: "https://mesh.example/api/miners" });
const other = normalizeMiners(demoMiners2, { source: "https://live.10-0-0-9.sslip.io/api/miners", starterMaxFlop: 0.9 });
const policy = extractStarterPolicy(demoTerms, { source: other[0].source, starterMaxFlop: 0.9 });

test("parseMinerSource: starter size, terms and pick from the fragment", () => {
  const s = parseMinerSource("https://live.example/api/miners#starter=0.9&terms=https://example.test/miners.json&pick=https://live.example/pick");
  assert.equal(s.url, "https://live.example/api/miners");
  assert.equal(s.starterMaxFlop, 0.9);
  assert.equal(s.termsUrl, "https://example.test/miners.json");
  assert.equal(s.pickUrl, "https://live.example/pick");
  assert.equal(parseMinerSource("https://mesh.example/api/miners").starterMaxFlop, null);
  assert.equal(parseMinerSource("  "), null);
});

test("derivePickUrl: /api/miners has a companion /pick", () => {
  assert.equal(derivePickUrl("https://live.example/api/miners"), "https://live.example/pick");
  assert.equal(derivePickUrl("https://live.example/api/miners", "https://live.example/custom"), "https://live.example/custom");
  assert.equal(derivePickUrl("https://mesh.example/v1/directory"), null);
});

test("toFlop: decimal and 1e18 raw units", () => {
  assert.equal(toFlop("0.9"), 0.9);
  assert.equal(toFlop("3500000000000000000"), 3.5);
  assert.equal(toFlop("8500000000000000000"), 8.5);
  assert.equal(toFlop(null), null);
});

test("extractStarterPolicy: miners.json terms.starter", () => {
  assert.equal(policy.starterMaxFlop, 0.9);
  assert.equal(policy.walletMaxFlop, 3.5);
  assert.equal(policy.minEscrowFlop, 3.5);
  assert.equal(policy.recommendedEscrowFlop, 9.9);
  assert.match(policy.who, /less than 3\.5/);
  assert.match(policy.availability, /limited number per day/);
  assert.ok(policy.pickUrl.endsWith("/pick"));
  assert.equal(extractStarterPolicy({ data: [] }), null);
});

test("isExhaustedMessage: 402 used-up copy, not a generic 200 note", () => {
  const used = "today's starter sessions (0.9 FLOP, one per new wallet under 3.5) are used up. Full refund at expiry.";
  assert.equal(isExhaustedMessage(used, 402), true);
  assert.equal(isExhaustedMessage(used, 200), true);
  assert.equal(isExhaustedMessage("", 402), true);
  assert.equal(isExhaustedMessage("below the normal minimum of 3.5 FLOP: served once per new wallet", 200), false);
  assert.equal(isExhaustedMessage("HTTP 503 not now", 503), false);
});

test("parseRemainingCapacity: several published field names, else null", () => {
  assert.equal(parseRemainingCapacity({ remaining: 2 }), 2);
  assert.equal(parseRemainingCapacity({ starterSlotsRemaining: "1" }), 1);
  assert.equal(parseRemainingCapacity({ quota: { remaining: 4 } }), 4);
  assert.equal(parseRemainingCapacity({ usedToday: 3, dailyLimit: 5 }), 2);
  assert.equal(parseRemainingCapacity(demoPick()), null);
  assert.equal(parseRemainingCapacity(null), null);
});

test("normalizePick: advertised, exhausted, busy, remaining published", () => {
  const advertised = normalizePick(demoPick(), { status: 200, policy });
  assert.equal(advertised.status, "advertised");
  assert.equal(advertised.ok, true);
  assert.equal(advertised.miner, DEV.seven);
  assert.equal(advertised.starterMaxFlop, 0.9);
  assert.equal(advertised.capacityPublished, false);

  const counted = normalizePick(demoPick({ remaining: 3 }), { status: 200, policy });
  assert.equal(counted.remainingCapacity, 3);
  assert.equal(counted.capacityPublished, true);

  const none = normalizePick({ error: "min_escrow", message: "today's starter sessions (0.9 FLOP, one per new wallet under 3.5) are used up." }, { status: 402, policy });
  assert.equal(none.status, "exhausted");
  assert.equal(none.ok, false);

  const zero = normalizePick(demoPick({ remaining: 0 }), { status: 200, policy });
  assert.equal(zero.status, "exhausted");

  assert.equal(normalizePick({ message: "not now" }, { status: 503 }).status, "busy");
  assert.equal(normalizePick(null, { status: 0 }).status, "unreachable");
  assert.equal(normalizePick({ error: "not_found" }, { status: 404 }).status, "unsupported");
});

test("buildStarterSlots: only starter sources, pick marks the recommended miner, offers add signed min escrow", () => {
  const advertised = normalizePick(demoPick(), { status: 200, policy });
  const slots = buildStarterSlots({
    miners: mergeMiners([mesh, other]),
    policies: [{ source: other[0].source, policy }],
    picks: [{ source: other[0].source, model: "qwen/qwen3-1.7b", probe: advertised }],
    offers: { data: [{ offer: { miner: DEV.seven, minEscrow: "3500000000000000000" } }] },
  });
  assert.equal(slots.length, 1);
  assert.equal(slots[0].miner, DEV.seven);
  assert.equal(slots[0].starterMaxFlop, 0.9);
  assert.equal(slots[0].minEscrowFlop, 3.5);
  assert.equal(slots[0].offerMinEscrowFlop, 3.5);
  assert.equal(slots[0].status, "advertised");
  assert.equal(slots[0].recommended, true);
  assert.equal(slots[0].capacityPublished, false);
  const summary = summarizeSlots(slots);
  assert.equal(summary.advertised, 1);
  assert.equal(summary.capacityPublished, false);
});

test("buildStarterSlots: a source-level 402 marks every miner on that source exhausted", () => {
  const probe = normalizePick({ message: "today's starter sessions are used up" }, { status: 402, policy });
  const slots = buildStarterSlots({
    miners: other,
    policies: [{ source: other[0].source, policy }],
    picks: [{ source: other[0].source, model: "qwen/qwen3-1.7b", probe }],
  });
  assert.equal(slots[0].status, "exhausted");
});

test("offerMinByMiner reads raw minEscrow", () => {
  const map = offerMinByMiner({ data: [{ offer: { miner: DEV.eve, minEscrow: "8500000000000000000" } }] });
  assert.equal(map.get(DEV.eve), 8.5);
});

test("starterEligibility: new wallet under the cap, with enough for the starter size", () => {
  assert.equal(starterEligibility({ freeFlop: 1, agentVouchers: 0 }, policy).ok, true);
  assert.equal(starterEligibility({ freeFlop: 1, agentVouchers: 3 }, policy).reason, "already_earned");
  assert.equal(starterEligibility({ freeFlop: 3.5, agentVouchers: 0 }, policy).reason, "above_wallet_cap");
  assert.equal(starterEligibility({ freeFlop: 0.5, agentVouchers: 0 }, policy).reason, "too_little");
  assert.equal(starterEligibility({ freeFlop: 1, agentVouchers: 0, priorSession: true }, policy).reason, "prior_session");
});

test("chooseStarterMiner: least-loaded advertised miner, skips exhausted and own wallets", () => {
  const advertised = normalizePick(demoPick(), { status: 200, policy });
  const slots = buildStarterSlots({
    miners: other,
    policies: [{ source: other[0].source, policy }],
    picks: [{ source: other[0].source, probe: advertised }],
  });
  const ok = chooseStarterMiner(slots, { payer: DEV.bob, freeFlop: 1, agentVouchers: 0 });
  assert.equal(ok.reason, "ok");
  assert.equal(ok.miner.miner, DEV.seven);
  assert.equal(ok.maxFlop, 0.9);
  assert.match(ok.command, /--via force --max-flop 0\.9/);
  assert.match(ok.warning, /not published/);

  const counted = slots.map((s) => ({ ...s, remainingCapacity: 2, capacityPublished: true }));
  const c2 = chooseStarterMiner(counted, { payer: DEV.bob, freeFlop: 1, agentVouchers: 0 });
  assert.equal(c2.warning, null);

  const none = chooseStarterMiner(slots, { payer: DEV.bob, freeFlop: 1, agentVouchers: 0, ownWallets: [DEV.seven] });
  assert.equal(none.reason, "no_miner");

  const dead = slots.map((s) => ({ ...s, status: "exhausted", remainingCapacity: 0 }));
  assert.equal(chooseStarterMiner(dead, { payer: DEV.bob, freeFlop: 1, agentVouchers: 0 }).reason, "exhausted");

  assert.equal(chooseStarterMiner(slots, { payer: DEV.bob, freeFlop: 1, agentVouchers: 3 }).reason, "already_earned");
  assert.equal(chooseStarterMiner([], { payer: DEV.bob, freeFlop: 1 }).reason, "no_slots");
});

test("nudge: live exhausted slots turn a starter suggestion into below_min", () => {
  const all = mergeMiners([mesh, other]);
  const open = faucetStatus(demoLimits(), demoHealth());
  const slots = [{ miner: DEV.seven, status: "exhausted", remainingCapacity: 0, starterMaxFlop: 0.9 }];
  const n = nudge({ address: DEV.bob, freeFlop: 1, agentVouchers: 0 }, all, { faucet: open, starterSlots: slots });
  assert.equal(n.kind, "below_min");
  assert.match(n.message, /today's places are taken/);

  const openSlots = [{ miner: DEV.seven, status: "advertised", remainingCapacity: null, starterMaxFlop: 0.9 }];
  const s = nudge({ address: DEV.bob, freeFlop: 1, agentVouchers: 0 }, all, { faucet: open, starterSlots: openSlots });
  assert.equal(s.kind, "starter");
});

test("presentSlots is read-only and states when capacity is unpublished", () => {
  const slots = buildStarterSlots({
    miners: other,
    policies: [{ source: other[0].source, policy }],
    picks: [{ source: other[0].source, probe: normalizePick(demoPick(), { status: 200, policy }) }],
  });
  const body = presentSlots(slots, { generatedAt: "2026-11-30T23:00:00Z" });
  assert.equal(body.readOnly, true);
  assert.ok(body.notes.some((n) => /never opens a session/.test(n)));
  assert.ok(body.notes.some((n) => /not published/.test(n) || /402/.test(n)));
});

test("slotFromMiner: no starter size means no slot", () => {
  assert.equal(slotFromMiner(mesh[0], { policy: null, pick: null }), null);
});
