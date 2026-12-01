import { test } from "node:test";
import assert from "node:assert/strict";
import { DEV } from "../src/demo-fixtures.mjs";
import { isSs58 } from "../src/ss58.mjs";
import {
  REFERRAL_WINDOW_MS, MIN_TRANSFER_FLOP, CLAIM_SCHEMA, DEFAULT_ORIGIN,
  extractTransfers, extractSessions, sameFunderHeuristic,
  parseReferralClaim, parseReferralClaims, attributeReferral, attributeReferrals,
  referralCounts, buildReferralLink, firstSessionSteps, diffReferralEvents,
  DATA_LIMITS, CLAIM_SHAPE,
} from "../src/referrals.mjs";

const NOW = Date.parse("2026-11-30T22:00:00Z");
const H = 3600e3;
const EIGHT = "5CFEdGJJoSzzatSEsdvsQ1mgECHm3LAwxtuTfgXUXrJJZr1m";
const NINE = "5CGYyLcrWUfBDKExbvRjDQinEoCZWQmD6SjaXBLhny6A2wjE";
const TEN = "5CHsKQwQDWKMqk3gLCvb2oftFQ7MyVMUDzZhNg9w45t1WCTL";

const FAUCET = "5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw";

const tx = (section, method, sender, at, params = [], extra = {}) => ({
  hash: extra.hash ?? `0x${(at % 1e12).toString(16).padStart(64, "0")}`,
  section, method, sender, params, success: extra.success ?? true, timestamp: at,
});
const transfer = (from, to, at, flop = 3.5, extra = {}) =>
  tx("balances", "transferKeepAlive", from, at, [{ dest: { Id: to }, value: String(BigInt(Math.round(flop * 1e18))) }], extra);
const open = (who, at, extra = {}) => tx("computeChannel", "forceOpen", who, at, [], extra);
const timeout = (who, at) => tx("computeChannel", "timeout", who, at);
const grant = (to, at) => tx("utility", "batchAll", FAUCET, at, [[{ args: { dest: { Id: to }, value: "1000000000000000000" } }]]);

test("fixture addresses used as newcomers are valid SS58", () => {
  assert.equal(isSs58(EIGHT), true);
  assert.equal(isSs58(NINE), true);
  assert.equal(isSs58(TEN), true);
  assert.notEqual(EIGHT, DEV.alice);
});

test("extractTransfers: inbound and outbound, skips faucet grants and dust", () => {
  const txs = [
    transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5),
    transfer(DEV.alice, EIGHT, NOW - 3 * H, 0.1), // dust
    grant(EIGHT, NOW - 5 * H),
    transfer(EIGHT, DEV.bob, NOW - 1 * H, 1),
    tx("computeChannel", "forceOpen", EIGHT, NOW - 2 * H),
  ];
  const { inbound, outbound, dust } = extractTransfers(txs, { address: EIGHT, faucetSigner: FAUCET });
  assert.equal(inbound.length, 1);
  assert.equal(inbound[0].from, DEV.alice);
  assert.ok(Math.abs(inbound[0].amountFlop - 3.5) < 1e-6);
  assert.equal(outbound.length, 1);
  assert.equal(outbound[0].to, DEV.bob);
  assert.equal(dust.length, 1);
  assert.equal(dust[0].from, DEV.alice);
  assert.ok(dust[0].amountFlop < 0.5);
});

test("extractSessions: first open is the earliest, timeouts are listed", () => {
  const txs = [open(EIGHT, NOW - 2 * H), open(EIGHT, NOW - 8 * H), timeout(EIGHT, NOW - 1 * H)];
  const s = extractSessions(txs, { address: EIGHT });
  assert.equal(s.opens.length, 2);
  assert.equal(s.firstOpen.at, NOW - 8 * H);
  assert.equal(s.timeouts.length, 1);
});

