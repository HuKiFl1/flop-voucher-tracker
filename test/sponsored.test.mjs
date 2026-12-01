import { test } from "node:test";
import assert from "node:assert/strict";
import {
  REFERRAL_SETTLED_V, parseReferralSettledEvent, parseReferralSettledEvents,
  sponsoredSessionsForWallet, extractEventList,
} from "../src/sponsored.mjs";
import { nextStep, presentCheckWallet } from "../src/check-wallet.mjs";
import { DEV, DEMO_ALICE_ID32, DEMO_EIGHT_ID32, demoReferralSettledEvents } from "../src/demo-fixtures.mjs";
import { ss58ToAccountId32 } from "../src/ss58.mjs";

const NOW = Date.parse("2026-11-30T22:00:00Z");
const channel = "0x" + "ab".repeat(32);
const settleTx = "0x" + "cd".repeat(32);

function validEvent(extra = {}) {
  return {
    v: REFERRAL_SETTLED_V,
    sponsor: DEMO_ALICE_ID32,
    newcomer: DEMO_EIGHT_ID32,
    channel,
    settleTx,
    net: "flop-testnet",
    ask: "demo-ask-alice-eight",
    final_at: NOW,
    referral_settled: true,
    ...extra,
  };
}

test("parseReferralSettledEvent: AccountId32 and SS58 both canonicalize, extras kept", () => {
  const a = parseReferralSettledEvent(validEvent());
  assert.equal(a.ok, true);
  assert.equal(a.event.sponsor, DEV.alice);
  assert.equal(a.event.newcomer, DEV.eight);
  assert.equal(a.event.sponsorAccountId32, DEMO_ALICE_ID32);
  assert.equal(a.event.newcomerAccountId32, DEMO_EIGHT_ID32);
  assert.equal(a.event.channel, channel);
  assert.equal(a.event.settleTx, settleTx);
  assert.equal(a.event.referral_settled, true);
  assert.equal(a.event.final_at, NOW);

  const b = parseReferralSettledEvent(validEvent({ sponsor: DEV.alice, newcomer: DEV.eight, settle_tx: settleTx, settleTx: undefined, channel_id: channel, channel: undefined }));
  assert.equal(b.ok, true);
  assert.equal(b.event.sponsor, DEV.alice);
  assert.equal(b.event.channel, channel);
  assert.equal(b.event.settleTx, settleTx);
});

test("parseReferralSettledEvent: fail closed on bad version, missing fields, false flags, wrong net, self-referral", () => {
  assert.equal(parseReferralSettledEvent("not-json").ok, false);
  assert.equal(parseReferralSettledEvent(null).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ v: "agentwork.referral-settled/0" })).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ referral_settled: false })).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ referral_settled: "true" })).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ counted: false })).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ net: "flop-mainnet" })).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ sponsor: "bogus" })).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ newcomer: DEV.alice })).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ channel: "" })).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ settleTx: "  " })).ok, false);
  const noSettle = validEvent();
  delete noSettle.settleTx;
  assert.equal(parseReferralSettledEvent(noSettle).ok, false);
  assert.equal(parseReferralSettledEvent(validEvent({ final_at: "not-a-time" })).ok, false);
});

test("parseReferralSettledEvents: accepts referral_events wrapper, skips invalid, dedupes", () => {
  const log = {
    referral_events: [
      validEvent(),
      validEvent(), // dup
      validEvent({ referral_settled: false }),
      validEvent({ newcomer: ss58ToAccountId32(DEV.nine).accountId32, channel: "0x" + "11".repeat(32), settleTx: "0x" + "22".repeat(32) }),
    ],
  };
  const parsed = parseReferralSettledEvents(log);
  assert.equal(parsed.events.length, 2);
  assert.equal(parsed.events[0].newcomer, DEV.eight);
  assert.equal(parsed.events[1].newcomer, DEV.nine);
  assert.ok(parsed.invalid.length >= 1);

  const fromArray = parseReferralSettledEvents(demoReferralSettledEvents(NOW));
  assert.equal(fromArray.events.length, 1);
  assert.equal(fromArray.events[0].sponsor, DEV.alice);

  const empty = parseReferralSettledEvents({ not_events: [] });
  assert.equal(empty.events.length, 0);
  assert.match(empty.invalid[0].error, /no referral_events/);
  assert.equal(extractEventList("nope").ok, false);
});

