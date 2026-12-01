export type Tone = "neutral" | "success" | "info" | "warning" | "danger";
export interface Miner { name: string; miner: string; endpoint: string; model: string; ready: boolean; gasPaused: boolean; waiting: number; inProgress: number; latencyMs: number | null; minEscrowFlop: number | null; recommendedEscrowFlop: number | null; operator: string; source: string | null; starterMaxFlop: number | null }
export interface Nudge { kind: "spend" | "starter" | "below_min" | "no_miner" | "claim" | "is_miner"; tone: Tone; title: string; message: string; miner?: Miner; maxFlop?: number; estimatedVouchers?: number; command?: string; lowestMinEscrowFlop?: number }
export interface Account { address: string; freeFlop: number; agentVouchers: number; minerFeeVouchers: number; minerBlockVouchers: number; agentSharePct: number; explorer: string; nudge: Nudge }
export interface Report { number: number; title: string; url: string; state: string; createdAt: string; updatedAt: string; comments: number; network: string; ageHours: number | null }
export interface Change { at: number; state: string; pendingGrants: number | null; usedPct: number | null; reasons: string[] }
export interface Overview {
  generatedAt: string;
  demo: boolean;
  firstEligibleBlock: number;
  sources: { faucet: string; vouchers: string; miners: string[]; issues: string };
  addresses: { valid: string[]; invalid: { address: string; reason: string }[] };
  vouchers: { ok: boolean; error: string | null; head: number | null; summary: { agentVouchers: number; freeFlop: number; agentSharePct: number } | null; network: { agentTotal: number; minerFeeTotal: number } | null; accounts: Account[] };
  faucet: {
    state: "open" | "degraded" | "closed" | "unreachable"; reasons: string[];
    agent: { firstGrantFlop: number; refillFlop: number; rolling24hCapFlop: number; cooldownSeconds: number; rolloverRequiresSpend: boolean; claimPath: string | null } | null;
    dailyCap: { limitFlop: number; usedFlop: number; remainingFlop: number; usedPct: number } | null;
    pendingGrants: number | null; balanceFlop: number | null; indexer: { indexedHead: number | null; chainHead: number | null; lagBlocks: number } | null;
    version: string | null; rewardGuidance: string | null; uptime24hPct: number | null; changes: Change[]; samples: number;
  };
  miners: { list: Miner[]; concentration: { readyCount: number; singleOperator: boolean; operators: { operator: string; miners: number; sharePct: number }[] } };
  reports: { ok: boolean; reports: Report[] };
  idleFlop: number;
}

export interface Refill { state: "no_grant" | "cooldown" | "open" | "awaiting_settlement" | "needs_spend"; label?: string; opensAt: number | null; cooldownLeftMs: number | null; spend: "none" | "settled" | "refunded" | "pending"; needsSpend: boolean; lastGrantAt?: number; lastGrantTx?: string | null }
export interface AlertWallet { address: string; watched: boolean; preview?: boolean; agentVouchers: number; freeFlop: number; lastGrantAt: number | null; refill: Refill; explorerOk?: boolean }
export interface AlertEvent { id: string; at: number; address: string; type: string; severity: "success" | "info" | "warning" | "danger"; title: string; message: string; delivered: { kind: string; ok: boolean }[] }
export interface AlertsFeed { generatedAt: string; watching: string[]; pollMs: number; outputs: { kind: string; target: string | null }[]; wallets: AlertWallet[]; events: AlertEvent[] }

export interface LeaderboardRow {
  rank: number; rankDelta: number | null; address: string; explorer: string;
  agentVouchers: number; agentVouchersDelta: number; agentSharePct: number;
  minerFeeVouchers: number; freeFlop: number;
  settledSessions: number; settledSessionsDelta: number;
  referralsSettled: number; referralsSettledDelta: number; openSessions: number;
  lastActivityAt: number | null; sources: string[]; movement: "up" | "down" | "steady" | "new";
}
export interface LeaderboardFeed {
  generatedAt: string; demo: boolean; firstEligibleBlock: number;
  network: { ok: boolean; asOf?: string | null; agentVouchers?: number; agentWallets?: number | null; minerFeeVouchers?: number; minerFeeWallets?: number | null; minerTop15?: number; source: string; error?: string };
  coverage: { listed: number; optIn: number; public: number; networkAgentWallets: number | null; capped: boolean; maxWallets: number };
  movementWindow: { from: string | null; to: string };
  limits: { notes: string[]; voucherBatch: number; sessionLimit: number; sessionPages: number; txLimit: number; txPages: number; cacheMs: number };
  warnings: string[];
  rows: LeaderboardRow[];
  sources: { vouchers: string; networkLeaderboard: string; explorer: string; sessions: string; transactions: string };
  head: number | null;
}