test("buildReferralLink: emits ?ref= and first-session tab, rejects a bad address", () => {
  const ok = buildReferralLink({ origin: "https://tracker.example", sponsor: DEV.alice });
  assert.equal(ok.ok, true);
  assert.equal(ok.link, `https://tracker.example/?ref=${DEV.alice}&tab=first-session`);
  assert.equal(ok.readOnly, true);
  assert.equal(ok.steps.length, 4);
  assert.match(ok.steps[1].body, /3\.5 FLOP/);
  const bad = buildReferralLink({ sponsor: "bogus" });
  assert.equal(bad.ok, false);
  const missing = buildReferralLink({ origin: DEFAULT_ORIGIN });
  assert.equal(missing.ok, false);
});

test("firstSessionSteps are keyless and do not ask to sign or connect a wallet", () => {
  const steps = firstSessionSteps({ sponsor: DEV.alice });
  const text = steps.map((s) => `${s.title} ${s.body}`).join(" ");
  assert.match(text, /channel\.agent/);
  assert.match(text, /faucet/);
  assert.doesNotMatch(text, /wallet connect|connect your wallet|paste your seed|private key/i);
});

test("parseReferralClaim: required shape, optional fields kept, bad records rejected", () => {
  const p = parseReferralClaim({
    sponsor: DEV.alice, newcomer: EIGHT, channel_id: "ch-1", settle_tx: "0xabc",
    transfer_tx: "0xdef", schema: CLAIM_SCHEMA,
  });
  assert.equal(p.ok, true);
  assert.equal(p.claim.channel_id, "ch-1");
  assert.equal(p.claim.settle_tx, "0xabc");
  assert.equal(parseReferralClaim({ sponsor: DEV.alice, newcomer: EIGHT, channel_id: "ch-1" }).ok, false);
  assert.equal(parseReferralClaim({ sponsor: "nope", newcomer: EIGHT, channel_id: "c", settle_tx: "0x1" }).ok, false);
  const many = parseReferralClaims({ claims: [p.claim, { sponsor: DEV.alice }] });
  assert.equal(many.claims.length, 1);
  assert.equal(many.invalid.length, 1);
  assert.equal(CLAIM_SHAPE.sponsor, "<ss58>");
});

test("attributeReferral: settled after a transfer, first open, and vouchers", () => {
  const newcomerTxs = [
    open(EIGHT, NOW - 2 * H),
    transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5),
    grant(EIGHT, NOW - 5 * H),
  ];
  const r = attributeReferral({
    sponsor: DEV.alice, newcomer: EIGHT, newcomerTxs, sponsorTxs: [transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5)],
    agentVouchers: 3.5, faucetSigner: FAUCET, now: NOW,
  });
  assert.equal(r.state, "settled");
  assert.equal(r.reason, "vouchers");
  assert.equal(r.source, "observed");
  assert.equal(r.selfReferral, false);
  assert.equal(r.transfer.from, DEV.alice);
});

test("attributeReferral: pending when the session is open but not yet settled", () => {
  const r = attributeReferral({
    sponsor: DEV.alice, newcomer: EIGHT,
    newcomerTxs: [open(EIGHT, NOW - 1 * H), transfer(DEV.alice, EIGHT, NOW - 3 * H, 3.5)],
    agentVouchers: 0, faucetSigner: FAUCET, now: NOW,
  });
  assert.equal(r.state, "pending");
  assert.equal(r.reason, "awaiting_settlement");
});

test("attributeReferral: pending when a session timed out and minted no vouchers", () => {
  const r = attributeReferral({
    sponsor: DEV.alice, newcomer: EIGHT,
    newcomerTxs: [timeout(EIGHT, NOW - 1 * H), open(EIGHT, NOW - 2 * H), transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5)],
    agentVouchers: 0, faucetSigner: FAUCET, now: NOW,
  });
  assert.equal(r.state, "pending");
  assert.equal(r.reason, "session_refunded");
});

test("attributeReferral: pending when the transfer arrived but no session has opened", () => {
  const r = attributeReferral({
    sponsor: DEV.alice, newcomer: NINE,
    newcomerTxs: [transfer(DEV.alice, NINE, NOW - 2 * H, 3.5)],
    agentVouchers: 0, faucetSigner: FAUCET, now: NOW,
  });
  assert.equal(r.state, "pending");
  assert.equal(r.reason, "awaiting_first_session");
});

