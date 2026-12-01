// Pure logic for referral links and attribution. No network, no clock:
// callers pass data and `now`. Everything here is unit tested in test/referrals.test.mjs.
//
// Two separate things:
//  - A referral *link* (`?ref=<sponsor>`) is an onboarding page: claim the faucet,
//    pick a 3.5 FLOP miner or an open starter slot, open the session as the
//    newcomer's own wallet, settle, earn the first Agent voucher. Keyless.
//  - A referral is *settled* only from public chain data (and optional claim
//    records): a FLOP transfer from the sponsor, then the newcomer's first
//    session settles inside a window, with no prior sessions and no self-referral.
//
// Data limits, by design:
//  - The Testnet explorer has no referral index. Attribution uses the same
//    per-account transaction window as wallet alerts, plus optional claim files.
//  - computeChannel.settle is sent by the miner and often does not name the
//    paying agent, so settlement is inferred from Agent vouchers (and from a
//    claim's settle_tx when one is present and not contradicted).
//  - Counts are events this tracker has observed, not a complete lifetime total.

import { isSs58, parseAddressList } from "./ss58.mjs";
import { planckToFlop } from "./leaderboard.mjs";

export const REFERRAL_WINDOW_MS = 7 * 24 * 3600e3;
export const MIN_TRANSFER_FLOP = 0.5;
export const FIRST_SESSION_MIN_ESCROW_FLOP = 3.5;
export const CLAIM_SCHEMA = "flop-referral-claim/v1";
export const DEFAULT_ORIGIN = "http://127.0.0.1:8787";
export const MAX_NEWCOMERS = 50;

const EPS = 1e-6;
const TRANSFER_METHOD = /transfer/i;
const OPEN_METHOD = /open/i;
const TIMEOUT_METHOD = /timeout/i;

const num = (v, d = 0) => {
  const n = typeof v === "string" ? Number(String(v).replace(/,/g, "")) : v;
  return Number.isFinite(n) ? n : d;
};

const tsMs = (t) => {
  const n = num(t, NaN);
  return Number.isFinite(n) ? (n > 1e11 ? n : n * 1000) : Date.parse(t);
};

const txList = (txs) => (Array.isArray(txs) ? txs : txs?.transactions ?? txs?.items ?? txs?.data ?? []).filter((t) => t && t.success !== false);

function walk(value, visit) {
  visit(value);
  if (Array.isArray(value)) value.forEach((v) => walk(v, visit));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => walk(v, visit));
}

function findSs58Values(value, out = []) {
  walk(value, (v) => {
    if (typeof v === "string" && isSs58(v) && !out.includes(v)) out.push(v);
  });
  return out;
}

function findAmount(value) {
  let found = null;
  walk(value, (v) => {
    if (found !== null) return;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const key of ["value", "amount", "amt", "balance"]) {
        if (v[key] !== undefined && v[key] !== null && typeof v[key] !== "object") {
          const n = planckToFlop(v[key]);
          if (Number.isFinite(n) && n > 0) { found = n; return; }
        }
      }
    }
  });
  return found;
}

function isBalancesTransfer(t) {
  if (!t) return false;
  if ((t.section === "balances" || t.pallet === "balances") && TRANSFER_METHOD.test(t.method ?? t.call ?? "")) return true;
  // A utility batch that contains a balances transfer (same shape as a faucet grant).
  if (t.section === "utility" && /batch/i.test(t.method ?? "")) {
    const blob = JSON.stringify(t.params ?? t.args ?? t.events ?? "");
    return /balances/i.test(blob) && TRANSFER_METHOD.test(blob);
  }
  return false;
}

/**
 * Reads explorer transactions into inbound/outbound FLOP transfers.
 * Destination and amount are taken from params, args or events when present.
 */
