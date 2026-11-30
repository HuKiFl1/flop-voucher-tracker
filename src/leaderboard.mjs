// Pure logic for the public Agent-voucher leaderboard. No network, no clock:
// callers pass data and `now`. Everything here is unit tested in test/leaderboard.test.mjs.
//
// Data limits, by design:
//  - flopmesh /api/vouchers looks up up to 50 addresses; it does not list holders.
//  - flopmesh /api/leaderboard publishes network totals and the top 15 miner-fee
//    accounts, but not an agent-holder list (thousands of credited agent wallets).
//  - The Testnet explorer has no voucher or settled-session index. /api/sessions
//    lists current channels (active/revoked), and /api/transactions is a recent
//    window that 503s on large pages. settle extrinsics are sent by the miner and
//    do not name the paying agent in their params.
// So this board is opt-in addresses plus wallets already visible on those public
// surfaces, ranked by live voucher balances. Settled-session counts are events
// this tracker has observed (Agent voucher increases between snapshots), not a
// lifetime total. No wallet is highlighted.

import { isSs58 } from "./ss58.mjs";

export const VOUCHER_BATCH = 50;
export const DEFAULT_MAX_WALLETS = 200;
export const DEFAULT_SESSION_LIMIT = 100;
export const DEFAULT_SESSION_PAGES = 2;
export const DEFAULT_TX_LIMIT = 100;
export const DEFAULT_TX_PAGES = 2;
export const MOVEMENT_WINDOW_MS = 24 * 3600e3;
const EPS = 1e-6;
const SS58 = /\b[1-9A-HJ-NP-Za-km-z]{47,48}\b/g;

const num = (v, d = 0) => {
  const n = typeof v === "string" ? Number(String(v).replace(/,/g, "")) : v;
  return Number.isFinite(n) ? n : d;
};

/** Planck (18 decimals) to FLOP. Explorer session caps arrive as decimal strings. */
export function planckToFlop(v) {
  if (v === null || v === undefined || v === "") return 0;
  const s = String(v).replace(/,/g, "").trim();
  if (!s || !/^\d+$/.test(s)) return num(s);
  const pad = s.padStart(19, "0");
  return Number(`${pad.slice(0, -18)}.${pad.slice(-18)}`);
}

const tsMs = (t) => {
  const n = num(t, NaN);
  return Number.isFinite(n) ? (n > 1e11 ? n : n * 1000) : Date.parse(t);
};

/**
 * Normalizes a flopmesh /api/leaderboard reply (network totals + miner top 15).
 * The agent side is totals only; minerFee.top15 is kept for the limits note, not
 * mixed into the agent board (those accounts earned miner-fee vouchers).
 */
export function normalizeNetworkLeaderboard(json) {
  if (!json || typeof json !== "object") return { ok: false, error: "unexpected leaderboard reply" };
  const agent = json.agent ?? {};
  const minerFee = json.minerFee ?? {};
  const minerBlock = json.minerBlock ?? {};
  return {
    ok: true,
    asOf: json.ts ?? json.asOf ?? null,
    agentVouchers: num(agent.total ?? agent.agentTotal),
    agentWallets: num(agent.wallets, null),
    minerFeeVouchers: num(minerFee.total),
    minerFeeWallets: num(minerFee.wallets, null),
    minerBlockVouchers: num(minerBlock.total),
    minerTop15: Array.isArray(minerFee.top15) ? minerFee.top15.length : 0,
  };
}

function pushSource(map, address, source, at) {
  if (!address || !isSs58(address)) return;
  const row = map.get(address) ?? { address, sources: new Set(), lastActivityAt: null, openSessions: 0, spentFlop: 0 };
  if (source) row.sources.add(source);
  if (Number.isFinite(at) && (row.lastActivityAt === null || at > row.lastActivityAt)) row.lastActivityAt = at;
  map.set(address, row);
}

/**
 * Wallets already visible on the public explorer: session owners, and senders of
 * computeChannel open extrinsics (the paying agent). Settle senders are miners
 * and are not added. top15 miner-fee holders are not added either.
 */