test("attributeReferral: rejects a prior session, even with a later transfer", () => {
  const r = attributeReferral({
    sponsor: DEV.alice, newcomer: EIGHT,
    newcomerTxs: [open(EIGHT, NOW - 2 * H), transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5), open(EIGHT, NOW - 10 * H)],
    agentVouchers: 9, faucetSigner: FAUCET, now: NOW,
  });
  assert.equal(r.state, "rejected");
  assert.equal(r.reason, "prior_session");
});

test("attributeReferral: rejects self-referral and mutual funding and a shared funder", () => {
  const self = attributeReferral({ sponsor: DEV.alice, newcomer: DEV.alice, newcomerTxs: [], now: NOW });
  assert.equal(self.state, "rejected");
  assert.equal(self.reason, "self");
  assert.equal(self.selfReferral, true);

  const mutual = sameFunderHeuristic({
    sponsor: DEV.alice, newcomer: EIGHT,
    sponsorTxs: [transfer(EIGHT, DEV.alice, NOW - 20 * H, 2)],
    newcomerTxs: [transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5), transfer(EIGHT, DEV.alice, NOW - 20 * H, 2)],
    faucetSigner: FAUCET,
  });
  assert.equal(mutual.blocked, true);
  assert.equal(mutual.reason, "mutual_funding");
  const mutAttr = attributeReferral({
    sponsor: DEV.alice, newcomer: EIGHT,
    sponsorTxs: [transfer(EIGHT, DEV.alice, NOW - 20 * H, 2), transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5)],
    newcomerTxs: [open(EIGHT, NOW - 2 * H), transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5), transfer(EIGHT, DEV.alice, NOW - 20 * H, 2)],
    agentVouchers: 3.5, faucetSigner: FAUCET, now: NOW,
  });
  assert.equal(mutAttr.state, "rejected");
  assert.equal(mutAttr.reason, "mutual_funding");

  const shared = sameFunderHeuristic({
    sponsor: DEV.alice, newcomer: EIGHT,
    sponsorTxs: [transfer(DEV.bob, DEV.alice, NOW - 30 * H, 10)],
    newcomerTxs: [transfer(DEV.bob, EIGHT, NOW - 25 * H, 10), transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5)],
    faucetSigner: FAUCET,
  });
  assert.equal(shared.blocked, true);
  assert.equal(shared.reason, "shared_funder");
  assert.equal(shared.funder, DEV.bob);
});

test("attributeReferral: transfer outside the window does not count", () => {
  const r = attributeReferral({
    sponsor: DEV.alice, newcomer: EIGHT,
    newcomerTxs: [open(EIGHT, NOW - 2 * H), transfer(DEV.alice, EIGHT, NOW - REFERRAL_WINDOW_MS - 5 * H, 3.5)],
    agentVouchers: 3.5, faucetSigner: FAUCET, now: NOW, windowMs: REFERRAL_WINDOW_MS,
  });
  assert.equal(r.state, "none");
  assert.equal(r.reason, "transfer_outside_window");
});

test("attributeReferral: a claim confirms settlement when the transfer and first open are public", () => {
  const claim = { sponsor: DEV.alice, newcomer: EIGHT, channel_id: "ch-8", settle_tx: "0xsettle" };
  const r = attributeReferral({
    sponsor: DEV.alice, newcomer: EIGHT,
    newcomerTxs: [open(EIGHT, NOW - 2 * H), transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5)],
    agentVouchers: 0, claim, faucetSigner: FAUCET, now: NOW,
  });
  assert.equal(r.state, "settled");
  assert.equal(r.reason, "claim_settle_tx");
  assert.equal(r.source, "observed+claimed");
  assert.equal(r.channel_id, "ch-8");
  assert.equal(r.settle_tx, "0xsettle");
});

