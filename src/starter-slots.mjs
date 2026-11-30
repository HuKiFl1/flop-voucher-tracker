// Pure, keyless logic for discovering starter sessions on FLOP Testnet.
// A starter session is an operator policy (not a chain or SDK primitive): a
// smaller-than-usual escrow for a new wallet, typically limited per day.
// Callers pass already-fetched JSON; this module never talks to the network
// and never opens a session or spends FLOP.
//
// Intended caller for the flop-voucher-earner routine: chooseStarterMiner().

import { checkSpend, FEE_BUFFER_FLOP, spendCommand, fmt } from "./core.mjs";

const num = (v, d = null) => {
  if (v === null || v === undefined || v === "") return d;
  const n = typeof v === "string" ? Number(v) : v;
  return Number.isFinite(n) ? n : d;
};

/** 1 FLOP in chain base units. */
export const FLOP_BASE = 1e18;

/** Convert a listed or raw (1e18) amount to decimal FLOP. */
export function toFlop(v, d = null) {
  if (v === null || v === undefined || v === "") return d;
  if (typeof v === "bigint") return Number(v) / FLOP_BASE;
  if (typeof v === "string" && /^\d+$/.test(v) && v.length >= 16) return Number(v) / FLOP_BASE;
  if (typeof v === "number" && Number.isFinite(v) && v >= 1e15) return v / FLOP_BASE;
  return num(v, d);
}

/**
 * Parse one FLOP_MINER_SOURCES entry.
 * `https://host/api/miners#starter=0.9&terms=https://...&pick=https://.../pick`
 * marks a source that advertises starter sessions at that size.
 */
export function parseMinerSource(entry) {
  const raw = String(entry ?? "").trim();
  if (!raw) return null;
  const hash = raw.indexOf("#");
  const url = (hash === -1 ? raw : raw.slice(0, hash)).replace(/\/$/, "");
  const frag = hash === -1 ? "" : raw.slice(hash + 1);
  const q = new URLSearchParams(frag);
  const starter = Number(q.get("starter"));
  const terms = q.get("terms");
  const pick = q.get("pick");
  return {
    url,
    starterMaxFlop: Number.isFinite(starter) && starter > 0 ? starter : null,
    termsUrl: terms || null,
    pickUrl: pick || null,
  };
}

/** If the miner list is `/api/miners`, the usual companion pick endpoint is `/pick`. */
export function derivePickUrl(listUrl, explicit = null) {
  if (explicit) return String(explicit).replace(/\/$/, "");
  try {
    const u = new URL(listUrl);
    if (u.pathname.replace(/\/$/, "") === "/api/miners") return `${u.origin}/pick`;
  } catch { /* ignore */ }
  return null;
}

/** Pull a starter policy out of a miners.json / terms document or a miner-list envelope. */
export function extractStarterPolicy(json, { source = null, starterMaxFlop = null } = {}) {
  const terms = json?.terms && typeof json.terms === "object" ? json.terms : json;
  const starter = terms?.starter && typeof terms.starter === "object" ? terms.starter : null;
  const size = toFlop(starter?.min_escrow_flop ?? starter?.minEscrowFlop ?? starterMaxFlop, null);
  const walletMax = toFlop(starter?.wallet_max_flop ?? starter?.walletMaxFlop ?? terms?.min_escrow_flop ?? terms?.minEscrowFlop, 3.5);
  if (!size && !starter && !starterMaxFlop) {
    return null;
  }
  const pick = json?.pick;
  const pickUrl = typeof pick === "string" ? pick
    : (typeof pick?.url === "string" ? pick.url : null);
  return {
    source,
    operator: typeof json?.operator === "string" ? json.operator : (typeof terms?.operator === "string" ? terms.operator : null),
    starterMaxFlop: size ?? starterMaxFlop,
    walletMaxFlop: walletMax,
    recommendedEscrowFlop: toFlop(terms?.recommended_escrow_flop ?? terms?.recommendedEscrowFlop, null),
    minEscrowFlop: toFlop(terms?.min_escrow_flop ?? terms?.minEscrowFlop, null),
    who: starter?.who ?? null,
    availability: starter?.availability ?? null,
    recommended: starter?.recommended ?? null,
    belowMinimum: terms?.below_minimum ?? terms?.belowMinimum ?? null,
    termsUrl: typeof json?.terms === "string" ? json.terms : null,
    pickUrl: pickUrl ? String(pickUrl).split("?")[0].replace(/[<>]/g, "") : null,
    pickTemplate: typeof pick?.url === "string" ? pick.url : (typeof pick === "string" ? pick : null),
  };
}