export function extractTransfers(txs, { address, faucetSigner = null } = {}) {
  const inbound = [];
  const outbound = [];
  const dust = [];
  for (const t of txList(txs)) {
    if (!isBalancesTransfer(t)) continue;
    const at = tsMs(t.timestamp ?? t.at);
    if (!Number.isFinite(at)) continue;
    const from = t.sender ?? t.from ?? null;
    if (!from || !isSs58(from)) continue;
    if (faucetSigner && from === faucetSigner) continue;
    const payload = t.params ?? t.args ?? t.events ?? t;
    const mentioned = findSs58Values(payload).filter((a) => a !== from);
    const to = mentioned[0] ?? (address && address !== from ? address : null);
    if (!to || !isSs58(to)) continue;
    const amountFlop = findAmount(payload);
    const row = { at, hash: t.hash ?? t.txHash ?? null, from, to, amountFlop };
    const side = address
      ? (to === address && from !== address ? "in" : (from === address && to !== address ? "out" : null))
      : "out";
    if (!side) continue;
    if (amountFlop !== null && amountFlop < MIN_TRANSFER_FLOP - EPS) {
      dust.push(row);
      continue;
    }
    if (side === "in") inbound.push(row);
    else outbound.push(row);
  }
  const byTime = (a, b) => b.at - a.at;
  inbound.sort(byTime);
  outbound.sort(byTime);
  dust.sort(byTime);
  return { inbound, outbound, dust };
}

/** computeChannel opens and timeouts sent by this wallet, newest first. */
export function extractSessions(txs, { address } = {}) {
  const opens = [];
  const timeouts = [];
  for (const t of txList(txs)) {
    const at = tsMs(t.timestamp ?? t.at);
    if (!Number.isFinite(at)) continue;
    const sender = t.sender ?? t.from;
    if (address && sender !== address) continue;
    if (t.section !== "computeChannel") continue;
    const row = { at, hash: t.hash ?? t.txHash ?? null, method: `${t.section}.${t.method}` };
    if (OPEN_METHOD.test(t.method ?? "")) opens.push(row);
    else if (TIMEOUT_METHOD.test(t.method ?? "")) timeouts.push(row);
  }
  const byTime = (a, b) => b.at - a.at;
  opens.sort(byTime);
  timeouts.sort(byTime);
  // Oldest first is handy for "first session".
  const firstOpen = opens.length ? opens[opens.length - 1] : null;
  return { opens, timeouts, firstOpen };
}

/**
 * Same-person / same-funder checks. A referral from a wallet to itself, a
 * mutual-funding pair, or two wallets whose first non-faucet inbound transfer
 * came from the same third party, counts for nothing.
 */
export function sameFunderHeuristic({ sponsor, newcomer, sponsorTxs = [], newcomerTxs = [], faucetSigner = null } = {}) {
  if (!sponsor || !newcomer) return { blocked: false, reason: null };
  if (sponsor === newcomer) return { blocked: true, reason: "self" };
  const s = extractTransfers(sponsorTxs, { address: sponsor, faucetSigner });
  const n = extractTransfers(newcomerTxs, { address: newcomer, faucetSigner });
  const newcomerFundedSponsor = s.inbound.some((t) => t.from === newcomer) || n.outbound.some((t) => t.to === sponsor);
  if (newcomerFundedSponsor) return { blocked: true, reason: "mutual_funding" };
  const firstOtherIn = (inbound, self, other) => inbound.filter((t) => t.from !== self && t.from !== other).sort((a, b) => a.at - b.at)[0] ?? null;
  const sponsorFirst = firstOtherIn(s.inbound, sponsor, newcomer);
  const newcomerFirst = firstOtherIn(n.inbound, newcomer, sponsor);
  if (sponsorFirst && newcomerFirst && sponsorFirst.from === newcomerFirst.from) {
    return { blocked: true, reason: "shared_funder", funder: sponsorFirst.from };
  }
  return { blocked: false, reason: null };
}

/**
 * Validates the documented claim record. Required fields: sponsor, newcomer,
 * channel_id, settle_tx. Signature verification is reserved for a later
 * agentwork sponsored-sessions profile; a signature, if present, is kept
 * but not checked in this release.
 */