test("attributeReferral: a claim cannot override a self-referral or a prior session", () => {
  const claim = { sponsor: DEV.alice, newcomer: DEV.alice, channel_id: "ch", settle_tx: "0x1" };
  const self = attributeReferral({ sponsor: DEV.alice, newcomer: DEV.alice, claim, now: NOW });
  assert.equal(self.state, "rejected");
  const prior = attributeReferral({
    sponsor: DEV.alice, newcomer: EIGHT,
    newcomerTxs: [open(EIGHT, NOW - 2 * H), transfer(DEV.alice, EIGHT, NOW - 4 * H, 3.5), open(EIGHT, NOW - 20 * H)],
    agentVouchers: 5,
    claim: { sponsor: DEV.alice, newcomer: EIGHT, channel_id: "ch", settle_tx: "0x1" },
    faucetSigner: FAUCET, now: NOW,
  });
  assert.equal(prior.state, "rejected");
  assert.equal(prior.reason, "prior_session");
});

test("attributeReferral: a claim without a public transfer stays unverified, not settled", () => {
  const r = attributeReferral({
    sponsor: DEV.alice, newcomer: EIGHT,
    newcomerTxs: [open(EIGHT, NOW - 2 * H)],
    agentVouchers: 3.5,
    claim: { sponsor: DEV.alice, newcomer: EIGHT, channel_id: "ch", settle_tx: "0x1" },
    faucetSigner: FAUCET, now: NOW,
  });
  assert.equal(r.state, "claimed_unverified");
  assert.equal(r.reason, "claim_without_public_transfer");
});

test("attributeReferrals: one newcomer credits only the latest qualifying sponsor", () => {
  const wallets = [
    {
      address: EIGHT, agentVouchers: 3.5, txs: [
        open(EIGHT, NOW - 2 * H),
        transfer(DEV.bob, EIGHT, NOW - 5 * H, 3.5),
        transfer(DEV.alice, EIGHT, NOW - 3 * H, 3.5),
      ],
    },
    { address: DEV.alice, agentVouchers: 38, txs: [transfer(DEV.alice, EIGHT, NOW - 3 * H, 3.5)] },
    { address: DEV.bob, agentVouchers: 0, txs: [transfer(DEV.bob, EIGHT, NOW - 5 * H, 3.5)] },
  ];
  const out = attributeReferrals({ wallets, faucetSigner: FAUCET, now: NOW });
  const settled = out.pairs.filter((p) => p.state === "settled");
  assert.equal(settled.length, 1);
  assert.equal(settled[0].sponsor, DEV.alice);
  const other = out.pairs.find((p) => p.sponsor === DEV.bob);
  assert.equal(other.state, "superseded");
  assert.equal(out.bySponsor[DEV.alice].referralsSettled, 1);
  assert.equal(out.bySponsor[DEV.bob]?.referralsSettled ?? 0, 0);
});

test("referralCounts only increments settled rows", () => {
  const c = referralCounts([
    { sponsor: DEV.alice, newcomer: EIGHT, state: "settled" },
    { sponsor: DEV.alice, newcomer: NINE, state: "pending" },
    { sponsor: DEV.alice, newcomer: TEN, state: "rejected" },
  ]);
  assert.equal(c[DEV.alice].referralsSettled, 1);
  assert.equal(c[DEV.alice].pending, 1);
  assert.equal(c[DEV.alice].rejected, 1);
});

test("diffReferralEvents: fires once when a pair becomes settled, not again", () => {
  const settled = { sponsor: DEV.alice, newcomer: EIGHT, state: "settled", source: "observed" };
  const first = diffReferralEvents([], [settled], { now: NOW });
  assert.equal(first.length, 1);
  assert.equal(first[0].type, "referral_settled");
  assert.equal(first[0].address, DEV.alice);
  assert.equal(first[0].newcomer, EIGHT);
  const again = diffReferralEvents([settled], [settled], { now: NOW + H });
  assert.equal(again.length, 0);
  const fromPending = diffReferralEvents(
    [{ sponsor: DEV.alice, newcomer: EIGHT, state: "pending" }],
    [settled],
    { now: NOW + H },
  );
  assert.equal(fromPending.length, 1);
});

test("DATA_LIMITS name the gaming rules and the claim shape", () => {
  const text = DATA_LIMITS.join(" ");
  assert.match(text, /self-referral/i);
  assert.match(text, /0\.5 FLOP/);
  assert.match(text, /channel_id/);
  assert.match(text, /not a lifetime total/);
  assert.ok(MIN_TRANSFER_FLOP === 0.5);
});