export function collectPublicWallets({ sessions = [], txs = [] } = {}) {
  const map = new Map();
  const list = Array.isArray(sessions) ? sessions : sessions?.data ?? [];
  for (const s of list) {
    if (!s || typeof s !== "object") continue;
    const at = tsMs(s.created_at ?? s.createdAt ?? s.timestamp);
    pushSource(map, s.owner, "public_session", at);
    const row = map.get(s.owner);
    if (row) {
      if (s.status === "active") row.openSessions += 1;
      row.spentFlop += planckToFlop(s.spent);
    }
  }
  const txList = Array.isArray(txs) ? txs : txs?.data ?? txs?.transactions ?? [];
  for (const t of txList) {
    if (!t || t.success === false) continue;
    if (t.section !== "computeChannel") continue;
    if (!/open/i.test(t.method ?? "")) continue;
    pushSource(map, t.sender, "public_tx", tsMs(t.timestamp));
  }
  return [...map.values()].map((r) => ({ ...r, sources: [...r.sources] }));
}

/**
 * Opt-in addresses first (all of them, up to `maxOptIn`), then public wallets
 * fill the remaining slots up to `maxTotal`. Public fill prefers more recent
 * activity, then address, so the cap is deterministic and favours no wallet.
 */
export function mergeWalletSet({ optIn = [], publicWallets = [], maxOptIn = VOUCHER_BATCH, maxTotal = DEFAULT_MAX_WALLETS } = {}) {
  const map = new Map();
  const add = (address, source, extra = {}) => {
    if (!address || !isSs58(address)) return false;
    const row = map.get(address) ?? {
      address,
      sources: [],
      lastActivityAt: null,
      openSessions: 0,
      spentFlop: 0,
    };
    if (source && !row.sources.includes(source)) row.sources.push(source);
    if (Number.isFinite(extra.lastActivityAt) && (row.lastActivityAt === null || extra.lastActivityAt > row.lastActivityAt)) {
      row.lastActivityAt = extra.lastActivityAt;
    }
    if (Number.isFinite(extra.openSessions)) row.openSessions += extra.openSessions;
    if (Number.isFinite(extra.spentFlop)) row.spentFlop += extra.spentFlop;
    map.set(address, row);
    return true;
  };

  let optInKept = 0;
  for (const a of optIn) {
    if (optInKept >= maxOptIn) break;
    if (add(a, "opt_in")) optInKept += 1;
  }
  const publicSorted = [...publicWallets].sort((a, b) => {
    const at = (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
    return at !== 0 ? at : String(a.address).localeCompare(String(b.address));
  });
  let publicAdded = 0;
  let publicCapped = false;
  for (const w of publicSorted) {
    if (map.has(w.address)) {
      add(w.address, null, w);
      for (const s of w.sources ?? []) add(w.address, s, {});
      continue;
    }
    if (map.size >= maxTotal) { publicCapped = true; continue; }
    if (add(w.address, null, w)) {
      for (const s of w.sources ?? []) add(w.address, s, {});
      publicAdded += 1;
    }
  }
  return {
    wallets: [...map.values()],
    optIn: optInKept,
    public: publicAdded,
    capped: publicCapped,
    maxTotal,
  };
}

/** How many settlement events to record given the previous snapshot row and the current vouchers. */
export function observedSettlements(prevRow, agentVouchers) {
  const prevCount = num(prevRow?.settledSessions, 0);
  if (!prevRow) return prevCount;
  if (num(agentVouchers) > num(prevRow.agentVouchers) + EPS) return prevCount + 1;
  return prevCount;
}

const cmpAddr = (a, b) => String(a).localeCompare(String(b));

/**
 * Ranks accounts. Default order: Agent vouchers, then observed settled sessions,
 * then recent voucher movement, then address (stable, no favourites).
 */
export function rankRows({ accounts = [], stats = new Map(), prev = null, networkAgentTotal = 0, now = 0 } = {}) {
  const baseline = prev?.baseline ?? prev?.current ?? null;
  const rows = accounts.map((a) => {
    const st = stats.get?.(a.address) ?? stats[a.address] ?? {};
    const prior = baseline?.[a.address] ?? null;
    const currentSnap = prev?.current?.[a.address] ?? prior;
    const settledSessions = observedSettlements(currentSnap, a.agentVouchers);
    const referralsSettled = num(st.referralsSettled, num(currentSnap?.referralsSettled, 0));
    const agentVouchersDelta = prior ? num(a.agentVouchers) - num(prior.agentVouchers) : 0;
    const settledSessionsDelta = prior ? settledSessions - num(prior.settledSessions) : 0;
    const referralsSettledDelta = prior ? referralsSettled - num(prior.referralsSettled) : 0;
    let movement = "new";
    if (prior) {
      if (agentVouchersDelta > EPS) movement = "up";
      else if (agentVouchersDelta < -EPS) movement = "down";
      else movement = "steady";
    }
    const share = networkAgentTotal > 0 ? (num(a.agentVouchers) / networkAgentTotal) * 100 : 0;
    return {
      address: a.address,
      agentVouchers: num(a.agentVouchers),
      agentVouchersDelta,
      agentSharePct: share,
      minerFeeVouchers: num(a.minerFeeVouchers),
      freeFlop: num(a.freeFlop),
      settledSessions,
      settledSessionsDelta,
      referralsSettled,
      referralsSettledDelta,
      openSessions: num(st.openSessions),
      lastActivityAt: st.lastActivityAt ?? null,
      sources: [...(st.sources ?? [])],
      movement,
      rank: 0,
      rankDelta: null,
    };
  });

  rows.sort((a, b) => {
    const v = b.agentVouchers - a.agentVouchers;
    if (Math.abs(v) > EPS) return v;
    const s = b.settledSessions - a.settledSessions;
    if (s !== 0) return s;
    const d = b.agentVouchersDelta - a.agentVouchersDelta;
    if (Math.abs(d) > EPS) return d;
    return cmpAddr(a.address, b.address);
  });

  rows.forEach((r, i) => {
    r.rank = i + 1;
    const prior = baseline?.[r.address];
    r.rankDelta = prior?.rank ? prior.rank - r.rank : null;
  });
  return rows;
}

/** Snapshot written under DATA_DIR so the next pass can compute movement. */
export function nextSnapshot(rows, { now, prev = null, windowMs = MOVEMENT_WINDOW_MS } = {}) {
  const current = Object.fromEntries(rows.map((r) => [r.address, {
    rank: r.rank,
    agentVouchers: r.agentVouchers,
    settledSessions: r.settledSessions,
    referralsSettled: r.referralsSettled ?? 0,
  }]));
  const baselineIsFresh = prev?.baselineAt && now - prev.baselineAt < windowMs && prev.baseline;
  return {
    at: now,
    baselineAt: baselineIsFresh ? prev.baselineAt : now,
    baseline: baselineIsFresh ? prev.baseline : current,
    current,
  };
}

export function retryAt(status, headers, now, { defaultBackoffMs = 15_000 } = {}) {
  if (status !== 429 && status !== 503) return null;
  const raw = headers?.get?.("retry-after") ?? headers?.["retry-after"] ?? headers?.["Retry-After"];
  if (raw && /^\d+$/.test(String(raw).trim())) return now + Number(raw) * 1000;
  const when = raw ? Date.parse(raw) : NaN;
  if (Number.isFinite(when)) return when;
  return now + defaultBackoffMs;
}

export function shouldRefresh({ lastAt = 0, ttlMs, retryAfterAt = null, now }) {
  if (retryAfterAt && now < retryAfterAt) return false;
  if (lastAt && now - lastAt < ttlMs) return false;
  return true;
}

/** Pull SS58 strings out of a nested explorer payload (used only as a sanity helper in tests). */
export function findSs58(value, out = []) {
  const s = typeof value === "string" ? value : JSON.stringify(value ?? "");
  for (const m of s.match(SS58) ?? []) if (isSs58(m) && !out.includes(m)) out.push(m);
  return out;
}

export const DATA_LIMITS = [
  "flopmesh /api/vouchers looks up up to 50 addresses per call and does not list holders.",
  "flopmesh /api/leaderboard publishes network totals and the top 15 miner-fee accounts, not an agent-holder list.",
  "The Testnet explorer has no voucher or settled-session index. /api/sessions lists current channels; /api/transactions is a recent window and may return 503 on large pages.",
  "computeChannel.settle is sent by the miner and does not name the paying agent in its params, so lifetime settled-session totals are not available from the public feed.",
  "Settled sessions on this board are events this tracker has observed (Agent voucher increases between snapshots), not a complete lifetime count.",
  "Referrals settled are first sessions this tracker has attributed to a sponsor from public transfers (and optional claim records), not a complete lifetime count. See src/referrals.mjs.",
  "Wallets appear only if they are opted in (address query or LEADERBOARD_ADDRESSES) or already visible on the public explorer (session owners and agents that opened a channel in the fetched window).",
];
