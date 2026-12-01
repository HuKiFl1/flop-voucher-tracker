// Pure helpers for the public, keyless referral and voucher dashboard.
// Charts consume this shape; the server only samples and presents. No signing, no spend.

export const DASHBOARD_WINDOW_DAYS = 14;
export const HISTORY_MAX = 720;
export const HISTORY_MIN_INTERVAL_MS = 50 * 60 * 1000;

export const DASHBOARD_LIMITS = [
  "The voucher and referral series are sampled by this tracker (about hourly, last value of each UTC day). They start when this process begins sampling, not at genesis.",
  "Referral counts are what this tracker has observed from public transfers and first sessions, not a lifetime network total.",
  "Dust under 0.5 FLOP is not attributed as a referral; it is counted under rejected reasons.",
  "The dashboard is read-only and keyless: no wallet connect, no signing, no spend.",
];

export const REASON_LABELS = {
  self: "Self-referral",
  mutual_funding: "Mutual funding",
  shared_funder: "Shared funder",
  prior_session: "Prior session",
  dust: "Dust",
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DAY_MS = 86_400_000;

export function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function utcDayStart(ms) {
  return Date.parse(`${utcDayKey(ms)}T00:00:00.000Z`);
}

export function utcDayLabel(ms) {
  const d = new Date(ms);
  return `${DOW[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export function utcAxisLabel(ms) {
  const d = new Date(ms);
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

export function loadHistory(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s) => s && Number.isFinite(s.at) && Number.isFinite(s.agentVouchers) && Number.isFinite(s.referralsSettled))
    .map((s) => ({ at: s.at, agentVouchers: s.agentVouchers, referralsSettled: s.referralsSettled }))
    .sort((a, b) => a.at - b.at);
}

export function pushSample(history, sample, { minIntervalMs = HISTORY_MIN_INTERVAL_MS, max = HISTORY_MAX } = {}) {
  const row = {
    at: sample.at,
    agentVouchers: sample.agentVouchers,
    referralsSettled: sample.referralsSettled,
  };
  const last = history[history.length - 1];
  if (last && row.at - last.at < minIntervalMs) {
    return [...history.slice(0, -1), { ...row, at: Math.max(row.at, last.at) }].slice(-max);
  }
  return [...history, row].slice(-max);
}

export function seriesFromHistory(history, { now, days = DASHBOARD_WINDOW_DAYS, field = "agentVouchers" } = {}) {
  const end = utcDayStart(now);
  const start = end - (days - 1) * DAY_MS;
  const byDay = new Map();
  let carry = null;
  for (const s of history) {
    if (s.at < start) {
      carry = s;
      continue;
    }
    if (s.at > now + DAY_MS) continue;
    const key = utcDayKey(s.at);
    const prev = byDay.get(key);
    if (!prev || s.at >= prev.at) byDay.set(key, s);
  }
  const points = [];
  for (let i = 0; i < days; i++) {
    const at = start + i * DAY_MS;
    const key = utcDayKey(at);
    const hit = byDay.get(key);
    if (hit) carry = hit;
    points.push({
      key,
      at: hit ? hit.at : at,
      label: utcDayLabel(at),
      axisLabel: i === 0 || i === days - 1 || (i % 4 === 0 && i !== days - 2) ? utcAxisLabel(at) : undefined,
      value: carry ? carry[field] : null,
    });
  }
  return points;
}

export function dailyDeltas(points) {
  let prev = null;
  return points.map((p) => {
    let delta = 0;
    if (p.value != null) {
      if (prev != null) delta = Math.max(0, p.value - prev);
      prev = p.value;
    }
    return { ...p, delta };
  });
}

export function historyNote(history, { now, days = DASHBOARD_WINDOW_DAYS } = {}) {
  if (!history.length) {
    return "The voucher and referral series start when this tracker begins sampling. Nothing is stored yet.";
  }
  const first = history[0];
  const windowStart = utcDayStart(now) - (days - 1) * DAY_MS;
  if (first.at > windowStart + DAY_MS) {
    return `Series starts when this tracker began sampling (${utcDayLabel(first.at)}). Earlier days are blank.`;
  }
  return null;
}

export function uniqueTransfers(transfers = []) {
  const seen = new Set();
  const out = [];
  for (const t of transfers) {
    const k = `${t.hash ?? ""}|${t.at}|${t.from}|${t.to}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(t);
  }
  return out;
}