test("sponsoredSessionsForWallet: matches by SS58 or AccountId32, empty when no hit", () => {
  const { events } = parseReferralSettledEvents([validEvent()]);
  const alice = sponsoredSessionsForWallet(events, DEV.alice);
  assert.equal(alice.ok, true);
  assert.equal(alice.asSponsorCount, 1);
  assert.equal(alice.asNewcomerCount, 0);
  assert.equal(alice.asSponsor[0].newcomer, DEV.eight);

  const eight = sponsoredSessionsForWallet(events, DEMO_EIGHT_ID32);
  assert.equal(eight.asNewcomerCount, 1);
  assert.equal(eight.asSponsorCount, 0);
  assert.equal(eight.address, DEV.eight);

  const bob = sponsoredSessionsForWallet(events, DEV.bob);
  assert.equal(bob.asSponsorCount, 0);
  assert.equal(bob.asNewcomerCount, 0);
  assert.equal(sponsoredSessionsForWallet(events, "bogus").ok, false);
});

test("nextStep: maps refill state and nudge to one action, never offers to claim or spend itself", () => {
  const faucet = { agent: { firstGrantFlop: 1, refillFlop: 10 } };
  const claim = nextStep({ refill: { state: "open" }, faucet });
  assert.equal(claim.action, "claim_refill");
  assert.match(claim.message, /will not claim/);

  const first = nextStep({ refill: { state: "no_grant" }, faucet });
  assert.equal(first.action, "claim_first");
  assert.match(first.message, /will not claim/);

  const wait = nextStep({ refill: { state: "awaiting_settlement", label: "session pending" } });
  assert.equal(wait.action, "wait_settlement");

  const spend = nextStep({
    refill: { state: "needs_spend" },
    nudge: { kind: "starter", message: "Use a starter slot.", miner: { name: "example-miner" }, maxFlop: 0.9 },
  });
  assert.equal(spend.action, "starter");
  assert.equal(spend.maxFlop, 0.9);

  const cool = nextStep({
    refill: { state: "cooldown", label: "Opens later", opensAt: NOW + 3600e3, cooldownLeftMs: 3600e3 },
    nudge: { kind: "spend", message: "Spend on an independent miner.", maxFlop: 9.5 },
  });
  assert.equal(cool.action, "spend");
  assert.equal(cool.opensAt, NOW + 3600e3);
  assert.match(cool.message, /cooldown/);
});

test("presentCheckWallet: assembles vouchers, refill, next step and fail-closed sponsored", () => {
  const overview = {
    generatedAt: "2026-11-30T22:00:00.000Z",
    faucet: { state: "open", reasons: [], agent: { firstGrantFlop: 1, refillFlop: 10 } },
    vouchers: {
      ok: true,
      accounts: [{
        address: DEV.alice, freeFlop: 9.81, agentVouchers: 38, minerFeeVouchers: 0, minerBlockVouchers: 0, agentSharePct: 0.05,
        nudge: { kind: "spend", message: "Spend on an independent miner.", maxFlop: 9.5, miner: { name: "example-miner" } },
      }],
    },
  };
  const missing = presentCheckWallet({
    address: DEV.alice,
    overview,
    refill: { refill: { state: "cooldown", opensAt: NOW + 1000, cooldownLeftMs: 1000 } },
    sponsored: { available: false, reason: "no event log", asSponsor: [], asNewcomer: [], events: [] },
  });
  assert.equal(missing.readOnly, true);
  assert.equal(missing.account.agentVouchers, 38);
  assert.equal(missing.account.freeFlop, 9.81);
  assert.equal(missing.refill.state, "cooldown");
  assert.equal(missing.nextStep.action, "spend");
  assert.equal(missing.sponsored.available, false);
  assert.equal(missing.sponsored.reason, "no event log");
  assert.deepEqual(missing.sponsored.events, []);
});
