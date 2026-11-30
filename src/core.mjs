// Pure logic for the tracker. No network, no clock: callers pass data and `now`.
// Everything here is unit tested in test/core.test.mjs.

export const FIRST_ELIGIBLE_BLOCK = 448_897;
/** Headroom kept back for channel open + DA evidence fees when sizing a spend. */
export const FEE_BUFFER_FLOP = 0.2;

const num = (v, d = 0) => {
  const n = typeof v === "string" ? Number(v) : v;
  return Number.isFinite(n) ? n : d;
};

/* ----------------------------- vouchers ----------------------------- */

/** Normalizes a flopmesh /api/vouchers reply. */
export function normalizeVouchers(json) {
  if (!json || json.ok !== true || !Array.isArray(json.accounts)) {
    return { ok: false, error: json?.error ?? "unexpected voucher reply", accounts: [] };
  }
  const accounts = json.accounts.map((a) => ({
    address: String(a.address),
    freeFlop: num(a.freeFlop),
    agentVouchers: num(a.agentVouchers),
    minerFeeVouchers: num(a.minerFeeVouchers),
    minerBlockVouchers: num(a.minerBlockVouchers),
  }));
  const networkAgentTotal = num(json.network?.agentTotal);
  for (const a of accounts) a.agentSharePct = networkAgentTotal > 0 ? (a.agentVouchers / networkAgentTotal) * 100 : 0;
  return {
    ok: true,
    head: num(json.head, null),
    accounts,
    summary: {
      freeFlop: num(json.summary?.freeFlop),
      agentVouchers: num(json.summary?.agentVouchers),
      agentSharePct: num(json.summary?.agentSharePct),
      minerFeeVouchers: num(json.summary?.minerFeeVouchers),
      minerBlockVouchers: num(json.summary?.minerBlockVouchers),
    },
    network: { agentTotal: networkAgentTotal, minerFeeTotal: num(json.network?.minerFeeTotal) },
  };
}

/* ------------------------------ faucet ------------------------------ */

/**
 * Combines the faucet /limits and /health replies (either may be null if the request failed)
 * into one status with plain reasons. States: "open", "degraded", "closed", "unreachable".
 */
export function faucetStatus(limits, health) {
  const reasons = [];
  if (!limits && !health) return { state: "unreachable", reasons: ["Faucet /limits and /health did not answer"], agent: null, dailyCap: null };
  const f = limits?.faucet ?? {};
  const agentRaw = f.agent ?? {};
  const agent = limits?.faucet ? {
    firstGrantFlop: num(agentRaw.grantFlop),
    refillFlop: num(agentRaw.refillFlop),
    rolling24hCapFlop: num(agentRaw.rolling24HourCapFlop),
    cooldownSeconds: num(agentRaw.cooldownSeconds),
    rolloverRequiresSpend: agentRaw.rolloverRequiresSpend === true,
    claimPath: agentRaw.claimPath ?? null,
  } : null;
  const cap = f.dailyCap;
  const dailyCap = cap ? {
    limitFlop: num(cap.limitFlop),
    usedFlop: num(cap.usedFlop),
    remainingFlop: num(cap.remainingFlop),
    usedPct: num(cap.limitFlop) > 0 ? (num(cap.usedFlop) / num(cap.limitFlop)) * 100 : 0,
    nextFreeAt: cap.nextFreeAt ?? null,
  } : null;

  let state = "open";
  if (limits && f.status && f.status !== "open") { state = "closed"; reasons.push(`Faucet status is "${f.status}"`); }
  if (limits && f.funded === false) { state = "closed"; reasons.push("Faucet signer is not funded"); }
  if (dailyCap && dailyCap.remainingFlop <= 0) { state = "closed"; reasons.push("Rolling 24h cap is used up"); }
  if (health) {
    if (health.ready === false) { if (state === "open") state = "degraded"; reasons.push("/health reports ready=false"); }
    if (health.status && health.status !== "ok") { if (state === "open") state = "degraded"; reasons.push(`/health status is "${health.status}"`); }
    const idx = health.dependencies?.indexer;
    const lag = num(idx?.details?.lagBlocks, 0);
    if (idx && idx.ok === false) { if (state === "open") state = "degraded"; reasons.push("Faucet indexer is not ok"); }
    else if (lag > 20) { if (state === "open") state = "degraded"; reasons.push(`Faucet indexer is ${lag} blocks behind`); }
  } else {
    if (state === "open") state = "degraded";
    reasons.push("/health did not answer");
  }
  const pendingGrants = limits?.faucet ? num(f.pendingGrants) : null;
  if (pendingGrants !== null && pendingGrants >= 50) { if (state === "open") state = "degraded"; reasons.push(`${pendingGrants} grants are queued`); }
  return {
    state,
    reasons,
    agent,
    dailyCap,
    pendingGrants,
    balanceFlop: limits?.faucet ? num(f.balanceFlop) : null,
    indexer: health?.dependencies?.indexer?.details ? {
      indexedHead: num(health.dependencies.indexer.details.indexedHead, null),
      chainHead: num(health.dependencies.indexer.details.chainHead, null),
      lagBlocks: num(health.dependencies.indexer.details.lagBlocks, 0),
    } : null,
    version: health?.image?.version ?? null,
    rewardGuidance: agentRaw.rewardGuidance ?? null,
  };
}