export function parseReferralClaim(input) {
  const raw = typeof input === "string" ? safeJson(input) : input;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "claim must be a JSON object" };
  const sponsor = String(raw.sponsor ?? "").trim();
  const newcomer = String(raw.newcomer ?? "").trim();
  const channelId = raw.channel_id ?? raw.channelId ?? null;
  const settleTx = raw.settle_tx ?? raw.settleTx ?? null;
  if (!isSs58(sponsor)) return { ok: false, error: "sponsor is not a valid SS58 address" };
  if (!isSs58(newcomer)) return { ok: false, error: "newcomer is not a valid SS58 address" };
  if (channelId === null || channelId === undefined || String(channelId).trim() === "") {
    return { ok: false, error: "channel_id is required" };
  }
  if (settleTx === null || settleTx === undefined || String(settleTx).trim() === "") {
    return { ok: false, error: "settle_tx is required" };
  }
  const schema = raw.schema ?? CLAIM_SCHEMA;
  return {
    ok: true,
    claim: {
      schema,
      sponsor,
      newcomer,
      channel_id: String(channelId).trim(),
      settle_tx: String(settleTx).trim(),
      transfer_tx: raw.transfer_tx ?? raw.transferTx ?? null,
      issued_at: raw.issued_at ?? raw.issuedAt ?? null,
      signature: raw.signature ?? null,
      signed_by: raw.signed_by ?? raw.signedBy ?? null,
    },
  };
}

export function parseReferralClaims(input) {
  const raw = typeof input === "string" ? safeJson(input) : input;
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.claims) ? raw.claims : raw ? [raw] : [];
  const claims = [];
  const invalid = [];
  for (const item of list) {
    const p = parseReferralClaim(item);
    if (p.ok) claims.push(p.claim);
    else invalid.push({ error: p.error, raw: item });
  }
  return { claims, invalid };
}

function safeJson(s) {
  try { return JSON.parse(s); } catch { return null; }
}

function settlementState({ opens, timeouts, agentVouchers = 0, claim = null }) {
  if (num(agentVouchers) > EPS) return "settled";
  if (claim?.settle_tx) return "claimed_settle";
  const lastOpen = opens[0] ?? null;
  if (!lastOpen) return "none";
  const timedOut = timeouts.some((t) => t.at > lastOpen.at);
  if (timedOut) return "refunded";
  return "pending";
}

/**
 * Attributes one sponsor → newcomer pair from public txs (and an optional claim).
 *
 * Settled when all of these hold:
 *  - a FLOP transfer (>= MIN_TRANSFER_FLOP) from the sponsor to the newcomer
 *  - the newcomer's first computeChannel open comes after that transfer, within windowMs
 *  - the newcomer had no opens before the transfer
 *  - the first session settled (Agent vouchers > 0, or a claim names a settle_tx
 *    and public data does not contradict it)
 *  - not a self-referral (same address or the same-funder heuristic)
 *
 * A claim cannot override a public-data rejection. One newcomer credits at most
 * one sponsor: the most recent qualifying transfer before the first open.
 */
