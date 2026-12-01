// Read-only parser for agentwork.referral-settled/1 events (sponsored sessions).
// Fail closed: a counted sponsorship is shown only when a well-formed event is
// present. Missing logs, broken JSON, the wrong version, or referral_settled
// other than true produce no sessions. This module never signs, claims or spends.
import { parseAccount } from "./ss58.mjs";

export const REFERRAL_SETTLED_V = "agentwork.referral-settled/1";
export const SPONSORED_NET = "flop-testnet";

function asObject(input) {
  if (typeof input === "string") {
    try { return JSON.parse(input); } catch { return null; }
  }
  return input;
}

function requiredText(value, name) {
  if (value === undefined || value === null) return { ok: false, error: `${name} is required` };
  const s = String(value).trim();
  if (!s) return { ok: false, error: `${name} is required` };
  return { ok: true, value: s };
}

/**
 * Parses one agentwork.referral-settled/1 event. Sponsor and newcomer may be
 * SS58 or AccountId32 (0x + 64 hex). Returns { ok, event } or { ok: false, error }.
 */
export function parseReferralSettledEvent(input) {
  const raw = asObject(input);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "event must be a JSON object" };
  }
  const version = raw.v ?? raw.version ?? raw.schema;
  if (version !== REFERRAL_SETTLED_V) {
    return { ok: false, error: `v must be ${REFERRAL_SETTLED_V}` };
  }
  if (raw.referral_settled !== true) {
    return { ok: false, error: "referral_settled must be true" };
  }
  if ("counted" in raw && raw.counted !== true) {
    return { ok: false, error: "counted is false; event is not a credited referral" };
  }
  const net = raw.net == null || raw.net === "" ? SPONSORED_NET : String(raw.net).trim();
  if (net !== SPONSORED_NET) {
    return { ok: false, error: `net must be ${SPONSORED_NET}` };
  }
  const sponsorAcc = parseAccount(raw.sponsor);
  if (!sponsorAcc.ok) return { ok: false, error: `sponsor is not a valid SS58 address or AccountId32` };
  const newcomerAcc = parseAccount(raw.newcomer);
  if (!newcomerAcc.ok) return { ok: false, error: `newcomer is not a valid SS58 address or AccountId32` };
  if (sponsorAcc.publicKey === newcomerAcc.publicKey) {
    return { ok: false, error: "self-referral: sponsor and newcomer are the same account" };
  }
  const channel = requiredText(raw.channel ?? raw.channel_id ?? raw.channelId, "channel");
  if (!channel.ok) return channel;
  const settleTx = requiredText(raw.settleTx ?? raw.settle_tx ?? raw.settle_tx_hash, "settleTx");
  if (!settleTx.ok) return settleTx;

  let finalAt = raw.final_at ?? raw.finalAt ?? null;
  if (finalAt !== null && finalAt !== undefined && finalAt !== "") {
    if (typeof finalAt === "string" && /^\d+$/.test(finalAt.trim())) finalAt = Number(finalAt.trim());
    else if (typeof finalAt === "string") {
      const t = Date.parse(finalAt);
      finalAt = Number.isFinite(t) ? t : NaN;
    }
    if (typeof finalAt !== "number" || !Number.isFinite(finalAt)) {
      return { ok: false, error: "final_at must be unix milliseconds or an ISO-8601 time" };
    }
  } else {
    finalAt = null;
  }

  return {
    ok: true,
    event: {
      v: REFERRAL_SETTLED_V,
      sponsor: sponsorAcc.ss58,
      newcomer: newcomerAcc.ss58,
      sponsorAccountId32: sponsorAcc.accountId32,
      newcomerAccountId32: newcomerAcc.accountId32,
      sponsor_did: raw.sponsor_did ?? raw.sponsorDid ?? null,
      newcomer_did: raw.newcomer_did ?? raw.newcomerDid ?? null,
      channel: channel.value,
      settleTx: settleTx.value,
      net,
      ask: raw.ask == null || raw.ask === "" ? null : String(raw.ask),
      final_at: finalAt,
      referral_settled: true,
    },
  };
}

/** Pulls a candidate list out of an array, a {referral_events|events|records} wrapper, or a single event. */
export function extractEventList(input) {
  const raw = asObject(input);
  if (raw == null) return { ok: false, error: "event log must be JSON", items: [] };
  if (Array.isArray(raw)) return { ok: true, items: raw };
  if (typeof raw !== "object") return { ok: false, error: "event log must be a JSON array or object", items: [] };
  if (Array.isArray(raw.referral_events)) return { ok: true, items: raw.referral_events };
  if (Array.isArray(raw.events)) return { ok: true, items: raw.events };
  if (Array.isArray(raw.records)) return { ok: true, items: raw.records };
  if (raw.v === REFERRAL_SETTLED_V || raw.referral_settled === true) return { ok: true, items: [raw] };
  return { ok: false, error: "event log has no referral_events or events array", items: [] };
}

export function parseReferralSettledEvents(input) {
  const extracted = extractEventList(input);
  if (!extracted.ok) return { events: [], invalid: [{ error: extracted.error }] };
  const events = [];
  const invalid = [];
  const seen = new Set();
  for (const item of extracted.items) {
    const p = parseReferralSettledEvent(item);
    if (!p.ok) { invalid.push({ error: p.error, raw: item }); continue; }
    const k = `${p.event.sponsorAccountId32}|${p.event.newcomerAccountId32}|${p.event.channel}|${p.event.settleTx}`;
    if (seen.has(k)) continue;
    seen.add(k);
    events.push(p.event);
  }
  return { events, invalid };
}

/**
 * Filters parsed events for one wallet (SS58 or AccountId32).
 * matching is by public key, so prefix-42 SS58 and AccountId32 are equivalent.
 */
export function sponsoredSessionsForWallet(events = [], address) {
  const acc = parseAccount(address);
  if (!acc.ok) return { ok: false, error: acc.error, asSponsor: [], asNewcomer: [], events: [] };
  const asSponsor = [];
  const asNewcomer = [];
  for (const ev of events) {
    if (ev.sponsorAccountId32 === acc.accountId32) asSponsor.push(ev);
    if (ev.newcomerAccountId32 === acc.accountId32) asNewcomer.push(ev);
  }
  return {
    ok: true,
    address: acc.ss58,
    accountId32: acc.accountId32,
    asSponsor,
    asNewcomer,
    events: [...asSponsor, ...asNewcomer.filter((e) => e.sponsorAccountId32 !== acc.accountId32)],
    asSponsorCount: asSponsor.length,
    asNewcomerCount: asNewcomer.length,
  };
}

export const SPONSORED_LIMITS = [
  "A counted sponsored session is shown only from a well-formed agentwork.referral-settled/1 event with referral_settled: true.",
  "Missing logs, unreadable files, the wrong event version, or referral_settled other than true fail closed: no sessions are invented from transfers or claims.",
  "sponsor and newcomer may be SS58 or AccountId32 (0x + 64 hex). This tracker never signs, posts, or moves funds.",
];