/** Keeps a bounded history of faucet probes and returns the state changes (for the timeline). */
export function pushHistory(history, sample, { max = 1440 } = {}) {
  const next = [...history, sample];
  return next.length > max ? next.slice(next.length - max) : next;
}

export function stateChanges(history) {
  const out = [];
  let prev = null;
  for (const h of history) {
    if (h.state !== prev) out.push(h);
    prev = h.state;
  }
  return out;
}

/** Share of probes in the window where the faucet was "open". */
export function uptimePct(history, now, windowMs = 24 * 3600 * 1000) {
  const inWin = history.filter((h) => now - h.at <= windowMs);
  if (!inWin.length) return null;
  return (inWin.filter((h) => h.state === "open").length / inWin.length) * 100;
}

/* --------------------------- stuck claims --------------------------- */

const STUCK_RE = /(503|busy|stuck|pending|unknown|outcome|refus|reject|spend[_ ]missing|rollover|not land|never land|timeout|degraded)/i;

/** Picks faucet stuck-claim reports out of a GitHub issue search reply. */
export function stuckClaimReports(searchJson, { now = Date.now() } = {}) {
  const items = Array.isArray(searchJson?.items) ? searchJson.items : [];
  return items
    .filter((i) => !i.pull_request)
    .filter((i) => /faucet/i.test(i.title) && STUCK_RE.test(i.title))
    .map((i) => ({
      number: i.number,
      title: i.title,
      url: i.html_url,
      state: i.state,
      createdAt: i.created_at,
      updatedAt: i.updated_at,
      comments: num(i.comments),
      network: /devnet/i.test(i.title) ? "devnet" : /testnet/i.test(i.title) ? "testnet" : "unknown",
      ageHours: i.created_at ? Math.round((now - Date.parse(i.created_at)) / 36e5) : null,
    }))
    .sort((a, b) => Date.parse(b.updatedAt ?? 0) - Date.parse(a.updatedAt ?? 0));
}

/* ----------------------------- miners ------------------------------- */

/** Operator key for a miner: the registrable domain of its endpoint (m27.flopmesh.com -> flopmesh.com). */
const WILDCARD_DNS = /(^|\.)(sslip\.io|nip\.io|ngrok-free\.app|trycloudflare\.com)$/;
export function operatorOf(miner) {
  try {
    const host = new URL(miner.endpoint).hostname;
    // Wildcard DNS hosts are shared by many people: keep one more label (the IP or tunnel name).
    return host.split(".").slice(WILDCARD_DNS.test(host) ? -3 : -2).join(".");
  } catch {
    return miner.miner ?? "unknown";
  }
}

export function normalizeMiners(json, { source = null, starterMaxFlop = null } = {}) {
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.miners) ? json.miners : [];
  return list.filter((m) => m && m.miner && m.endpoint).map((m) => ({
    name: m.name ?? hostLabel(m.endpoint) ?? m.miner.slice(0, 8),
    miner: m.miner,
    endpoint: m.endpoint,
    model: m.model,
    ready: m.ready === true,
    gasPaused: m.gasPaused === true,
    waiting: num(m.waiting),
    inProgress: num(m.in_progress ?? m.inProgress),
    latencyMs: num(m.latencyMs, null),
    minEscrowFlop: num(m.minEscrowFlop, null),
    recommendedEscrowFlop: num(m.recommendedEscrowFlop, null),
    operator: (typeof json?.operator === "string" && json.operator) ? `${json.operator} (${operatorOf(m)})` : operatorOf(m),
    source,
    starterMaxFlop,
  }));
}

const hostLabel = (u) => { try { return new URL(u).hostname.split(".")[0]; } catch { return null; } };

/** Merges miner lists from several indexers; the first source wins on duplicates. */
export function mergeMiners(lists) {
  const seen = new Map();
  for (const list of lists) for (const m of list) if (!seen.has(m.miner)) seen.set(m.miner, m);
  return [...seen.values()];
}

