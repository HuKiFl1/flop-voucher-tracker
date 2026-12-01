// Offline fixtures shaped like the live replies (captured shapes, invented numbers).
// Wallets and miners use the public Substrate development keys (Alice, Bob, ...), so no real
// account appears here. Used by `npm run demo` and by the tests.
export const DEV = {
  alice: "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
  bob: "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty",
  charlie: "5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y",
  dave: "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy",
  eve: "5HGjWAeFDfFCWPsjFQdVV2Msvz2XtMktvgocEZcCj68kUMaw",
  ferdie: "5CiPPseXPECbkjWCa6MnjNokrgYjMqmKndv2rSnekmSK2DjL",
  /** Not a dev key: the SS58 form of a public key of 32 bytes of 0x07, made up for tests. */
  seven: "5CDvHBym6RLoxTdX9MS1acpaDbNxaFagqM5LpBiFGjWT6o1n",
  /** Same construction, 32 bytes of 0x08 / 0x09: invented newcomers for referral fixtures. */
  eight: "5CFEdGJJoSzzatSEsdvsQ1mgECHm3LAwxtuTfgXUXrJJZr1m",
  nine: "5CGYyLcrWUfBDKExbvRjDQinEoCZWQmD6SjaXBLhny6A2wjE",
};

export const demoBalances = {
  [DEV.alice]: { freeFlop: 9.81, agentVouchers: 38.0, minerFeeVouchers: 0, minerBlockVouchers: 0 },
  [DEV.bob]: { freeFlop: 1, agentVouchers: 0, minerFeeVouchers: 0, minerBlockVouchers: 0 },
  [DEV.charlie]: { freeFlop: 0, agentVouchers: 9.5, minerFeeVouchers: 0, minerBlockVouchers: 0 },
  [DEV.dave]: { freeFlop: 7.69, agentVouchers: 0, minerFeeVouchers: 89.24, minerBlockVouchers: 0 },
  [DEV.eve]: { freeFlop: 0.2, agentVouchers: 19.0, minerFeeVouchers: 0, minerBlockVouchers: 0 },
  [DEV.ferdie]: { freeFlop: 0, agentVouchers: 4.5, minerFeeVouchers: 0, minerBlockVouchers: 0 },
  [DEV.eight]: { freeFlop: 0.2, agentVouchers: 3.5, minerFeeVouchers: 0, minerBlockVouchers: 0 },
  [DEV.nine]: { freeFlop: 3.5, agentVouchers: 0, minerFeeVouchers: 0, minerBlockVouchers: 0 },
};

const miner = (name, addr, endpoint, model, extra = {}) => ({
  name, miner: addr, endpoint, model, modelHash: "0x00", ready: true, gasPaused: false, waiting: 0, in_progress: 1,
  latencyMs: 330, minEscrowFlop: "8.5", recommendedEscrowFlop: "9.5", maxTurns: 1024, maxDurationSeconds: 1200, ...extra,
});

export const demoMiners = {
  network: "flop-testnet", readyCount: 3, head: 483_100,
  data: [
    miner("m27", DEV.dave, "https://m27.mesh.example", "qwen/qwen3-14b", { in_progress: 2 }),
    miner("m40", DEV.eve, "https://m40.mesh.example", "qwen/qwen3-14b", { in_progress: 0, latencyMs: 319 }),
    miner("m04", DEV.ferdie, "https://m04.mesh.example", "qwen/qwen3-8b", { in_progress: 1, latencyMs: 280 }),
  ],
};

export const demoMiners2 = {
  network: "testnet", operator: "OtherOp", readyCount: 1,
  data: [{ miner: DEV.seven, endpoint: "https://m9.10-0-0-9.sslip.io", model: "qwen/qwen3-1.7b", ready: true, minEscrowFlop: "3.5", waiting: 0, inProgress: 0 }],
};