export type SlotStatus = "advertised" | "open" | "exhausted" | "busy" | "unreachable" | "unsupported";
export interface StarterSlot {
  name: string;
  miner: string;
  endpoint: string;
  model: string | null;
  operator: string | null;
  source: string | null;
  ready: boolean;
  waiting: number;
  inProgress: number;
  latencyMs: number | null;
  minEscrowFlop: number | null;
  offerMinEscrowFlop: number | null;
  recommendedEscrowFlop: number | null;
  starterMaxFlop: number;
  walletMaxFlop: number;
  status: SlotStatus;
  remainingCapacity: number | null;
  capacityPublished: boolean;
  recommended: boolean;
  note: string | null;
  who: string | null;
  availability: string | null;
  termsUrl: string | null;
}
export interface StarterChoice {
  miner: string | null;
  address?: string;
  endpoint?: string;
  model?: string;
  operator?: string;
  maxFlop?: number;
  command?: string;
  warning?: string | null;
  reason?: string;
  message?: string;
}
export interface StarterSlotsFeed {
  generatedAt: string;
  readOnly: boolean;
  notes: string[];
  summary: { sources: number; operators: string[]; models: string[]; listed: number; advertised: number; ready: number; exhausted: number; remainingCapacity: number | null; capacityPublished: boolean };
  slots: StarterSlot[];
  eligibility: { ok: boolean; reason: string; message?: string } | null;
  choice: StarterChoice | null;
  accounts: { address: string; freeFlop: number; agentVouchers: number; choice: StarterChoice }[];
}


export interface ReferralStep { n: number; title: string; body: string }
export interface ReferralPair {
  sponsor: string; newcomer: string; state: string; reason: string | null; source: string | null;
  selfReferral?: boolean; channel_id?: string | null; settle_tx?: string | null;
  transfer?: { at: number; hash: string | null; from: string; to: string; amountFlop: number | null } | null;
}
export interface ReferralLink { ok: boolean; error?: string; sponsor: string | null; link?: string; origin?: string; steps?: ReferralStep[]; readOnly?: boolean }
export interface ReferralsFeed {
  generatedAt: string; demo: boolean; readOnly: boolean; windowMs: number; minTransferFlop: number;
  origin: string; limits: string[]; claimShape: Record<string, string>;
  claims: { loaded: number; invalid: number };
  sponsor?: string; link?: string | null; steps?: ReferralStep[];
  pairs: ReferralPair[];
  bySponsor: Record<string, { address: string; referralsSettled: number; pending: number; rejected: number; claimedUnverified: number; newcomers: string[] }>;
}

export interface DashboardPoint { key: string; label: string; axisLabel?: string; values: Record<string, number | undefined> }
export interface DashboardBar { key: string; label: string; axisLabel?: string; value: number }
export interface DashboardReason { reason: string; label: string; count: number }
export interface DashboardEarner { rank: number; address: string; explorer: string | null; agentVouchers: number; referralsSettled: number; settledSessions: number; movement: string }
export interface DashboardSponsor { rank: number; address: string; referralsSettled: number; pending: number; rejected: number; claimedUnverified: number; newcomers: string[] }
export interface DashboardMiner {
  name: string | null; miner: string; operator: string | null; model: string | null;
  ready: boolean; minEscrowFlop: number | null; starterMaxFlop: number | null; slotStatus: string | null; waiting: number;
}
export interface DashboardFeed {
  generatedAt: string;
  demo: boolean;
  readOnly: boolean;
  keyless: boolean;
  window: { days: number; from: string; to: string };
  note: string | null;
  limits: string[];
  addresses: { valid: string[]; invalid: { address: string; reason: string }[] };
  vouchers: {
    networkTotal: number; earnedInWindow: number; agentWallets: number | null;
    series: DashboardPoint[]; daily: DashboardBar[]; sparkline: number[]; sparklineLabels: string[];
    topEarners: DashboardEarner[];
  };
  referrals: {
    settled: number; pending: number; rejected: number; claimedUnverified: number;
    reasons: DashboardReason[]; series: DashboardPoint[]; daily: DashboardBar[];
    period: string; topSponsors: DashboardSponsor[];
  };
  miners: {
    ready: number; listed: number; operators: number;
    slotsAdvertised: number; slotsReady: number; slotsExhausted: number;
    lowestMinEscrowFlop: number | null; list: DashboardMiner[];
  };
  faucet: {
    state: string; reasons: string[];
    dailyCap: { limitFlop: number; usedFlop: number; remainingFlop: number; usedPct: number } | null;
    pendingGrants: number | null;
    agent: { firstGrantFlop?: number; refillFlop?: number; rolling24hCapFlop?: number; cooldownSeconds?: number; rolloverRequiresSpend?: boolean; claimPath?: string | null } | null;
  } | null;
  wallet: { address: string; agentVouchers: number; freeFlop: number; lastGrantAt: number | null; refill: Refill } | null;
  alerts: { events: AlertEvent[] };
  cta: { href: string; label: string };
}