/** True when a status or message says the day's starter places are taken. */
export function isExhaustedMessage(text, status = 200) {
  if (status === 402) {
    const s = String(text ?? "");
    if (!s) return true;
    return /starter|used up|places are taken|quota|no more|sold out|min_escrow/i.test(s);
  }
  return /today'?s starter|starter sessions? .*(used up|are taken|exhausted)|places are taken|quota (is )?used up|sold out/i.test(String(text ?? ""));
}

/** Read a remaining-capacity figure if the operator published one. */
export function parseRemainingCapacity(obj) {
  if (!obj || typeof obj !== "object") return null;
  const keys = [
    "remainingCapacity", "remaining", "remainingToday", "remainingSlots",
    "slotsLeft", "slotsRemaining", "starterRemaining", "starterSlotsRemaining",
    "starter_slots_remaining", "quotaRemaining",
  ];
  for (const k of keys) {
    if (obj[k] !== undefined) {
      const n = num(obj[k], null);
      if (n !== null) return n;
    }
  }
  for (const nest of ["availability", "quota", "capacity", "starter", "terms"]) {
    if (obj[nest] && typeof obj[nest] === "object") {
      const inner = parseRemainingCapacity(obj[nest]);
      if (inner !== null) return inner;
    }
  }
  const used = num(obj.usedToday ?? obj.used ?? obj.starterUsed, null);
  const limit = num(obj.dailyLimit ?? obj.limit ?? obj.starterLimit ?? obj.dailyCap, null);
  if (used !== null && limit !== null) return Math.max(0, limit - used);
  return null;
}

function blob(json) {
  if (!json) return "";
  return [
    json.note, json.message, json.error, json.reason, json.detail,
    json.availability, json.how, typeof json.error === "object" ? JSON.stringify(json.error) : "",
  ].filter(Boolean).join(" ");
}

/**
 * Normalize a GET /pick (or similar) reply into a probe result.
 * HTTP 402 with a starter/used-up message means the day's places are taken.
 * A 200 that still names a miner does not prove a slot remains: most operators
 * only refuse at session open.
 */
export function normalizePick(json, { status = 200, policy = null, source = null } = {}) {
  const text = blob(json);
  const remaining = parseRemainingCapacity(json);
  const exhausted = remaining === 0 || isExhaustedMessage(text, status);
  const miner = json?.miner ?? null;
  const endpoint = json?.endpoint ?? null;
  const model = json?.model ?? json?.model_slug ?? null;
  const starterMax = toFlop(json?.max_flop ?? json?.maxFlop ?? json?.starterMaxFlop, policy?.starterMaxFlop ?? null);
  const listedMin = toFlop(json?.min_escrow_flop ?? json?.minEscrowFlop, policy?.minEscrowFlop ?? null);
  let statusName = "advertised";
  if (status === 0 || status >= 500 && status !== 503) statusName = "unreachable";
  else if (status === 503) statusName = "busy";
  else if (exhausted) statusName = "exhausted";
  else if (status === 404 || status === 405) statusName = "unsupported";
  else if (!(miner && endpoint) && status !== 200) statusName = "unreachable";
  else if (!(miner && endpoint)) statusName = "advertised";
  return {
    ok: Boolean(miner && endpoint) && !exhausted,
    status: statusName,
    httpStatus: status,
    miner,
    endpoint,
    model,
    starterMaxFlop: starterMax,
    minEscrowFlop: listedMin,
    waiting: num(json?.waiting, null),
    inProgress: num(json?.in_progress ?? json?.inProgress, null),
    remainingCapacity: remaining,
    note: json?.note ?? json?.message ?? (exhausted ? text : null),
    termsUrl: json?.terms ?? policy?.termsUrl ?? null,
    source,
    capacityPublished: remaining !== null,
  };
}

function hostLabel(u) {
  try { return new URL(u).hostname.split(".")[0]; } catch { return null; }
}

