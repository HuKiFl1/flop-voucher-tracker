// Alert engine: refill-open, grant, session and voucher alerts per wallet.
// Pure functions plus small notifier adapters. Read-only and keyless: it reads public
// explorer transactions and the voucher index, and only *sends* to endpoints you configure.

const num = (v, d = 0) => { const n = typeof v === "string" ? Number(v.replace(/,/g, "")) : v; return Number.isFinite(n) ? n : d; };
const tsMs = (t) => { const n = num(t, NaN); return Number.isFinite(n) ? (n > 1e11 ? n : n * 1000) : Date.parse(t); };
const EPS = 1e-6;

/**
 * Reads one wallet's recent explorer transactions (newest first or any order) into the
 * facts the alerts need. `faucetSigner` is faucet /limits `faucet.signer`.
 *  - grants: a successful extrinsic from the faucet signer that names this address
 *  - opens:  a computeChannel *open* extrinsic sent by this wallet (it paid into a session)
 *  - timeouts: a computeChannel timeout sent by this wallet (escrow refunded, no spend)
 */
export function walletActivity(txs, { address, faucetSigner }) {
  const list = (Array.isArray(txs) ? txs : txs?.transactions ?? txs?.items ?? []).filter((t) => t && t.success !== false);
  const grants = [];
  const opens = [];
  const timeouts = [];
  for (const t of list) {
    const at = tsMs(t.timestamp);
    if (!Number.isFinite(at)) continue;
    const row = { at, hash: t.hash ?? null, method: `${t.section}.${t.method}` };
    if (faucetSigner && t.sender === faucetSigner && JSON.stringify(t.params ?? t).includes(address)) grants.push(row);
    else if (t.sender === address && t.section === "computeChannel" && /open/i.test(t.method ?? "")) opens.push(row);
    else if (t.sender === address && t.section === "computeChannel" && /timeout/i.test(t.method ?? "")) timeouts.push(row);
  }
  const byTime = (a, b) => b.at - a.at;
  grants.sort(byTime); opens.sort(byTime); timeouts.sort(byTime);
  return { grants, opens, timeouts, lastGrant: grants[0] ?? null, txCount: list.length };
}

/**
 * Refill status from the facts. The agent lane refills after `cooldownSeconds` from the last
 * grant, and (with rolloverRequiresSpend) only once that grant was spent on a finalized paid
 * session. A spend is taken as proven when Agent vouchers rose after the grant; an open that
 * was later timed out is a refund, not a spend; an open still in flight is "pending".
 */
export function refillStatus({ activity, vouchersAtGrant = null, agentVouchers = 0, faucetAgent, now }) {
  const cooldownMs = num(faucetAgent?.cooldownSeconds, 86400) * 1000;
  const needsSpend = faucetAgent?.rolloverRequiresSpend !== false;
  const g = activity?.lastGrant;
  if (!g) return { state: "no_grant", label: "No grant seen", opensAt: null, cooldownLeftMs: null, spend: "none", needsSpend };
  const opensAt = g.at + cooldownMs;
  const cooldownLeftMs = Math.max(0, opensAt - now);
  const opensAfter = activity.opens.filter((o) => o.at > g.at);
  const lastOpen = opensAfter[0] ?? null;
  const timedOut = lastOpen ? activity.timeouts.some((t) => t.at > lastOpen.at) : false;
  let spend = "none";
  if (vouchersAtGrant !== null && agentVouchers > vouchersAtGrant + EPS) spend = "settled";
  else if (lastOpen && timedOut) spend = "refunded";
  else if (lastOpen) spend = "pending";
  const spendOk = !needsSpend || spend === "settled";
  let state;
  if (cooldownLeftMs > 0) state = "cooldown";
  else if (spendOk) state = "open";
  else if (spend === "pending") state = "awaiting_settlement";
  else state = "needs_spend";
  const label = {
    cooldown: "Cooling down",
    open: "Refill open",
    awaiting_settlement: "Cooldown over, session not settled yet",
    needs_spend: spend === "refunded" ? "Cooldown over, last session timed out (refunded)" : "Cooldown over, needs a paid session first",
  }[state];
  return { state, label, opensAt, cooldownLeftMs, spend, needsSpend, lastGrantAt: g.at, lastGrantTx: g.hash };
}

/**
 * Compares the previous per-wallet snapshot with the current one and returns new events.
 * Snapshot: { agentVouchers, freeFlop, refill: {state}, lastGrantAt, timeoutAts: [], vouchersAtGrant }.
 * The first snapshot for a wallet produces no events (nothing to compare with).
 */