/** Operator concentration: share of ready miners per operator. */
export function operatorConcentration(miners) {
  const ready = miners.filter((m) => m.ready && !m.gasPaused);
  const counts = {};
  for (const m of ready) counts[m.operator] = (counts[m.operator] ?? 0) + 1;
  const rows = Object.entries(counts).map(([operator, n]) => ({ operator, miners: n, sharePct: (n / ready.length) * 100 }));
  rows.sort((a, b) => b.miners - a.miners);
  return { readyCount: ready.length, operators: rows, singleOperator: rows.length === 1 };
}

/* ---------------------------- fairness ------------------------------ */

/**
 * Conservative fairness check for a planned spend. Agent vouchers are meant for paying an
 * independent miner, so the tracker refuses to recommend:
 *  - self-pay: the payer is the miner, or the miner is one of your own tracked wallets;
 *  - same-operator pay: the miner's operator is on your own operator list;
 *  - wash loops: the miner has paid the payer (directly or via a tracked wallet) inside the window.
 * `ownWallets` are all addresses you control; `ownOperators` are endpoint domains you run;
 * `history` is [{ payer, miner, at }] of recent settled sessions you know about.
 */
export function checkSpend({ payer, miner, ownWallets = [], ownOperators = [], history = [], now = Date.now(), windowMs = 7 * 24 * 3600 * 1000 }) {
  const problems = [];
  const own = new Set([payer, ...ownWallets]);
  if (!miner?.miner) problems.push({ rule: "no_miner", message: "No miner picked" });
  else {
    if (own.has(miner.miner)) problems.push({ rule: "self_pay", message: "The miner is one of your own wallets. Self-pay is not independent inference." });
    if (ownOperators.includes(miner.operator)) problems.push({ rule: "same_operator", message: `You run ${miner.operator}. Pay a miner you do not operate.` });
    const recent = history.filter((h) => now - num(h.at) <= windowMs);
    const loop = recent.some((h) => h.payer === miner.miner && own.has(h.miner));
    if (loop) problems.push({ rule: "wash_loop", message: "This miner paid one of your wallets in the last 7 days. Paying it back is a wash loop." });
  }
  return { ok: problems.length === 0, problems };
}

/** Least-loaded fair miner for this payer, or null. */
export function pickMiner(miners, { payer, ownWallets = [], ownOperators = [], history = [], model, now = Date.now(), avoidOperators = [] } = {}) {
  const candidates = miners
    .filter((m) => m.ready && !m.gasPaused)
    .filter((m) => !model || m.model === model)
    .filter((m) => checkSpend({ payer, miner: m, ownWallets, ownOperators, history, now }).ok)
    .sort((a, b) => (avoidOperators.includes(a.operator) - avoidOperators.includes(b.operator)) || (a.waiting - b.waiting) || (a.inProgress - b.inProgress) || ((a.latencyMs ?? 1e9) - (b.latencyMs ?? 1e9)));
  return candidates[0] ?? null;
}

/* ------------------------------ nudges ------------------------------ */

/**
 * What a wallet should do next. Kinds:
 *  "spend"        idle FLOP covers a session: pay an independent miner now
 *  "below_min"    some FLOP, but less than the lowest listed min escrow
 *  "no_miner"     enough FLOP, but no fair miner is ready
 *  "starter"      a first grant below the usual min escrow, and a listed operator serves a one-off starter session
 *  "claim"        no FLOP: claim the faucet when it is open
 *  "is_miner"     the address is itself a listed miner (miner-side vouchers, not agent spend)
 */