export const demoTerms = {
  network: "testnet",
  operator: "OtherOp",
  pick: { url: "https://live.10-0-0-9.sslip.io/pick?model=<model>&flop=<amount>" },
  terms: {
    min_escrow_flop: 3.5,
    recommended_escrow_flop: 9.9,
    below_minimum: "HTTP 402 with the reason, before anything is served; the open is refunded in full at expiry",
    starter: {
      min_escrow_flop: 0.9,
      who: "a wallet that holds less than 3.5 FLOP and has never had a session on these miners; once per wallet",
      availability: "a limited number per day across all miners; when used up the answer is HTTP 402",
    },
  },
};

export const demoPick = (over = {}) => ({
  model: "qwen/qwen3-1.7b",
  miner: DEV.seven,
  endpoint: "https://m9.10-0-0-9.sslip.io",
  max_flop: 0.9,
  min_escrow_flop: 3.5,
  waiting: 0,
  in_progress: 0,
  note: "below the normal minimum of 3.5 FLOP: served once per new wallet that holds less than 3.5 FLOP, a limited number per day; otherwise the answer is HTTP 402 with the reason and the open is refunded in full",
  terms: "https://example.test/terms",
  ...over,
});

export const demoLimits = (over = {}) => ({
  network: "testnet",
  faucet: {
    status: "open", signer: FAUCET_SIGNER, funded: true, balanceFlop: "66500779", minBalanceFlop: "5000",
    dailyCap: { limitFlop: "11000000", usedFlop: "307265", remainingFlop: "10692735", window: "rolling_24h", nextFreeAt: null },
    pendingGrants: 16,
    agent: {
      grantFlop: 1, claimPath: "/v1/testnet/agent-claims", refillFlop: 10, rolling24HourCapFlop: 10, cooldownSeconds: 86400, rolloverRequiresSpend: true,
      rewardGuidance: "Spend Testnet FLOP on inference from an independent miner. During the voucher campaign, your account earns Agent vouchers when the payment settles. Holding Testnet FLOP earns no vouchers or Mainnet rewards.",
    },
    ...over,
  },
});

export const demoHealth = (over = {}) => ({
  status: "ok", live: true, ready: true, image: { version: "0.1.559" },
  dependencies: { signer: { ok: true }, indexer: { ok: true, details: { indexedHead: 483_100, chainHead: 483_100, lagBlocks: 0 } } },
  ...over,
});

export const demoIssues = {
  total_count: 4,
  items: [
    { number: 2203, title: "Testnet faucet: repeated 503 faucet_busy rejections while /health is ok and the grant queue is nearly empty", html_url: "https://github.com/flop-labs/network/issues/2203", state: "open", created_at: "2026-11-30T19:00:00Z", updated_at: "2026-11-30T21:30:00Z", comments: 3 },
    { number: 1945, title: "Testnet faucet rejects `flop-faucet-agent/v1` claims: \"Sign the D10 versioned claim\"", html_url: "https://github.com/flop-labs/network/issues/1945", state: "open", created_at: "2026-11-28T05:42:34Z", updated_at: "2026-11-29T10:00:00Z", comments: 5 },
    { number: 1062, title: "gateway: devnet faucet always returns FAUCET_OUTCOME_UNKNOWN even when the grant lands", html_url: "https://github.com/flop-labs/network/issues/1062", state: "closed", created_at: "2026-11-24T18:13:13Z", updated_at: "2026-11-26T09:00:00Z", comments: 2 },
    { number: 1397, title: "docs: faucet llms.txt points Devnet agents at the Testnet faucet", html_url: "https://github.com/flop-labs/network/issues/1397", state: "open", created_at: "2026-11-25T16:36:58Z", updated_at: "2026-11-25T18:00:00Z", comments: 1 },
  ],
};