/**
 * Build one starter-slot row from a listed miner plus optional pick probe and policy.
 * `remainingCapacity` is null when the operator does not publish a count.
 */
export function slotFromMiner(miner, { policy = null, pick = null, offerMinEscrowFlop = null } = {}) {
  const starterMaxFlop = pick?.starterMaxFlop ?? miner.starterMaxFlop ?? policy?.starterMaxFlop ?? null;
  if (!starterMaxFlop) return null;
  const remaining = pick?.remainingCapacity ?? null;
  let status = "advertised";
  if (pick) status = pick.status;
  else if (!miner.ready || miner.gasPaused) status = "busy";
  if (remaining === 0) status = "exhausted";
  return {
    name: miner.name ?? hostLabel(miner.endpoint) ?? (miner.miner ? miner.miner.slice(0, 8) : "miner"),
    miner: miner.miner,
    endpoint: miner.endpoint,
    model: miner.model ?? pick?.model ?? null,
    operator: miner.operator ?? policy?.operator ?? null,
    source: miner.source ?? policy?.source ?? pick?.source ?? null,
    ready: miner.ready === true && miner.gasPaused !== true,
    waiting: pick?.waiting ?? miner.waiting ?? 0,
    inProgress: pick?.inProgress ?? miner.inProgress ?? 0,
    latencyMs: miner.latencyMs ?? null,
    minEscrowFlop: miner.minEscrowFlop ?? pick?.minEscrowFlop ?? policy?.minEscrowFlop ?? null,
    offerMinEscrowFlop: offerMinEscrowFlop ?? null,
    recommendedEscrowFlop: miner.recommendedEscrowFlop ?? policy?.recommendedEscrowFlop ?? null,
    starterMaxFlop,
    walletMaxFlop: policy?.walletMaxFlop ?? 3.5,
    status,
    remainingCapacity: remaining,
    capacityPublished: remaining !== null,
    recommended: pick?.miner === miner.miner,
    note: pick?.note ?? policy?.availability ?? policy?.who ?? null,
    who: policy?.who ?? null,
    availability: policy?.availability ?? null,
    termsUrl: pick?.termsUrl ?? policy?.termsUrl ?? null,
    httpStatus: pick?.httpStatus ?? null,
  };
}

/** Raw offer minEscrow (1e18 units or decimal) keyed by miner SS58. */
export function offerMinByMiner(offersJson) {
  const list = Array.isArray(offersJson?.data) ? offersJson.data
    : Array.isArray(offersJson) ? offersJson : [];
  const map = new Map();
  for (const row of list) {
    const offer = row?.offer ?? row;
    const miner = offer?.miner ?? row?.miner;
    const min = toFlop(offer?.minEscrow ?? offer?.min_escrow ?? offer?.minEscrowFlop, null);
    if (miner && min !== null && !map.has(miner)) map.set(miner, min);
  }
  return map;
}

/**
 * Assemble the starter-slot list from already-fetched miner lists, policies and pick probes.
 * `picks` is [{ source, model, probe }] where probe is normalizePick(...) output.
 * `policies` is [{ source, policy }].
 */