export function nudge(account, miners, { ownWallets = [], ownOperators = [], history = [], faucet = null, now = Date.now(), feeBufferFlop = FEE_BUFFER_FLOP, starterSlots = null } = {}) {
  const asMiner = miners.find((m) => m.miner === account.address);
  if (asMiner) {
    return { kind: "is_miner", tone: "info", title: "Listed miner", message: `This address is miner ${asMiner.name}. It earns miner-fee vouchers from other agents; do not pay it from your own wallets.` };
  }
  const free = account.freeFlop;
  const minEscrows = miners.filter((m) => m.ready && !m.gasPaused && m.minEscrowFlop !== null).map((m) => m.minEscrowFlop);
  const lowestMin = minEscrows.length ? Math.min(...minEscrows) : null;
  if (free <= 0) {
    const open = faucet?.state === "open";
    return {
      kind: "claim", tone: open ? "info" : "warning", title: open ? "Claim the faucet" : "Faucet not open",
      message: open
        ? `No idle FLOP. The agent lane grants ${faucet?.agent?.firstGrantFlop ?? 1} FLOP first, then up to ${faucet?.agent?.refillFlop ?? 10} FLOP per 24h once the last grant is spent.`
        : "No idle FLOP and the faucet is not reporting open. Retry the same nonce later; do not loop requests.",
    };
  }
  if (lowestMin !== null && free < lowestMin + feeBufferFlop) {
    const starterMiners = miners.filter((m) => {
      if (!m.starterMaxFlop || free < m.starterMaxFlop + feeBufferFlop / 2) return false;
      if (!starterSlots) return true;
      const slot = starterSlots.find((s) => s.miner === m.miner);
      if (!slot) return true;
      if (slot.status === "exhausted" || slot.remainingCapacity === 0) return false;
      return slot.status === "advertised" || slot.status === "open";
    });
    const starter = account.agentVouchers > 0 ? null : pickMiner(
      starterMiners,
      { payer: account.address, ownWallets, ownOperators, history, now },
    );
    if (starter) {
      const slot = starterSlots?.find((s) => s.miner === starter.miner);
      const quotaNote = slot?.capacityPublished
        ? ` Remaining places published: ${slot.remainingCapacity}.`
        : " Remaining daily places are often confirmed only at session open.";
      return {
        kind: "starter", tone: "success", title: "Use a starter session",
        message: `${fmt(free)} FLOP is below the usual min escrow, but ${starter.operator} says it serves one starter session at ${starter.starterMaxFlop} FLOP per new wallet (limited per day; otherwise HTTP 402 and a full refund).${quotaNote} A settled starter spend clears agent_spend_missing, so the ${faucet?.agent?.refillFlop ?? 10} FLOP refills can start.`,
        miner: starter,
        maxFlop: starter.starterMaxFlop,
        estimatedVouchers: starter.starterMaxFlop,
        command: spendCommand({ miner: starter, maxFlop: starter.starterMaxFlop, via: "force", maxTokens: 256 }),
      };
    }
    const exhausted = Array.isArray(starterSlots) && starterSlots.some((s) => s.status === "exhausted" || s.remainingCapacity === 0);
    return {
      kind: "below_min", tone: "warning", title: "Below the lowest min escrow",
      message: exhausted
        ? `${fmt(free)} FLOP is idle and below the usual min escrow of ${fmt(lowestMin)} FLOP, and listed starter sources report that today's places are taken. Retry after the next UTC day, or wait for a larger grant. Holding FLOP earns no vouchers.`
        : `${fmt(free)} FLOP is idle, but the lowest listed min escrow is ${fmt(lowestMin)} FLOP (+~${feeBufferFlop} FLOP fees). Holding FLOP earns no vouchers. Look for an offer with a smaller min escrow, or wait for a larger grant.`,
      lowestMinEscrowFlop: lowestMin,
    };
  }
  const affordable = miners.filter((m) => (m.minEscrowFlop ?? 0) + feeBufferFlop <= free);
  const pick = pickMiner(affordable, { payer: account.address, ownWallets, ownOperators, history, now });
  if (!pick) {
    return { kind: "no_miner", tone: "warning", title: "No fair miner ready", message: "No ready miner passes the independence check right now. Try again shortly." };
  }
  const cap = pick.recommendedEscrowFlop ?? 9.5;
  const maxFlop = Math.max(pick.minEscrowFlop ?? 0, Math.min(cap, Math.floor((free - feeBufferFlop) * 10) / 10));
  return {
    kind: "spend", tone: "success", title: "Spend idle FLOP",
    message: `${fmt(free)} FLOP is idle. A settled session with ${pick.name} (${pick.model}) mints about ${fmt(maxFlop)} Agent vouchers at 1 voucher per FLOP paid.`,
    miner: pick,
    maxFlop,
    estimatedVouchers: maxFlop,
    command: spendCommand({ miner: pick, maxFlop }),
  };
}

/** A CLI command template. Placeholders only: never fills in a keystore, password or seed. */
export function spendCommand({ miner, maxFlop, indexerUrl = "https://flopmesh.com", via = "auto", maxTokens = 1536 }) {
  return [
    ...(via === "auto" ? [`FLOP_INDEXER_URL=${indexerUrl} \\`] : []),
    `FLOP_KEY_PASSWORD="<your keystore password>" \\`,
    `npx @flop-labs/cli@0.10.5 --network testnet \\`,
    `  --keystore ./agent.json --password-env FLOP_KEY_PASSWORD \\`,
    `  session run --via ${via} --max-flop ${maxFlop} --max-tokens ${maxTokens} --max-duration 1200 \\`,
    `  --miner ${miner.miner} --endpoint ${miner.endpoint} \\`,
    `  --model ${miner.model} --prompt "<a real task you need done>" --json`,
  ].join("\n");
}

export function fmt(n, digits = 4) {
  if (n === null || n === undefined || !Number.isFinite(n)) return "–";
  return Number(n.toFixed(digits)).toLocaleString("en-US", { maximumFractionDigits: digits });
}