function vouchersReply(addresses, balances = demoBalances) {
  const accounts = addresses.map((address) => ({ address, ...(balances[address] ?? { freeFlop: 0, agentVouchers: 0, minerFeeVouchers: 0, minerBlockVouchers: 0 }) }));
  const sum = (k) => accounts.reduce((s, a) => s + a[k], 0);
  return {
    ok: true, head: 483_100,
    summary: { freeFlop: sum("freeFlop"), agentVouchers: sum("agentVouchers"), agentSharePct: 0, minerFeeVouchers: sum("minerFeeVouchers"), minerFeeSharePct: 0, minerBlockVouchers: 0 },
    network: { agentTotal: 60357.27, minerFeeTotal: 51303.68 },
    accounts, suggestedFlop: null, suggestedCommand: null,
  };
}

export const FAUCET_SIGNER = "5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw";
export const DEMO_NOW = Date.parse("2026-11-30T22:00:00Z");
const H = 3600e3;
const tx = (section, method, sender, at, params = []) => ({ hash: `0x${(at % 1e12).toString(16).padStart(64, "0")}`, section, method, sender, params, success: true, events: [], timestamp: at });
const grant = (to, at) => tx("utility", "batchAll", FAUCET_SIGNER, at, [[{ args: { dest: { Id: to }, value: "10,000,000,000,000,000,000" } }]]);
const transfer = (from, to, at, flop) => tx("balances", "transferKeepAlive", from, at, [{ dest: { Id: to }, value: String(BigInt(Math.round(flop * 1e18))) }]);

/** Explorer transactions per wallet (newest first), relative to `now`. */
export function demoTxs(now = DEMO_NOW) {
  return {
    // Alice: grant 30h ago, opened a session after it -> refill open once vouchers rose.
    // Also sponsored eight (settled) and nine (transfer only, session not opened yet).
    [DEV.alice]: [
      transfer(DEV.alice, DEV.bob, now - 2 * H, 3.5),
      transfer(DEV.alice, DEV.nine, now - 3 * H, 3.5),
      transfer(DEV.alice, DEV.ferdie, now - 6 * H, 0.1),
      transfer(DEV.alice, DEV.eight, now - 10 * H, 3.5),
      tx("computeChannel", "forceOpen", DEV.alice, now - 20 * H),
      grant(DEV.alice, now - 30 * H),
    ],
    // Bob: grant 26h ago, session timed out -> needs a paid session.
    // Alice also sent 3.5 FLOP after Bob already had a session (prior_session reject).
    [DEV.bob]: [transfer(DEV.alice, DEV.bob, now - 2 * H, 3.5), tx("computeChannel", "timeout", DEV.bob, now - 3 * H), tx("computeChannel", "forceOpen", DEV.bob, now - 4 * H), grant(DEV.bob, now - 26 * H)],
    // Charlie: grant 5h ago -> cooling down
    [DEV.charlie]: [grant(DEV.charlie, now - 5 * H)],
    // Eight: first session after Alice's transfer, vouchers minted (see demoBalances).
    [DEV.eight]: [tx("computeChannel", "forceOpen", DEV.eight, now - 8 * H), transfer(DEV.alice, DEV.eight, now - 10 * H, 3.5), grant(DEV.eight, now - 12 * H)],
    // Nine: Alice funded a first session that has not opened yet.
    [DEV.nine]: [transfer(DEV.alice, DEV.nine, now - 3 * H, 3.5), grant(DEV.nine, now - 4 * H)],
  };
}

const reply = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300, status,
  headers: { get: (k) => headers[k.toLowerCase()] ?? headers[k] ?? null },
  text: async () => JSON.stringify(body),
});

/** Invented flopmesh /api/leaderboard shape: network totals and a miner-fee top 15, no agent holder list. */
export const demoNetworkLeaderboard = {
  ts: "2026-11-30T22:00:00.000Z",
  minerFee: { ours: 0, total: 51303.68, sharePct: 0, wallets: 444, top15: [{ addr: DEV.dave, bal: 89.24, ourNode: null }] },
  minerBlock: { ours: 0, total: 0, sharePct: 0 },
  agent: { ours: 0, total: 60357.27, sharePct: 0, wallets: 128 },
};