export function diffWallet(prev, cur, { address, now }) {
  if (!prev) return [];
  const out = [];
  const ev = (type, severity, title, message, extra = {}) => out.push({ id: `${address}:${type}:${extra.key ?? now}`, at: now, address, type, severity, title, message, ...extra });
  const dv = cur.agentVouchers - prev.agentVouchers;
  if (dv > EPS) {
    const spent = prev.freeFlop - cur.freeFlop;
    ev("vouchers_minted", "success", `+${round(dv)} Agent vouchers`, `A session settled: Agent vouchers ${round(prev.agentVouchers)} → ${round(cur.agentVouchers)}${spent > EPS ? `, idle FLOP down ${round(spent)}` : ""}.`, { key: `v${round(cur.agentVouchers)}`, delta: round(dv) });
  }
  if (cur.lastGrantAt && cur.lastGrantAt !== prev.lastGrantAt) {
    ev("grant_received", "info", "Faucet grant received", `A new faucet grant landed. The next refill opens in ${hours(cur.refill.cooldownLeftMs)} if this grant is spent on a settled session.`, { key: `g${cur.lastGrantAt}`, tx: cur.lastGrantTx ?? null });
  }
  for (const t of cur.timeoutAts ?? []) {
    if (!(prev.timeoutAts ?? []).includes(t)) ev("session_timed_out", "warning", "Session timed out", "A session from this wallet timed out and its escrow was refunded. It does not count as a spend and mints no vouchers.", { key: `t${t}` });
  }
  if (cur.refill.state !== prev.refill?.state) {
    if (cur.refill.state === "open") ev("refill_open", "success", "Faucet refill is open", "The 24h cooldown has passed and the last grant was spent. Claim the next agent grant now.", { key: `r${cur.lastGrantAt}` });
    else if (cur.refill.state === "needs_spend" || cur.refill.state === "awaiting_settlement") ev("refill_blocked", "warning", "Cooldown over, refill blocked", `${cur.refill.label}. Spend the grant on an independent miner to unlock the next refill.`, { key: `b${cur.lastGrantAt}:${cur.refill.state}` });
  }
  return out;
}

const round = (n) => Math.round(n * 1e4) / 1e4;
const hours = (ms) => (ms === null || ms === undefined ? "–" : ms <= 0 ? "now" : `${Math.ceil(ms / 36e5)}h`);

/** Builds the stored snapshot for a wallet. Carries vouchersAtGrant forward until a new grant is seen. */
export function snapshot(prev, { account, activity, faucetAgent, now }) {
  const lastGrantAt = activity?.lastGrant?.at ?? null;
  const newGrant = lastGrantAt !== null && lastGrantAt !== prev?.lastGrantAt;
  // Without an earlier snapshot we cannot know the voucher count at grant time; use the current one.
  const vouchersAtGrant = newGrant || prev?.vouchersAtGrant === undefined ? (lastGrantAt ? account.agentVouchers : null) : prev.vouchersAtGrant;
  const refill = refillStatus({ activity, vouchersAtGrant, agentVouchers: account.agentVouchers, faucetAgent, now });
  return {
    at: now,
    agentVouchers: account.agentVouchers,
    freeFlop: account.freeFlop,
    lastGrantAt,
    lastGrantTx: activity?.lastGrant?.hash ?? null,
    vouchersAtGrant,
    timeoutAts: (activity?.timeouts ?? []).map((t) => t.at).slice(0, 20),
    refill,
  };
}

/* ---------------------------- notifiers ----------------------------- */

/** Parses ALERT_OUTPUTS, e.g. "console,webhook=https://x.example/hook,ntfy=https://ntfy.sh/my-topic". */
export function parseOutputs(spec) {
  return String(spec ?? "").split(",").map((s) => s.trim()).filter(Boolean).map((s) => {
    const i = s.indexOf("=");
    const kind = (i < 0 ? s : s.slice(0, i)).toLowerCase();
    const url = i < 0 ? null : s.slice(i + 1);
    return { kind, url };
  }).filter((o) => o.kind === "console" || ((o.kind === "webhook" || o.kind === "ntfy") && /^https?:\/\//.test(o.url ?? "")));
}

/** A safe description of the outputs for the API/UI: never the full URL (topics and hooks are secrets). */
export function describeOutputs(outputs) {
  return outputs.map((o) => ({ kind: o.kind, target: o.url ? maskUrl(o.url) : null }));
}

export function maskUrl(u) {
  try { const x = new URL(u); return `${x.protocol}//${x.host}/…`; } catch { return "…"; }
}

const NTFY_TAGS = { success: "white_check_mark", info: "information_source", warning: "warning", danger: "rotating_light" };
const short = (a) => `${a.slice(0, 6)}…${a.slice(-6)}`;

/** Sends one event to every output. Failures are collected, never thrown. */
export async function deliver(event, outputs, { fetchImpl = globalThis.fetch, log = console.log, timeoutMs = 8000 } = {}) {
  const results = [];
  for (const o of outputs) {
    try {
      if (o.kind === "console") {
        log(`[alert] ${new Date(event.at).toISOString()} ${short(event.address)} ${event.type}: ${event.title}. ${event.message}`);
        results.push({ kind: o.kind, ok: true });
        continue;
      }
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), timeoutMs);
      let res;
      try {
        if (o.kind === "webhook") {
          res = await fetchImpl(o.url, { method: "POST", signal: ctl.signal, headers: { "content-type": "application/json", "user-agent": "flop-voucher-tracker" }, body: JSON.stringify({ source: "flop-voucher-tracker", event }) });
        } else {
          res = await fetchImpl(o.url, { method: "POST", signal: ctl.signal, headers: { title: `${event.title} · ${short(event.address)}`, tags: NTFY_TAGS[event.severity] ?? "bell", priority: event.severity === "success" ? "4" : "3" }, body: event.message });
        }
      } finally { clearTimeout(t); }
      results.push({ kind: o.kind, ok: res.ok, status: res.status });
    } catch (e) {
      results.push({ kind: o.kind, ok: false, error: String(e?.message ?? e) });
    }
  }
  return results;
}