export function attributeReferral({
  sponsor,
  newcomer,
  newcomerTxs = [],
  sponsorTxs = [],
  agentVouchers = 0,
  claim = null,
  faucetSigner = null,
  windowMs = REFERRAL_WINDOW_MS,
  now = 0,
} = {}) {
  const base = { sponsor, newcomer, windowMs, at: now };
  if (!isSs58(sponsor ?? "") || !isSs58(newcomer ?? "")) {
    return { ...base, state: "rejected", reason: "invalid_address", source: null, selfReferral: false };
  }
  const heuristic = sameFunderHeuristic({ sponsor, newcomer, sponsorTxs, newcomerTxs, faucetSigner });
  if (heuristic.blocked) {
    return {
      ...base, state: "rejected", reason: heuristic.reason, source: null,
      selfReferral: heuristic.reason === "self", funder: heuristic.funder ?? null,
    };
  }

  const transfers = extractTransfers(newcomerTxs, { address: newcomer, faucetSigner });
  // If the newcomer's feed missed the inbound, fall back to the sponsor's outbound.
  const fromSponsorOut = extractTransfers(sponsorTxs, { address: sponsor, faucetSigner }).outbound.filter((t) => t.to === newcomer);
  const fromSponsor = [
    ...transfers.inbound.filter((t) => t.from === sponsor),
    ...fromSponsorOut.filter((t) => !transfers.inbound.some((i) => i.hash && i.hash === t.hash && i.at === t.at)),
  ].sort((a, b) => b.at - a.at);

  const sessions = extractSessions(newcomerTxs, { address: newcomer });
  const parsedClaim = claim && !claim.channel_id ? parseReferralClaim(claim) : { ok: !!claim, claim };
  const usableClaim = parsedClaim.ok && parsedClaim.claim
    && parsedClaim.claim.sponsor === sponsor && parsedClaim.claim.newcomer === newcomer
    ? parsedClaim.claim
    : null;

  const noOpenBefore = (t) => !sessions.opens.some((o) => o.at < t.at);
  const firstOpenAfter = (t) => sessions.opens.filter((o) => o.at >= t.at).sort((a, b) => a.at - b.at)[0] ?? null;
  const candidates = fromSponsor.filter(noOpenBefore);
  const qualifying = candidates
    .map((t) => ({ t, open: firstOpenAfter(t) }))
    .filter((x) => x.open && x.open.at - x.t.at <= windowMs)
    .sort((a, b) => b.t.at - a.t.at);

  const finish = (state, reason, source, extra = {}) => ({
    ...base, state, reason, source, selfReferral: false, claim: usableClaim, ...extra,
  });

  if (qualifying.length) {
    const transfer = qualifying[0].t;
    const firstOpen = qualifying[0].open;
    const settle = settlementState({
      opens: sessions.opens.filter((o) => o.at >= transfer.at),
      timeouts: sessions.timeouts,
      agentVouchers,
      claim: usableClaim,
    });
    const source = usableClaim ? "observed+claimed" : "observed";
    if (settle === "settled" || (settle === "claimed_settle" && usableClaim)) {
      return finish("settled", settle === "claimed_settle" ? "claim_settle_tx" : "vouchers", source, {
        transfer, firstOpen, channel_id: usableClaim?.channel_id ?? null, settle_tx: usableClaim?.settle_tx ?? null,
      });
    }
    if (settle === "refunded") return finish("pending", "session_refunded", "observed", { transfer, firstOpen });
    return finish("pending", "awaiting_settlement", "observed", { transfer, firstOpen });
  }

  // Transfers from this sponsor exist, but every one landed after a session had already opened.
  if (fromSponsor.length && candidates.length === 0) {
    return finish("rejected", "prior_session", "observed", {
      transfer: fromSponsor[0], firstOpen: sessions.firstOpen,
    });
  }

  const fresh = candidates.find((t) => now - t.at <= windowMs) ?? null;
  if (fresh && !firstOpenAfter(fresh)) {
    return finish("pending", "awaiting_first_session", "observed", { transfer: fresh, firstOpen: null });
  }
  if (candidates.length) {
    return finish("none", "transfer_outside_window", "observed", {
      transfer: candidates[0], firstOpen: firstOpenAfter(candidates[0]) ?? sessions.firstOpen,
    });
  }
  if (usableClaim) {
    return finish("claimed_unverified", "claim_without_public_transfer", "claimed", {
      transfer: fromSponsor[0] ?? null, firstOpen: sessions.firstOpen,
    });
  }
  return finish("none", "no_transfer", null, { transfer: null, firstOpen: sessions.firstOpen });
}

/**
 * Attributes every (sponsor, newcomer) pair implied by transfers and claims.
 * Each newcomer credits at most one sponsor (latest qualifying transfer before
 * the first open). Returns the pair rows plus per-sponsor counts.
 */