export function buildStarterSlots({ miners = [], policies = [], picks = [], offers = null } = {}) {
  const policyBySource = new Map(policies.filter((p) => p?.source).map((p) => [p.source, p.policy]));
  const offerMin = offers ? offerMinByMiner(offers) : new Map();
  const pickByMiner = new Map();
  for (const p of picks) {
    if (p?.probe?.miner) pickByMiner.set(p.probe.miner, p.probe);
  }

  const slots = [];
  for (const m of miners) {
    const policy = policyBySource.get(m.source) ?? null;
    if (!(m.starterMaxFlop || policy?.starterMaxFlop)) continue;
    const minerPick = pickByMiner.get(m.miner) ?? null;
    const sourceExhausted = picks.find((p) => p.source === m.source && p.probe?.status === "exhausted" && !p.probe?.miner);
    const pick = minerPick ?? sourceExhausted?.probe ?? null;
    const slot = slotFromMiner(m, {
      policy: policy ?? { starterMaxFlop: m.starterMaxFlop },
      pick,
      offerMinEscrowFlop: offerMin.get(m.miner) ?? null,
    });
    if (slot) {
      slot.recommended = Boolean(minerPick);
      slots.push(slot);
    }
  }

  // A pick may name a miner that is not in the current list; still surface it.
  for (const p of picks) {
    const probe = p.probe;
    if (!probe?.miner || !probe?.endpoint) continue;
    if (slots.some((s) => s.miner === probe.miner)) continue;
    const policy = policyBySource.get(p.source) ?? null;
    if (!probe.starterMaxFlop && !policy?.starterMaxFlop) continue;
    const slot = slotFromMiner({
      name: hostLabel(probe.endpoint),
      miner: probe.miner,
      endpoint: probe.endpoint,
      model: probe.model,
      operator: policy?.operator ?? null,
      source: p.source,
      ready: probe.status === "advertised" || probe.status === "open",
      gasPaused: false,
      waiting: probe.waiting ?? 0,
      inProgress: probe.inProgress ?? 0,
      minEscrowFlop: probe.minEscrowFlop,
      starterMaxFlop: probe.starterMaxFlop ?? policy?.starterMaxFlop,
    }, { policy, pick: probe, offerMinEscrowFlop: offerMin.get(probe.miner) ?? null });
    if (slot) {
      slot.recommended = true;
      slots.push(slot);
    }
  }

  return slots;
}

export function summarizeSlots(slots) {
  const advertised = slots.filter((s) => s.status === "advertised" || s.status === "open");
  const exhausted = slots.filter((s) => s.status === "exhausted");
  const ready = advertised.filter((s) => s.ready);
  const operators = [...new Set(slots.map((s) => s.operator).filter(Boolean))];
  const models = [...new Set(slots.map((s) => s.model).filter(Boolean))];
  const remainingKnown = slots.filter((s) => s.capacityPublished);
  const remaining = remainingKnown.length
    ? remainingKnown.reduce((n, s) => n + (s.remainingCapacity ?? 0), 0)
    : null;
  return {
    sources: operators.length,
    operators,
    models,
    listed: slots.length,
    advertised: advertised.length,
    ready: ready.length,
    exhausted: exhausted.length,
    remainingCapacity: remaining,
    capacityPublished: remainingKnown.length > 0,
  };
}

/**
 * Can this wallet use a starter session under the operator's published rules?
 * Conservative defaults match the documented first-grant path: a wallet that
 * still has no Agent vouchers, holds less than the normal min escrow, and can
 * cover the starter size plus a small fee buffer.
 */
export function starterEligibility(account, policy = {}, { feeBufferFlop = FEE_BUFFER_FLOP } = {}) {
  const starterMaxFlop = policy.starterMaxFlop ?? 0.9;
  const walletMaxFlop = policy.walletMaxFlop ?? 3.5;
  const free = num(account?.freeFlop, 0);
  const vouchers = num(account?.agentVouchers, 0);
  if (vouchers > 0) return { ok: false, reason: "already_earned", message: "Starter sessions are for new wallets; this one already has Agent vouchers." };
  if (account?.priorSession === true) return { ok: false, reason: "prior_session", message: "This wallet has already had a session on these miners." };
  if (free >= walletMaxFlop) return { ok: false, reason: "above_wallet_cap", message: `This wallet holds ${fmt(free)} FLOP, at or above the ${fmt(walletMaxFlop)} FLOP cap for a starter session.` };
  if (free < starterMaxFlop + feeBufferFlop / 2) {
    return { ok: false, reason: "too_little", message: `${fmt(free)} FLOP is below the starter size of ${fmt(starterMaxFlop)} FLOP plus fees.` };
  }
  return { ok: true, reason: "eligible", starterMaxFlop, walletMaxFlop, freeFlop: free };
}

const USABLE = new Set(["advertised", "open"]);

/**
 * Pick a starter miner for a wallet, or null.
 *
 * This is the function the flop-voucher-earner routine should call after it
 * has a fresh starter-slots snapshot (from GET /api/starter-slots or from
 * buildStarterSlots). It is read-only: it never opens a session or spends.
 *
 * Returns `{ miner, slot, maxFlop, command, warning }` or `{ miner: null, reason, message }`.
 * `warning` is set when remaining daily capacity was not published, because
 * most operators only refuse with HTTP 402 at session open.
 */
