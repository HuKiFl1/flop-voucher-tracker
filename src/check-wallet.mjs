// Pure next-step helper and the assembled check_wallet payload.
// Read-only: recommends an action the caller can take with their own tooling.
// This module never signs, claims, opens a session, or handles a key.

/**
 * Picks one recommended next action from refill state plus the existing spend nudge.
 * Action names: claim_first, claim_refill, needs_spend, starter, spend, below_min,
 * wait_settlement, wait_cooldown, no_miner, is_miner, unknown.
 */
export function nextStep({ nudge = null, refill = null, faucet = null } = {}) {
  const state = refill?.state ?? null;
  const kind = nudge?.kind ?? null;
  const refillFlop = faucet?.agent?.refillFlop ?? 10;
  const firstGrant = faucet?.agent?.firstGrantFlop ?? 1;
  const extra = {};
  if (nudge?.miner) extra.miner = nudge.miner;
  if (nudge?.maxFlop != null) extra.maxFlop = nudge.maxFlop;
  if (refill?.opensAt != null) extra.opensAt = refill.opensAt;
  if (refill?.cooldownLeftMs != null) extra.cooldownLeftMs = refill.cooldownLeftMs;

  if (state === "awaiting_settlement") {
    return {
      action: "wait_settlement",
      message: refill?.label
        ?? "A session is open and has not settled yet. Wait for it to settle (or time out). This tool cannot settle it.",
      ...extra,
    };
  }
  if (state === "needs_spend") {
    if (kind === "starter") {
      return { action: "starter", message: nudge.message, ...extra };
    }
    if (kind === "spend") {
      return { action: "spend", message: nudge.message, ...extra };
    }
    if (kind === "below_min") {
      return { action: "below_min", message: nudge.message, ...extra };
    }
    if (kind === "no_miner") {
      return { action: "no_miner", message: nudge.message, ...extra };
    }
    return {
      action: "needs_spend",
      message: refill?.label
        ?? "The cooldown is over, but the last grant still needs a settled spend before the refill can open. This tool will not open a session.",
      ...extra,
    };
  }
  if (state === "open") {
    return {
      action: "claim_refill",
      message: `The ${refillFlop} FLOP refill is open. Claim it with the official faucet; this tool will not claim.`,
      ...extra,
    };
  }
  if (state === "no_grant") {
    const message = kind === "claim" && nudge?.message
      ? nudge.message
      : `No faucet grant seen on this wallet. Claim the first ${firstGrant} FLOP grant with the official faucet; this tool will not claim.`;
    return { action: "claim_first", message, ...extra };
  }
  if (state === "cooldown") {
    if (kind === "spend" || kind === "starter" || kind === "below_min") {
      return {
        action: kind,
        message: `${nudge.message} The next refill opens after the cooldown, once a settled spend counts.`,
        ...extra,
      };
    }
    return {
      action: "wait_cooldown",
      message: refill?.label ?? "Waiting on the 24h refill cooldown.",
      ...extra,
    };
  }
  if (kind === "is_miner") return { action: "is_miner", message: nudge.message, ...extra };
  if (nudge?.message) return { action: kind ?? "nudge", message: nudge.message, ...extra };
  return { action: "unknown", message: "Not enough public data to recommend a next step." };
}

/**
 * Assembles the check_wallet payload from already-fetched overview, refill and sponsored views.
 * `sponsored` must already be fail-closed (available: false and empty lists when the log is missing).
 */
export function presentCheckWallet({ address, overview, refill, sponsored, generatedAt } = {}) {
  const acct = overview?.vouchers?.accounts?.find((a) => a.address === address)
    ?? overview?.vouchers?.accounts?.[0]
    ?? null;
  const refillView = refill?.refill ?? refill ?? null;
  const faucet = overview?.faucet ?? null;
  const nudge = acct?.nudge ?? null;
  return {
    address,
    readOnly: true,
    generatedAt: generatedAt ?? overview?.generatedAt ?? null,
    ok: overview?.vouchers?.ok === true,
    error: overview?.vouchers?.error ?? null,
    account: acct ? {
      address: acct.address,
      freeFlop: acct.freeFlop,
      agentVouchers: acct.agentVouchers,
      minerFeeVouchers: acct.minerFeeVouchers,
      minerBlockVouchers: acct.minerBlockVouchers,
      agentSharePct: acct.agentSharePct,
    } : null,
    faucet: faucet ? { state: faucet.state, reasons: faucet.reasons, agent: faucet.agent } : null,
    refill: refillView,
    nudge: nudge ? { kind: nudge.kind, message: nudge.message, maxFlop: nudge.maxFlop, miner: nudge.miner?.name ?? nudge.miner ?? null } : null,
    nextStep: nextStep({ nudge, refill: refillView, faucet }),
    sponsored: sponsored ?? { available: false, reason: "no event log", asSponsor: [], asNewcomer: [], events: [] },
  };
}