export function attributeReferrals({
  wallets = [],
  claims = [],
  faucetSigner = null,
  windowMs = REFERRAL_WINDOW_MS,
  now = 0,
  focusSponsor = null,
} = {}) {
  const byAddr = new Map();
  for (const w of wallets) {
    if (!w?.address || !isSs58(w.address)) continue;
    const prev = byAddr.get(w.address) ?? { address: w.address, txs: [], agentVouchers: 0 };
    prev.txs = w.txs ?? prev.txs;
    prev.agentVouchers = num(w.agentVouchers, prev.agentVouchers);
    byAddr.set(w.address, prev);
  }

  const parsed = parseReferralClaims(claims);
  const pairs = new Map(); // `${sponsor}|${newcomer}`
  const addPair = (sponsor, newcomer) => {
    if (!isSs58(sponsor) || !isSs58(newcomer)) return;
    if (focusSponsor && sponsor !== focusSponsor) return;
    pairs.set(`${sponsor}|${newcomer}`, { sponsor, newcomer });
  };

  for (const w of byAddr.values()) {
    const { outbound, inbound } = extractTransfers(w.txs, { address: w.address, faucetSigner });
    for (const t of outbound) addPair(w.address, t.to);
    for (const t of inbound) addPair(t.from, w.address);
  }
  for (const c of parsed.claims) addPair(c.sponsor, c.newcomer);

  const rows = [];
  for (const { sponsor, newcomer } of pairs.values()) {
    const s = byAddr.get(sponsor);
    const n = byAddr.get(newcomer);
    const claim = parsed.claims.find((c) => c.sponsor === sponsor && c.newcomer === newcomer) ?? null;
    rows.push(attributeReferral({
      sponsor,
      newcomer,
      sponsorTxs: s?.txs ?? [],
      newcomerTxs: n?.txs ?? [],
      agentVouchers: n?.agentVouchers ?? 0,
      claim,
      faucetSigner,
      windowMs,
      now,
    }));
  }

  // One credit per newcomer: if several sponsors qualify, keep the settled (or
  // otherwise best) row whose transfer is closest before the first open.
  const byNewcomer = new Map();
  const rank = (r) => (r.state === "settled" ? 3 : r.state === "pending" ? 2 : r.state === "claimed_unverified" ? 1 : 0);
  for (const r of rows) {
    const cur = byNewcomer.get(r.newcomer);
    if (!cur) { byNewcomer.set(r.newcomer, r); continue; }
    const rd = rank(r) - rank(cur);
    if (rd > 0) byNewcomer.set(r.newcomer, r);
    else if (rd === 0) {
      const at = r.transfer?.at ?? 0;
      const bt = cur.transfer?.at ?? 0;
      if (at > bt) byNewcomer.set(r.newcomer, r);
    }
  }
  const credited = [...byNewcomer.values()];
  const superseded = rows.filter((r) => byNewcomer.get(r.newcomer) !== r).map((r) => ({
    ...r, state: r.state === "rejected" ? r.state : "superseded",
    reason: r.state === "rejected" ? r.reason : "other_sponsor_credited",
  }));
  const finalRows = [...credited, ...superseded].sort((a, b) => String(a.sponsor).localeCompare(String(b.sponsor)) || String(a.newcomer).localeCompare(String(b.newcomer)));

  return {
    generatedAt: now,
    windowMs,
    minTransferFlop: MIN_TRANSFER_FLOP,
    claims: { loaded: parsed.claims.length, invalid: parsed.invalid.length },
    pairs: finalRows,
    bySponsor: referralCounts(finalRows),
  };
}

/** Per-sponsor tallies from attributed pairs. Only `settled` rows increment referralsSettled. */
export function referralCounts(pairs = []) {
  const map = new Map();
  for (const r of pairs) {
    if (!r?.sponsor) continue;
    const row = map.get(r.sponsor) ?? { address: r.sponsor, referralsSettled: 0, pending: 0, rejected: 0, claimedUnverified: 0, newcomers: [] };
    if (r.state === "settled") {
      row.referralsSettled += 1;
      row.newcomers.push(r.newcomer);
    } else if (r.state === "pending") row.pending += 1;
    else if (r.state === "claimed_unverified") row.claimedUnverified += 1;
    else if (r.state === "rejected") row.rejected += 1;
    map.set(r.sponsor, row);
  }
  return Object.fromEntries(map);
}

/** Builds a shareable `?ref=<sponsor>` URL and the newcomer first-session steps. */
export function buildReferralLink({ origin = DEFAULT_ORIGIN, sponsor, path = "/" } = {}) {
  const { valid, invalid } = parseAddressList(sponsor ?? "", { max: 1 });
  if (valid.length !== 1) {
    return { ok: false, error: invalid[0] ? `not a valid SS58 address (${invalid[0].reason})` : "sponsor is required (one SS58 wallet)", sponsor: invalid[0]?.address ?? sponsor ?? null };
  }
  let base;
  try { base = new URL(path || "/", origin); }
  catch { return { ok: false, error: "origin is not a valid URL", sponsor: valid[0] }; }
  base.searchParams.set("ref", valid[0]);
  base.searchParams.set("tab", "first-session");
  return {
    ok: true,
    sponsor: valid[0],
    link: base.toString(),
    origin: base.origin,
    steps: firstSessionSteps({ sponsor: valid[0] }),
    readOnly: true,
  };
}