export function chooseStarterMiner(slots, {
  payer, freeFlop, agentVouchers = 0, priorSession = false,
  ownWallets = [], ownOperators = [], history = [],
  model, now = Date.now(), feeBufferFlop = FEE_BUFFER_FLOP,
} = {}) {
  const account = { address: payer, freeFlop, agentVouchers, priorSession };
  if (!Array.isArray(slots) || slots.length === 0) {
    return { miner: null, slot: null, reason: "no_slots", message: "No starter-session sources are listed right now." };
  }
  const policy = {
    starterMaxFlop: Math.min(...slots.map((s) => s.starterMaxFlop).filter((n) => n > 0)) || 0.9,
    walletMaxFlop: slots[0]?.walletMaxFlop ?? 3.5,
  };
  const elig = starterEligibility(account, policy, { feeBufferFlop });
  if (!elig.ok) return { miner: null, slot: null, reason: elig.reason, message: elig.message };

  const candidates = slots
    .filter((s) => USABLE.has(s.status))
    .filter((s) => s.ready !== false)
    .filter((s) => s.remainingCapacity === null || s.remainingCapacity > 0)
    .filter((s) => !model || s.model === model)
    .filter((s) => (s.starterMaxFlop ?? 0) + feeBufferFlop / 2 <= freeFlop)
    .filter((s) => checkSpend({ payer, miner: s, ownWallets, ownOperators, history, now }).ok)
    .sort((a, b) =>
      (Number(b.recommended) - Number(a.recommended))
      || ((a.waiting ?? 0) - (b.waiting ?? 0))
      || ((a.inProgress ?? 0) - (b.inProgress ?? 0))
      || ((a.latencyMs ?? 1e9) - (b.latencyMs ?? 1e9)));

  const slot = candidates[0];
  if (!slot) {
    const exhausted = slots.some((s) => s.status === "exhausted" || s.remainingCapacity === 0);
    return {
      miner: null,
      slot: null,
      reason: exhausted ? "exhausted" : "no_miner",
      message: exhausted
        ? "Listed starter sources report that today's places are taken. Retry after the next UTC day, or wait for a larger grant."
        : "No ready starter miner passes the independence check right now.",
    };
  }
  const maxFlop = slot.starterMaxFlop;
  const warning = slot.capacityPublished
    ? null
    : "Remaining daily starter capacity is not published; operators usually confirm it only at session open (HTTP 402 and a full refund if the day's places are taken). Ask /pick again immediately before opening.";
  return {
    miner: slot,
    slot,
    maxFlop,
    estimatedVouchers: maxFlop,
    command: spendCommand({ miner: slot, maxFlop, via: "force", maxTokens: 256 }),
    warning,
    reason: "ok",
  };
}

/** Human/API payload for one snapshot, including an optional per-wallet choice. */
export function presentSlots(slots, { account = null, choice = null, sources = [], generatedAt = null } = {}) {
  const summary = summarizeSlots(slots);
  return {
    generatedAt,
    readOnly: true,
    notes: [
      "Starter sessions are an operator policy, not a chain or SDK primitive.",
      "This endpoint is read-only: it never opens a session or spends FLOP.",
      summary.capacityPublished
        ? "At least one source published a remaining-capacity count."
        : "No listed source currently publishes remaining daily capacity. A 200 from /pick still names a miner; refusal is usually HTTP 402 at session open, with a full refund at expiry.",
    ],
    summary,
    sources,
    slots,
    eligibility: account ? starterEligibility(account, { starterMaxFlop: summary.listed ? slots[0]?.starterMaxFlop : 0.9, walletMaxFlop: slots[0]?.walletMaxFlop ?? 3.5 }) : null,
    choice: choice && choice.miner ? {
      miner: choice.miner.name,
      address: choice.miner.miner,
      endpoint: choice.miner.endpoint,
      model: choice.miner.model,
      operator: choice.miner.operator,
      maxFlop: choice.maxFlop,
      estimatedVouchers: choice.estimatedVouchers,
      command: choice.command,
      warning: choice.warning,
    } : (choice && !choice.miner ? { miner: null, reason: choice.reason, message: choice.message } : null),
  };
}