export function referralStats(pairs = [], { dust = [] } = {}) {
  let settled = 0;
  let pending = 0;
  let rejected = 0;
  let claimedUnverified = 0;
  const reasons = new Map();
  const bump = (reason) => reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  for (const p of pairs) {
    if (p.state === "settled") settled += 1;
    else if (p.state === "pending") pending += 1;
    else if (p.state === "claimed_unverified") {
      claimedUnverified += 1;
      pending += 1;
    } else if (p.state === "rejected") {
      rejected += 1;
      if (p.reason) bump(p.reason);
    }
  }
  for (const _d of uniqueTransfers(dust)) {
    rejected += 1;
    bump("dust");
  }
  const reasonRows = [...reasons.entries()]
    .map(([reason, count]) => ({ reason, label: REASON_LABELS[reason] ?? reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
  return { settled, pending, rejected, claimedUnverified, reasons: reasonRows };
}

export function rankSponsors(bySponsor = {}, { limit = 10 } = {}) {
  return Object.values(bySponsor)
    .map((r) => ({
      address: r.address,
      referralsSettled: r.referralsSettled ?? 0,
      pending: r.pending ?? 0,
      rejected: r.rejected ?? 0,
      claimedUnverified: r.claimedUnverified ?? 0,
      newcomers: r.newcomers ?? [],
    }))
    .sort((a, b) => b.referralsSettled - a.referralsSettled || b.pending - a.pending || a.address.localeCompare(b.address))
    .slice(0, limit)
    .map((r, i) => ({ rank: i + 1, ...r }));
}

export function rankEarners(rows = [], { limit = 10 } = {}) {
  return rows.slice(0, limit).map((r) => ({
    rank: r.rank,
    address: r.address,
    explorer: r.explorer ?? null,
    agentVouchers: r.agentVouchers,
    referralsSettled: r.referralsSettled ?? 0,
    settledSessions: r.settledSessions ?? 0,
    movement: r.movement ?? "steady",
  }));
}

export function compactMiners(miners = [], slots = []) {
  const byMiner = new Map(slots.map((s) => [s.miner, s]));
  return miners.map((m) => {
    const slot = byMiner.get(m.miner);
    return {
      name: m.name ?? slot?.name ?? null,
      miner: m.miner,
      operator: m.operator ?? slot?.operator ?? null,
      model: m.model ?? slot?.model ?? null,
      ready: m.ready === true,
      minEscrowFlop: Number.isFinite(m.minEscrowFlop) ? m.minEscrowFlop : (slot?.minEscrowFlop ?? null),
      starterMaxFlop: slot?.starterMaxFlop ?? m.starterMaxFlop ?? null,
      slotStatus: slot?.status ?? null,
      waiting: m.waiting ?? slot?.waiting ?? 0,
    };
  });
}

export function firstSessionHref({ ref = "", origin = "" } = {}) {
  const q = new URLSearchParams();
  if (ref) q.set("ref", ref);
  q.set("tab", "first-session");
  const path = `/?${q.toString()}`;
  if (!origin) return path;
  try { return new URL(path, origin).toString(); } catch { return path; }
}

export function lowestMinEscrow(miners = []) {
  let min = null;
  for (const m of miners) {
    if (!m.ready) continue;
    const v = m.minEscrowFlop;
    if (!Number.isFinite(v)) continue;
    min = min == null ? v : Math.min(min, v);
  }
  return min;
}

export function presentDashboard({
  now,
  history = [],
  days = DASHBOARD_WINDOW_DAYS,
  pairs = [],
  bySponsor = {},
  dust = [],
  leaderboard = null,
  miners = [],
  slotsFeed = null,
  faucet = null,
  alerts = [],
  wallet = null,
  demo = false,
  origin = "",
  ref = "",
  addresses = { valid: [], invalid: [] },
  limits = DASHBOARD_LIMITS,
} = {}) {
  const voucherPoints = seriesFromHistory(history, { now, days, field: "agentVouchers" });
  const referralPoints = seriesFromHistory(history, { now, days, field: "referralsSettled" });
  const voucherDeltas = dailyDeltas(voucherPoints);
  const referralDeltas = dailyDeltas(referralPoints);

  const knownV = voucherPoints.filter((p) => p.value != null);
  const networkTotal = knownV.length
    ? knownV[knownV.length - 1].value
    : (leaderboard?.network?.ok ? (leaderboard.network.agentVouchers ?? 0) : 0);
  const firstV = knownV[0]?.value ?? null;
  const earnedInWindow = firstV == null ? 0 : Math.max(0, networkTotal - firstV);

  const toLine = (points, key) => points.filter((p) => p.value != null).map((p) => ({
    key: p.key, label: p.label, axisLabel: p.axisLabel, values: { [key]: p.value },
  }));

  const stats = referralStats(pairs, { dust });
  const slots = slotsFeed?.slots ?? [];
  const slotSummary = slotsFeed?.summary ?? null;
  const windowFrom = utcDayKey(utcDayStart(now) - (days - 1) * DAY_MS);
  const windowTo = utcDayKey(now);

  return {
    generatedAt: new Date(now).toISOString(),
    demo: demo === true,
    readOnly: true,
    keyless: true,
    window: { days, from: windowFrom, to: windowTo },
    note: historyNote(history, { now, days }),
    limits,
    addresses,
    vouchers: {
      networkTotal,
      earnedInWindow,
      agentWallets: leaderboard?.network?.agentWallets ?? null,
      series: toLine(voucherPoints, "total"),
      daily: voucherDeltas.filter((p) => p.value != null).map((p) => ({
        key: p.key, label: p.label, axisLabel: p.axisLabel, value: p.delta,
      })),
      sparkline: knownV.map((p) => p.value),
      sparklineLabels: knownV.map((p) => p.label),
      topEarners: rankEarners(leaderboard?.rows ?? []),
    },
    referrals: {
      ...stats,
      series: toLine(referralPoints, "settled"),
      daily: referralDeltas.filter((p) => p.value != null).map((p) => ({
        key: p.key, label: p.label, axisLabel: p.axisLabel, value: p.delta,
      })),
      period: `${windowFrom} – ${windowTo}`,
      topSponsors: rankSponsors(bySponsor),
    },
    miners: {
      ready: miners.filter((m) => m.ready).length,
      listed: miners.length,
      operators: new Set(miners.map((m) => m.operator).filter(Boolean)).size,
      slotsAdvertised: slotSummary?.advertised ?? slots.filter((s) => s.status === "advertised" || s.status === "open").length,
      slotsReady: slotSummary?.ready ?? slots.filter((s) => s.ready).length,
      slotsExhausted: slotSummary?.exhausted ?? slots.filter((s) => s.status === "exhausted").length,
      lowestMinEscrowFlop: lowestMinEscrow(miners),
      list: compactMiners(miners, slots),
    },
    faucet: faucet ? {
      state: faucet.state,
      reasons: faucet.reasons ?? [],
      dailyCap: faucet.dailyCap ?? null,
      pendingGrants: faucet.pendingGrants ?? null,
      agent: faucet.agent ?? null,
    } : null,
    wallet,
    alerts: { events: (alerts ?? []).slice(0, 15) },
    cta: {
      href: firstSessionHref({ ref, origin }),
      label: "Get your first voucher",
    },
  };
}

/** Invented 14-day network series for DEMO=1. Ends at the given totals. */
export function demoDashboardHistory(now, {
  days = DASHBOARD_WINDOW_DAYS,
  endVouchers = 60357.27,
  startVouchers = 48_000,
  endReferrals = 12,
} = {}) {
  const end = utcDayStart(now);
  const points = [];
  for (let i = days - 1; i >= 0; i--) {
    const at = Math.min(end - i * DAY_MS + 20 * 3600e3, now);
    const p = days === 1 ? 1 : (days - 1 - i) / (days - 1);
    points.push({
      at,
      agentVouchers: Math.round((startVouchers + (endVouchers - startVouchers) * p) * 100) / 100,
      referralsSettled: Math.round(endReferrals * p),
    });
  }
  if (points.length) {
    points[points.length - 1] = { at: now, agentVouchers: endVouchers, referralsSettled: endReferrals };
  }
  return points;
}