export function firstSessionSteps({ sponsor = null } = {}) {
  const who = sponsor && isSs58(sponsor) ? `${sponsor.slice(0, 6)}…${sponsor.slice(-6)}` : "a sponsor";
  return [
    {
      n: 1,
      title: "Claim the Testnet faucet grant",
      body: "Use the public agent faucet as your own wallet. The first grant is 1 FLOP. This tracker never claims for you and never asks for a key.",
    },
    {
      n: 2,
      title: "Pick a 3.5 FLOP miner, or an open starter slot",
      body: `Most independent miners ask for a 3.5 FLOP minimum (some ask more). If you hold less than that, look for an operator that still has a starter session open (a smaller one-off escrow for a new wallet). The Starter slots view on this tracker lists them live. A link from ${who} does not move any FLOP by itself.`,
    },
    {
      n: 3,
      title: "Open the session as your own wallet",
      body: "You must be channel.agent: the wallet that signs the open is the one that earns the Agent voucher. Do not hand the key to someone else, and do not open on a miner you control.",
    },
    {
      n: 4,
      title: "Settle and earn the first voucher",
      body: "Agent vouchers mint 1:1 per FLOP paid once the session settles. A settled spend also unlocks the faucet refill (10 FLOP per 24h after the cooldown). Holding idle FLOP earns nothing.",
    },
  ];
}

/**
 * New alert events when a referred first session settles (emitted for the sponsor).
 * Previous pair states are keyed by `sponsor|newcomer`.
 */
export function diffReferralEvents(prevPairs, curPairs, { now } = {}) {
  const prev = new Map((prevPairs ?? []).map((r) => [`${r.sponsor}|${r.newcomer}`, r]));
  const out = [];
  for (const r of curPairs ?? []) {
    if (r.state !== "settled") continue;
    const before = prev.get(`${r.sponsor}|${r.newcomer}`);
    if (before?.state === "settled") continue;
    const shortN = `${r.newcomer.slice(0, 6)}…${r.newcomer.slice(-6)}`;
    out.push({
      id: `${r.sponsor}:referral_settled:${r.newcomer}`,
      at: now,
      address: r.sponsor,
      type: "referral_settled",
      severity: "success",
      title: "Referral settled",
      message: `A referred wallet (${shortN}) settled its first session after a FLOP transfer from this sponsor. This counts as one referrals-settled credit.`,
      newcomer: r.newcomer,
      key: `ref${r.newcomer}`,
      source: r.source,
    });
  }
  return out;
}

export const DATA_LIMITS = [
  "A referral link (`?ref=<sponsor>`) is only an onboarding page. It does not move FLOP or prove attribution.",
  "A referral is settled only when public data shows a FLOP transfer from the sponsor, then the newcomer's first session settles inside the window, with no prior sessions and no self-referral.",
  "Self-referrals (same address), mutual funding, and a shared first non-faucet funder are rejected.",
  "Transfers below 0.5 FLOP are ignored so dust cannot mint a credit.",
  "One newcomer credits at most one sponsor (the most recent qualifying transfer before the first open).",
  "The Testnet explorer has no referral index and computeChannel.settle often does not name the paying agent, so counts are what this tracker has observed, not a lifetime total.",
  "Optional claim records ({sponsor, newcomer, channel_id, settle_tx}) can confirm a settle_tx when public data already shows the transfer and first open. They cannot override a public-data rejection. Signatures are accepted as fields but not verified in this release.",
];

export const CLAIM_SHAPE = {
  schema: CLAIM_SCHEMA,
  sponsor: "<ss58>",
  newcomer: "<ss58>",
  channel_id: "<compute channel id>",
  settle_tx: "<extrinsic hash of the settlement>",
  transfer_tx: "<optional hash of the sponsor-to-newcomer transfer>",
  issued_at: "<optional ISO time or unix ms>",
  signature: "<optional; reserved for the sponsored-sessions profile>",
};