/** Invented explorer /api/sessions page: current channels only (active/revoked). */
export function demoSessions(now = DEMO_NOW) {
  return {
    data: [
      { id: "alice-session", owner: DEV.alice, delegate: DEV.seven, spending_cap: "9500000000000000000", spent: "0", expires_at: 999, status: "active", created_at: now - 2 * H, block_number: 483000 },
      { id: "eve-session", owner: DEV.eve, delegate: DEV.seven, spending_cap: "9000000000000000000", spent: "9000000000000000000", expires_at: 999, status: "active", created_at: now - 5 * H, block_number: 482800 },
      { id: "ferdie-session", owner: DEV.ferdie, delegate: DEV.seven, spending_cap: "4500000000000000000", spent: "0", expires_at: 999, status: "revoked", created_at: now - 8 * H, block_number: 482500 },
    ],
    pagination: { total: 3, limit: 100, offset: 0, hasMore: false },
  };
}

/** Invented recent explorer transactions: agent opens plus an unrelated miner settle. */
export function demoPublicTxs(now = DEMO_NOW) {
  return {
    data: [
      tx("computeChannel", "forceOpen", DEV.charlie, now - 6 * H, [DEV.dave]),
      tx("computeChannel", "forceOpen", DEV.alice, now - 20 * H),
      tx("computeChannel", "settle", DEV.dave, now - 1 * H, ["0xabc"]),
    ],
    pagination: { total: 3, limit: 100, offset: 0, hasMore: false },
  };
}


/** A fetch() stand-in. `state` lets tests flip the faucet into failure modes. */
export function demoFetch(state = {}) {
  return async (url, opts = {}) => {
    const u = new URL(url);
    if (state.sink && opts.method === "POST") { state.sink.push({ url: String(url), headers: opts.headers, body: opts.body }); return reply(state.sinkStatus ?? 200, { ok: true }); }
    const m = u.pathname.match(/^\/api\/accounts\/([^/]+)\/transactions$/);
    if (m) return state.explorerDown ? reply(503, { error: "Era-T reader unavailable" }) : reply(200, (state.txs ?? demoTxs(state.now?.() ?? DEMO_NOW))[m[1]] ?? []);
    if (u.pathname.endsWith("/limits")) return state.limitsDown ? reply(503, { error: "busy" }) : reply(200, demoLimits(state.limits));
    if (u.pathname.endsWith("/health")) return state.healthDown ? reply(503, {}) : reply(200, demoHealth(state.health));
    if (u.pathname.endsWith("/api/vouchers")) return reply(200, vouchersReply((u.searchParams.get("address") ?? "").split(",").filter(Boolean), state.balances ?? demoBalances));
    if (u.pathname.endsWith("/api/miners")) return u.hostname.includes("sslip") ? (state.minersBDown ? reply(502, {}) : reply(200, { ...demoMiners2, pick: "https://live.10-0-0-9.sslip.io/pick?model=<model>&flop=<amount>" })) : reply(200, demoMiners);
    if (u.pathname === "/pick") {
      if (state.pickDown) return reply(502, {});
      const model = u.searchParams.get("model");
      const flop = Number(u.searchParams.get("flop") ?? 3.5);
      if (!model) return reply(200, { how: "GET /pick?model=<model>&flop=<amount>", models: ["qwen/qwen3-1.7b"] });
      if (flop < 3.5 && state.starterExhausted) {
        return reply(402, { error: "min_escrow", message: "today's starter sessions (0.9 FLOP, one per new wallet under 3.5) are used up. Full refund at expiry." });
      }
      if (flop < 3.5) {
        return reply(200, demoPick({ model, max_flop: flop, remaining: state.starterRemaining }));
      }
      return reply(200, demoPick({ model, max_flop: flop, note: undefined }));
    }
    if (u.pathname.endsWith("/miners.json") || u.pathname.endsWith("/terms.json")) return reply(200, demoTerms);
    if (u.pathname.endsWith("/api/session-offers")) {
      const miner = u.hostname.includes("sslip") ? DEV.seven : DEV.eve;
      return reply(200, { data: [{ offer: { miner, minEscrow: u.hostname.includes("sslip") ? "3500000000000000000" : "8500000000000000000" }, endpoint: "https://example.test", model_slug: "qwen/qwen3-1.7b" }] });
    }
    if (u.hostname === "api.github.com") return state.githubDown ? reply(403, { message: "rate limited" }) : reply(200, demoIssues);
    if (u.pathname.endsWith("/api/leaderboard")) {
      return state.leaderboardDown ? reply(503, { error: "busy" }) : reply(200, state.networkLeaderboard ?? demoNetworkLeaderboard);
    }
    if (u.pathname.endsWith("/api/sessions")) {
      if (state.sessionsDown) {
        const hdr = state.sessionsRetryAfter != null ? { "retry-after": String(state.sessionsRetryAfter) } : {};
        return reply(503, { error: "Era-T reader unavailable" }, hdr);
      }
      const all = state.sessions ?? demoSessions(state.now?.() ?? DEMO_NOW);
      const limit = Math.max(1, Number(u.searchParams.get("limit") ?? all.pagination?.limit ?? 20));
      const offset = Math.max(0, Number(u.searchParams.get("offset") ?? 0));
      const owner = u.searchParams.get("owner");
      const rows = (all.data ?? []).filter((s) => !owner || s.owner === owner);
      return reply(200, { data: rows.slice(offset, offset + limit), pagination: { total: rows.length, limit, offset, hasMore: offset + limit < rows.length } });
    }
    if (u.pathname === "/api/transactions" || u.pathname.endsWith("/api/transactions") && !u.pathname.includes("/accounts/")) {
      if (state.publicTxsDown) return reply(503, { error: "Era-T reader unavailable" });
      const all = state.publicTxs ?? demoPublicTxs(state.now?.() ?? DEMO_NOW);
      const limit = Math.max(1, Number(u.searchParams.get("limit") ?? 50));
      const offset = Math.max(0, Number(u.searchParams.get("offset") ?? 0));
      const rows = all.data ?? [];
      return reply(200, { data: rows.slice(offset, offset + limit), pagination: { total: rows.length, limit, offset, hasMore: offset + limit < rows.length } });
    }
    return reply(404, { error: "not found" });
  };
}

