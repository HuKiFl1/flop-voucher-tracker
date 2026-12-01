import { Badge } from "@arc/badge/badge";
import { SortableDataTable, type DataColumn } from "@arc/sortable-data-table/sortable-data-table";
import { Alert } from "@arc/alert/alert";
import { EmptyState } from "@arc/empty-state/empty-state";
import { Progress } from "@arc/progress/progress";
import { UsageMeter } from "@arc/usage-meter/usage-meter";
import { Timeline, type TimelineEvent } from "@arc/timeline/timeline";
import { LineChart } from "@arc/line-chart/line-chart";
import { BarChart } from "@arc/bar-chart/bar-chart";
import { Sparkline } from "@arc/sparkline/sparkline";
import { Tooltip } from "@arc/tooltip/tooltip";
import type { DashboardEarner, DashboardFeed, DashboardMiner, DashboardSponsor, Tone } from "./types";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-6)}`;
const n = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? "–" : v.toLocaleString("en-US", { maximumFractionDigits: d }));

const stateTone: Record<string, Tone> = { open: "success", degraded: "warning", closed: "danger", unreachable: "danger" };
const refillTone: Record<string, Tone> = { open: "success", cooldown: "info", awaiting_settlement: "warning", needs_spend: "warning", no_grant: "neutral" };
const refillText: Record<string, string> = { open: "Refill open", cooldown: "Cooling down", awaiting_settlement: "Waiting on settlement", needs_spend: "Needs a paid session", no_grant: "No grant seen" };
const reasonTone: Record<string, Tone> = { self: "danger", mutual_funding: "danger", shared_funder: "danger", prior_session: "warning", dust: "neutral" };

function countdown(opensAt: number | null | undefined, now: number): string {
  if (!opensAt) return "–";
  const ms = opensAt - now;
  if (ms <= 0) return "cooldown over";
  const h = Math.floor(ms / 36e5);
  const m = Math.floor((ms % 36e5) / 6e4);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h >= 1) return `${h}h ${m}m`;
  return `${Math.max(1, Math.ceil(ms / 6e4))}m`;
}

function firstSessionHref(): string {
  const q = new URLSearchParams();
  const ref = new URLSearchParams(location.search).get("ref");
  if (ref) q.set("ref", ref);
  q.set("tab", "first-session");
  return `/?${q.toString()}`;
}

export function Dashboard({ data, now, onFirstSession }: { data: DashboardFeed; now: number; onFirstSession: () => void }) {
  const href = firstSessionHref();
  const earners = data.vouchers.topEarners as (DashboardEarner & Record<string, unknown>)[];
  const earnerCols: DataColumn<(typeof earners)[number]>[] = [
    { key: "rank", label: "#", numeric: true, sortable: true, render: (v) => String(v) },
    { key: "address", label: "Wallet", render: (_, r) => <span className="mono">{r.explorer ? <a href={r.explorer}>{short(r.address)}</a> : short(r.address)}</span> },
    { key: "agentVouchers", label: "Agent vouchers", numeric: true, sortable: true, render: (v) => n(v as number, 2) },
    { key: "referralsSettled", label: "Referrals settled", numeric: true, sortable: true, render: (v) => n(v as number, 0) },
  ];
  const sponsors = data.referrals.topSponsors as (DashboardSponsor & Record<string, unknown>)[];
  const sponsorCols: DataColumn<(typeof sponsors)[number]>[] = [
    { key: "rank", label: "#", numeric: true, sortable: true, render: (v) => String(v) },
    { key: "address", label: "Sponsor", render: (_, r) => <span className="mono">{short(r.address)}</span> },
    { key: "referralsSettled", label: "Settled", numeric: true, sortable: true, render: (v) => n(v as number, 0) },
    { key: "pending", label: "Pending", numeric: true, sortable: true, render: (v) => n(v as number, 0) },
    { key: "rejected", label: "Rejected", numeric: true, sortable: true, render: (v) => n(v as number, 0) },
  ];
  const miners = data.miners.list as (DashboardMiner & Record<string, unknown>)[];
  const minerCols: DataColumn<(typeof miners)[number]>[] = [
    { key: "name", label: "Miner", render: (_, r) => r.name ?? short(r.miner) },
    { key: "ready", label: "Ready", sortable: true, render: (_, r) => <Badge tone={r.ready ? "success" : "warning"} dot>{r.ready ? "Ready" : "Not ready"}</Badge> },
    { key: "minEscrowFlop", label: "Min escrow", numeric: true, sortable: true, render: (v) => v == null ? "–" : `${n(v as number, 2)} FLOP` },
    { key: "starterMaxFlop", label: "Starter max", numeric: true, sortable: true, render: (v) => v == null ? "–" : `${n(v as number, 2)} FLOP` },
    { key: "slotStatus", label: "Starter slot", sortable: true, render: (v) => v ? <Badge tone={v === "exhausted" ? "warning" : "info"}>{String(v)}</Badge> : "–" },
    { key: "waiting", label: "Waiting", numeric: true, sortable: true, render: (v) => n(v as number, 0) },
  ];

  const events: TimelineEvent[] = data.alerts.events.map((e) => ({
    id: e.id,
    at: e.at,
    actor: short(e.address),
    title: e.title.charAt(0).toLowerCase() + e.title.slice(1),
    meta: e.message,
    tone: e.severity === "success" ? "success" : e.severity === "warning" || e.severity === "danger" ? "danger" : "neutral",
  }));

  const w = data.wallet;
  const cd = w && w.refill.state === "cooldown" && w.refill.opensAt && w.lastGrantAt
    ? Math.min(100, ((now - w.lastGrantAt) / (w.refill.opensAt - w.lastGrantAt)) * 100)
    : null;

  return (
    <div className="stack dash">
      <section className="cta-banner" aria-label="Get your first voucher">
        <div>
          <h2>Get your first voucher</h2>
          <p className="muted">Claim the public agent faucet, open a first session on an independent miner or a starter slot, and settle. This page never connects a wallet.</p>
        </div>
        <a className="cta-link" href={href} onClick={(e) => { e.preventDefault(); onFirstSession(); }}>{data.cta.label}</a>
      </section>

      {data.note && <Alert tone="info" title="Series is just getting started">{data.note}</Alert>}

      <section className="metrics" aria-label="Network totals">
        <div className="stat-card spark-card">
          <p className="stat-label">Network Agent vouchers</p>
          <p className="stat-value">{n(data.vouchers.networkTotal, 0)}</p>
          <p className="muted small">{n(data.vouchers.earnedInWindow, 0)} earned in {data.window.days} days{data.vouchers.agentWallets != null ? ` · ${data.vouchers.agentWallets} wallets` : ""}</p>
          {data.vouchers.sparkline.length > 1 && (
            <Sparkline data={data.vouchers.sparkline} labels={data.vouchers.sparklineLabels} label="Agent vouchers over time" value={n(data.vouchers.networkTotal, 0)} change={`+${n(data.vouchers.earnedInWindow, 0)} in window`} tone="accent" />
          )}
        </div>
        <div className="stat-card">
          <p className="stat-label">Referrals settled</p>
          <p className="stat-value">{data.referrals.settled.toLocaleString("en-US")}</p>
          <p className="muted small">{data.referrals.pending} pending · {data.referrals.rejected} rejected</p>
        </div>
        <div className="stat-card">
          <p className="stat-label">Ready miners</p>
          <p className="stat-value">{data.miners.ready.toLocaleString("en-US")}</p>
          <p className="muted small">{data.miners.listed} listed · {data.miners.operators} operator{data.miners.operators === 1 ? "" : "s"} · min escrow {data.miners.lowestMinEscrowFlop == null ? "–" : `${n(data.miners.lowestMinEscrowFlop, 2)} FLOP`}</p>
        </div>
        <div className="stat-card">
          <p className="stat-label">Starter slots ready</p>
          <p className="stat-value">{data.miners.slotsReady.toLocaleString("en-US")}</p>
          <p className="muted small">{data.miners.slotsAdvertised} advertised · {data.miners.slotsExhausted} exhausted</p>
        </div>
      </section>

      <div className="grid2">
        <section className="panel" aria-label="Agent vouchers over time">
          <h3>Agent vouchers over time</h3>
          {data.vouchers.series.length ? (
            <LineChart
              data={data.vouchers.series}
              series={[{ key: "total", label: "Agent vouchers", area: true }]}
              label="Network Agent vouchers"
              height={220}
            />
          ) : (
            <EmptyState title="No voucher series yet" description="Totals will appear here once this tracker starts sampling the public network count." />
          )}
        </section>
        <section className="panel" aria-label="Top earners">
          <h3>Top earners</h3>
          {earners.length ? (
            <SortableDataTable rows={earners} columns={earnerCols} rowKey="address" caption="Top Agent-voucher earners" itemName={{ one: "wallet", other: "wallets" }} defaultSort={{ key: "rank", direction: "asc" }} />
          ) : (
            <EmptyState title="No earners listed yet" description="Opt in a wallet above, or wait until the explorer window shows public session owners." />
          )}
        </section>
      </div>

      <div className="grid2">
        <section className="panel" aria-label="Referrals settled over time">
          <h3>Referrals settled over time</h3>
          {data.referrals.daily.length ? (
            <BarChart data={data.referrals.daily} label="Referrals settled per day" period={data.referrals.period} valueLabel="Settled that day" averageLabel="Daily average" />
          ) : (
            <EmptyState title="No referral series yet" description="Daily settled counts appear once this tracker has sampled more than one point." />
          )}
          <div className="reason-row" aria-label="Referral status">
            <Badge tone="success" dot>Settled {data.referrals.settled}</Badge>
            <Badge tone="info" dot>Pending {data.referrals.pending}</Badge>
            <Badge tone="warning" dot>Rejected {data.referrals.rejected}</Badge>
            {data.referrals.claimedUnverified > 0 && <Badge tone="neutral">Unverified claims {data.referrals.claimedUnverified}</Badge>}
          </div>
          <div className="reason-row" aria-label="Rejection reasons">
            {data.referrals.reasons.length === 0 ? <p className="muted small">No rejected referrals in this snapshot.</p> : data.referrals.reasons.map((r) => (
              <Tooltip key={r.reason} content={r.reason === "dust" ? "Transfers under 0.5 FLOP are not attributed." : r.reason === "prior_session" ? "The newcomer already had a session before this transfer." : "Same address, mutual funding, or a shared first non-faucet funder."}>
                <Badge tone={reasonTone[r.reason] ?? "neutral"}>{r.label} {r.count}</Badge>
              </Tooltip>
            ))}
          </div>
        </section>
        <section className="panel" aria-label="Top sponsors">
          <h3>Top sponsors</h3>
          {sponsors.length ? (
            <SortableDataTable rows={sponsors} columns={sponsorCols} rowKey="address" caption="Top referral sponsors" itemName={{ one: "sponsor", other: "sponsors" }} defaultSort={{ key: "referralsSettled", direction: "desc" }} />
          ) : (
            <EmptyState title="No sponsors observed yet" description="Settled referrals are attributed from public transfers plus a first session, not from the ?ref= link alone." />
          )}
        </section>
      </div>

      <div className="grid2">
        <section className="panel" aria-label="Miners and starter slots">
          <h3>Miners and starter slots</h3>
          <dl className="kv">
            <div><dt>Lowest ready min escrow</dt><dd>{data.miners.lowestMinEscrowFlop == null ? "–" : `${n(data.miners.lowestMinEscrowFlop, 2)} FLOP`}</dd></div>
            <div><dt>Starter slots ready</dt><dd>{data.miners.slotsReady}</dd></div>
            <div><dt>Exhausted today</dt><dd>{data.miners.slotsExhausted}</dd></div>
          </dl>
          {miners.length ? (
            <SortableDataTable rows={miners} columns={minerCols} rowKey="miner" caption="Live miner availability" itemName={{ one: "miner", other: "miners" }} defaultSort={{ key: "minEscrowFlop", direction: "asc" }} />
          ) : (
            <EmptyState title="No miners listed" description="Miner lists will appear here when the public sources respond." />
          )}
        </section>
        <div className="stack">
          <section className="panel" aria-label="Faucet and refill">
            <h3>Faucet and refill</h3>
            {data.faucet && (
              <>
                <div className="row between">
                  <Badge tone={stateTone[data.faucet.state] ?? "neutral"} dot pill>Faucet {data.faucet.state}</Badge>
                  {data.faucet.pendingGrants != null && <span className="muted small">{data.faucet.pendingGrants} pending grants</span>}
                </div>
                {data.faucet.reasons.length > 0 && <p className="muted small">{data.faucet.reasons.join(". ")}</p>}
                {data.faucet.dailyCap && (
                  <UsageMeter label="Faucet rolling 24h cap" unit=" FLOP" decimals={0} limit={data.faucet.dailyCap.limitFlop} segments={[{ id: "used", label: "Granted", value: data.faucet.dailyCap.usedFlop }]} freeLabel="Remaining" />
                )}
              </>
            )}
            {w ? (
              <>
                <h3 className="subhead">Looked-up wallet</h3>
                <p className="mono small">{short(w.address)}</p>
                <dl className="kv">
                  <div><dt>Agent vouchers</dt><dd>{n(w.agentVouchers, 2)}</dd></div>
                  <div><dt>Idle FLOP</dt><dd>{n(w.freeFlop, 4)}</dd></div>
                  <div><dt>Refill</dt><dd><Badge tone={refillTone[w.refill.state] ?? "neutral"} dot>{refillText[w.refill.state] ?? w.refill.state}</Badge></dd></div>
                  <div><dt>Countdown</dt><dd>{w.refill.state === "open" ? "open now" : countdown(w.refill.opensAt, now)}</dd></div>
                </dl>
                {cd !== null && <Progress value={cd} label="24h cooldown" showValue />}
              </>
            ) : (
              <p className="muted small">Paste a wallet above to see its faucet refill status and countdown. The lookup is keyless and does not connect a wallet.</p>
            )}
          </section>
          <section className="panel" aria-label="Recent alerts">
            <h3>Recent alerts</h3>
            {events.length ? <Timeline events={events} now={now} label="Recent alerts" timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone} maxHeight={480} /> : <p className="muted">No alerts yet. The first check records a baseline; later checks report refills, settlements and new vouchers.</p>}
          </section>
        </div>
      </div>
    </div>
  );
}