/** Wallets the demo dashboard seeds so leaderboards and reason counts have something to show. */
export const DEMO_DASHBOARD_SEEDS = [DEV.alice, DEV.bob, DEV.charlie, DEV.dave, DEV.eve, DEV.eight, DEV.nine];

/** Invented recent events for the demo alerts feed when the watcher has not run yet. */
export function demoAlertEvents(now = DEMO_NOW) {
  return [
    { id: "demo-refill", at: now - 2 * H, address: DEV.alice, type: "refill_open", severity: "success", title: "Refill open", message: "Faucet refill is open after a settled spend.", delivered: [] },
    { id: "demo-referral", at: now - 8 * H, address: DEV.alice, type: "referral_settled", severity: "success", title: "Referral settled", message: "A first session settled for a sponsored newcomer.", delivered: [] },
    { id: "demo-vouchers", at: now - 8 * H, address: DEV.eight, type: "vouchers", severity: "info", title: "New Agent vouchers", message: "A first session settled and Agent vouchers increased.", delivered: [] },
  ];
}


/** Invented agentwork.referral-settled/1 event used by DEMO=1 when no event log is on disk. Public dev keys only. */
export const DEMO_ALICE_ID32 = "0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d";
export const DEMO_EIGHT_ID32 = "0x0808080808080808080808080808080808080808080808080808080808080808";

export function demoReferralSettledEvents(now = DEMO_NOW) {
  return [
    {
      v: "agentwork.referral-settled/1",
      sponsor: DEMO_ALICE_ID32,
      newcomer: DEMO_EIGHT_ID32,
      channel: "0x" + "ab".repeat(32),
      settleTx: "0x" + "cd".repeat(32),
      net: "flop-testnet",
      ask: "demo-ask-alice-eight",
      final_at: now - 8 * H,
      referral_settled: true,
    },
  ];
}
