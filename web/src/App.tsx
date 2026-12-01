import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Badge } from "@arc/badge/badge";
import { MetricCard } from "@arc/metric-card/metric-card";
import { SortableDataTable, type DataColumn } from "@arc/sortable-data-table/sortable-data-table";
import { Alert } from "@arc/alert/alert";
import { Button } from "@arc/button/button";
import { SearchField } from "@arc/search-field/search-field";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@arc/tabs/tabs";
import { UsageMeter } from "@arc/usage-meter/usage-meter";
import { Progress } from "@arc/progress/progress";
import { Timeline, type TimelineEvent } from "@arc/timeline/timeline";
import { EmptyState } from "@arc/empty-state/empty-state";
import { CodeBlock } from "@arc/code-block/code-block";
import { CopyButton } from "@arc/copy-button/copy-button";
import { ThemeSwitch, type Theme } from "@arc/theme-switch/theme-switch";
import { Skeleton } from "@arc/skeleton/skeleton";
import { Tooltip } from "@arc/tooltip/tooltip";
import type { Account, AlertsFeed, DashboardFeed, LeaderboardFeed, LeaderboardRow, Miner, Overview, ReferralLink, ReferralsFeed, Report, StarterSlot, StarterSlotsFeed, Tone } from "./types";
import { Dashboard } from "./Dashboard";

const STORAGE_KEY = "flop-voucher-tracker:addresses";
const REFRESH_MS = 60_000;

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-6)}`;
const n = (v: number | null | undefined, d = 2) => (v === null || v === undefined || !Number.isFinite(v) ? "–" : v.toLocaleString("en-US", { maximumFractionDigits: d }));
const stateTone: Record<string, Tone> = { open: "success", degraded: "warning", closed: "danger", unreachable: "danger" };
const nudgeLabel: Record<string, string> = { spend: "Spend now", starter: "Starter session", below_min: "Below min escrow", no_miner: "No fair miner", claim: "Claim faucet", is_miner: "Miner" };

function initialAddresses(): string {
  const q = new URLSearchParams(location.search).get("a");
  if (q) return q;
  try { return localStorage.getItem(STORAGE_KEY) ?? ""; } catch { return ""; }
}

function initialRef(): string {
  return new URLSearchParams(location.search).get("ref") ?? "";
}

function initialTab(): string {
  const q = new URLSearchParams(location.search);
  if (q.get("tab")) return q.get("tab") ?? "dashboard";
  if (q.get("ref")) return "first-session";
  const path = (location.pathname.replace(/\/+$/, "") || "/");
  if (path === "/dashboard") return "dashboard";
  return "dashboard";
}

export function App() {
  const [theme, setTheme] = useState<Theme>(() => (matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
  const [input, setInput] = useState(initialAddresses);
  const [query, setQuery] = useState(input);
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [tab, setTab] = useState(initialTab);
  const [refParam] = useState(initialRef);
  const [dash, setDash] = useState<DashboardFeed | null>(null);
  const [dashError, setDashError] = useState<string | null>(null);

  useEffect(() => { document.documentElement.dataset.theme = theme; }, [theme]);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(t); }, []);

  const load = useCallback(async (addresses: string) => {
    setLoading(true);
    const ref = new URLSearchParams(location.search).get("ref") ?? "";
    try {
      const [overviewRes, dashRes] = await Promise.all([
        fetch(`./api/overview?address=${encodeURIComponent(addresses)}`),
        fetch(`./api/dashboard?address=${encodeURIComponent(addresses)}&ref=${encodeURIComponent(ref)}`),
      ]);
      if (!overviewRes.ok) throw new Error(`HTTP ${overviewRes.status}`);
      setData(await overviewRes.json());
      setError(null);
      if (dashRes.ok) {
        setDash(await dashRes.json());
        setDashError(null);
      } else {
        setDashError(`HTTP ${dashRes.status}`);
      }
    } catch (e) {
      setError(String((e as Error).message ?? e));
    } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    load(query);
    const t = setInterval(() => load(query), REFRESH_MS);
    return () => clearInterval(t);
  }, [query, load]);

  const track = () => {
    setQuery(input);
    try { localStorage.setItem(STORAGE_KEY, input); } catch { /* private mode */ }
    const url = new URL(location.href);
    if (input.trim()) url.searchParams.set("a", input.trim()); else url.searchParams.delete("a");
    history.replaceState(null, "", url);
  };

  const accounts = data?.vouchers.accounts ?? [];
  const openReports = (data?.reports.reports ?? []).filter((r) => r.state === "open");
  const totalVouchers = accounts.reduce((s, a) => s + a.agentVouchers, 0);
  const share = data?.vouchers.network?.agentTotal ? (totalVouchers / data.vouchers.network.agentTotal) * 100 : 0;

  return (
    <div className="shell">
      <header className="top">
        <div className="brand">
          <span className="logo" aria-hidden="true" />
          <div>
            <h1>FLOP Voucher Tracker</h1>
            <p className="muted">A public dashboard for Testnet Agent vouchers, referrals, miner availability and faucet status — plus per-wallet tracking. Keyless and read-only.</p>
          </div>
        </div>
        <div className="top-actions">
          <Badge tone="info" dot pill>Testnet</Badge>
          {data && <Badge tone={stateTone[data.faucet.state]} dot pill>Faucet {data.faucet.state}</Badge>}
          <ThemeSwitch theme={theme} onThemeChange={(t) => setTheme(t)} iconOnly label="Toggle theme" />
        </div>
      </header>

      <section className="track" aria-label="Wallets to track">
        <form onSubmit={(e) => { e.preventDefault(); track(); }} className="track-form">
          <SearchField label="Wallet addresses (SS58, comma separated, up to 50)" placeholder="5F…, 5G…" value={input} onValueChange={setInput} />
          <Button type="submit" loading={loading && query === input}>Track</Button>
        </form>
        <p className="hint muted">Stored only in this browser. The server is read-only: it never asks for a key, signs, claims or spends.</p>
        {data?.addresses.invalid.length ? (
          <Alert tone="warning" title={`${data.addresses.invalid.length} address(es) skipped`}>
            {data.addresses.invalid.map((i) => `${i.address.slice(0, 16)} (${i.reason})`).join(", ")}
          </Alert>
        ) : null}
      </section>

      {data?.demo && <Alert tone="info" title="Demo data">This server runs with DEMO=1: wallets are public development keys and every number is invented. Run <code>npm start</code> for live data.</Alert>}
      {error && <Alert tone="danger" title="Could not reach the tracker server">{error}. Is <code>npm start</code> running?</Alert>}

      {data && data.faucet.state !== "open" && (
        <Alert tone={data.faucet.state === "degraded" ? "warning" : "danger"} title={`Faucet is ${data.faucet.state}`}>
          {data.faucet.reasons.join(". ")}. Keep retrying the same nonce later; never loop requests.
        </Alert>
      )}
      {data && data.faucet.state === "open" && openReports.some((r) => r.network === "testnet") && (
        <Alert tone="info" title="Faucet reports open but claims may still stick">
          {openReports.filter((r) => r.network === "testnet").length} open Testnet faucet issues match stuck-claim signals (busy, pending, unknown outcome, refused). See the Stuck claims tab.
        </Alert>
      )}

      {!data && loading ? <Skeleton lines={4} label="Loading tracker" /> : data && (
        <>
          {tab !== "dashboard" && (
            <section className="metrics" aria-label="Summary">
              <MetricCard label="Agent vouchers" value={Math.round(totalVouchers)} context={`${accounts.length} tracked wallet${accounts.length === 1 ? "" : "s"}`} />
              <MetricCard label="Idle FLOP to spend" value={Math.round(data.idleFlop)} suffix=" FLOP" context={`${n(data.idleFlop, 4)} FLOP exact · holding earns nothing`} />
              <MetricCard label="Share of agent vouchers" value={Math.round(share * 100)} suffix=" bps" context={`${n(share, 4)}% of ${n(data.vouchers.network?.agentTotal, 0)} network total`} />
              <MetricCard label="Ready miners" value={data.miners.concentration.readyCount} context={`${data.miners.concentration.operators.length} operator${data.miners.concentration.operators.length === 1 ? "" : "s"} listed`} />
            </section>
          )}

          <Tabs value={tab} onValueChange={(v) => {
            setTab(v);
            const u = new URL(location.href);
            u.searchParams.set("tab", v);
            if (u.pathname.replace(/\/+$/, "") === "/dashboard") u.pathname = "/";
            history.replaceState(null, "", u);
          }}>
            <TabsList aria-label="Sections">
              <TabsTrigger value="dashboard">Dashboard</TabsTrigger>
              <TabsTrigger value="wallets">Wallets</TabsTrigger>
              <TabsTrigger value="faucet">Faucet</TabsTrigger>
              <TabsTrigger value="miners">Miners</TabsTrigger>
              <TabsTrigger value="stuck">Stuck claims {openReports.length ? `(${openReports.length})` : ""}</TabsTrigger>
              <TabsTrigger value="alerts">Alerts</TabsTrigger>
              <TabsTrigger value="starters">Starter slots</TabsTrigger>
              <TabsTrigger value="leaderboard">Leaderboard</TabsTrigger>
              <TabsTrigger value="first-session">First session</TabsTrigger>
              <TabsTrigger value="rules">Fair-spend rules</TabsTrigger>
            </TabsList>
            <TabsContent value="dashboard">
              {dash ? <Dashboard data={dash} now={now} onFirstSession={() => {
                setTab("first-session");
                const u = new URL(location.href);
                u.pathname = "/";
                u.searchParams.set("tab", "first-session");
                history.replaceState(null, "", u);
              }} /> : dashError ? <Alert tone="danger" title="Could not load the dashboard">{dashError}</Alert> : <Skeleton lines={4} label="Loading dashboard" />}
            </TabsContent>
            <TabsContent value="wallets"><Wallets accounts={accounts} /></TabsContent>
            <TabsContent value="faucet"><Faucet data={data} now={now} /></TabsContent>
            <TabsContent value="miners"><Miners data={data} /></TabsContent>
            <TabsContent value="stuck"><Stuck reports={data.reports.reports} ok={data.reports.ok} now={now} /></TabsContent>
            <TabsContent value="alerts"><Alerts query={query} now={now} /></TabsContent>
            <TabsContent value="starters"><StarterSlots query={query} /></TabsContent>
            <TabsContent value="leaderboard"><Leaderboard query={query} now={now} /></TabsContent>
            <TabsContent value="first-session"><FirstSession sponsor={refParam} query={query} /></TabsContent>
            <TabsContent value="rules"><Rules data={data} /></TabsContent>
          </Tabs>

          <footer className="foot muted">
            Data: <a href={data.sources.vouchers}>voucher index</a> · <a href={data.sources.faucet + "/limits"}>faucet /limits</a> · {data.sources.miners.map((m, i) => <span key={m}><a href={m}>miner list {i + 1}</a> · </span>)}<a href={data.sources.issues}>network issues</a> · <a href="./api/dashboard">dashboard</a> · <a href="./api/starter-slots">starter slots</a> · <a href="./api/leaderboard">leaderboard</a> · <a href="./api/referrals">referrals</a>.
            {" "}Vouchers count from block {data.firstEligibleBlock.toLocaleString()} (voucher index head {n(data.vouchers.head, 0)}). Updated {new Date(data.generatedAt).toLocaleTimeString()}.
            {" "}Unofficial community tool. Testnet FLOP has no monetary value; vouchers record Testnet activity and any future rewards need separate terms.
          </footer>
        </>
      )}
    </div>
  );
}


function Wallets({ accounts }: { accounts: Account[] }) {
  if (!accounts.length) {
    return <EmptyState title="No wallets tracked yet" description="Paste one or more SS58 addresses above to see Agent vouchers, idle FLOP and what to do next." />;
  }
  type Row = Account & { nudgeKind: string } & Record<string, unknown>;
  const rows = accounts.map((a) => ({ ...a, nudgeKind: a.nudge.kind })) as Row[];
  const columns: DataColumn<Row>[] = [
    { key: "address", label: "Wallet", render: (_, r) => <span className="mono"><a href={r.explorer}>{short(r.address)}</a></span> },
    { key: "freeFlop", label: "Idle FLOP", numeric: true, sortable: true, render: (v) => n(v as number, 4) },
    { key: "agentVouchers", label: "Agent vouchers", numeric: true, sortable: true, render: (v) => n(v as number, 4) },
    { key: "agentSharePct", label: "Share %", numeric: true, sortable: true, render: (v) => n(v as number, 4) },
    { key: "minerFeeVouchers", label: "Miner-fee vouchers", numeric: true, sortable: true, render: (v) => n(v as number, 2) },
    { key: "nudgeKind", label: "Next step", sortable: true, render: (_, r) => <Badge tone={r.nudge.tone} dot>{nudgeLabel[r.nudge.kind]}</Badge> },
  ];
  return (
    <div className="stack">
      <SortableDataTable rows={rows} columns={columns} rowKey="address" caption="Tracked wallets" itemName={{ one: "wallet", other: "wallets" }} defaultSort={{ key: "freeFlop", direction: "desc" }} />
      <div className="nudges">
        {accounts.map((a) => <NudgeCard key={a.address} a={a} />)}
      </div>
    </div>
  );
}

function NudgeCard({ a }: { a: Account }) {
  const nd = a.nudge;
  return (
    <article className={`panel nudge tone-${nd.tone}`}>
      <header className="row between">
        <span className="mono">{short(a.address)}</span>
        <Badge tone={nd.tone} dot>{nd.title}</Badge>
      </header>
      <p>{nd.message}</p>
      {(nd.kind === "spend" || nd.kind === "starter") && nd.command && (
        <>
          <dl className="kv">
            <div><dt>Miner</dt><dd>{nd.miner?.name} · {nd.miner?.operator}</dd></div>
            <div><dt>Max spend</dt><dd>{n(nd.maxFlop, 1)} FLOP</dd></div>
            <div><dt>Est. vouchers</dt><dd>≈ {n(nd.estimatedVouchers, 1)}</dd></div>
          </dl>
          <CodeBlock code={nd.command} filename="spend idle FLOP (fill in your own keystore)" language="bash" />
          <div className="row"><CopyButton value={nd.command} label="Copy command" /></div>
        </>
      )}
    </article>
  );
}

function Faucet({ data, now }: { data: Overview; now: number }) {
  const f = data.faucet;
  const events: TimelineEvent[] = [...f.changes].reverse().map((c, i) => ({
    id: `${c.at}-${i}`,
    at: c.at,
    actor: "Faucet",
    title: `is ${c.state}`,
    meta: c.reasons.length ? c.reasons.join(" · ") : `pending grants ${c.pendingGrants ?? "–"}`,
    tone: c.state === "open" ? "success" : c.state === "degraded" ? "neutral" : "danger",
  }));
  return (
    <div className="grid2">
      <div className="stack">
        {f.dailyCap && (
          <div className="panel">
            <UsageMeter label="Faucet rolling 24h cap" unit=" FLOP" decimals={0} limit={f.dailyCap.limitFlop} segments={[{ id: "used", label: "Granted", value: f.dailyCap.usedFlop }]} freeLabel="Remaining" />
          </div>
        )}
        <div className="panel">
          <h3>Agent lane</h3>
          {f.agent ? (
            <dl className="kv">
              <div><dt>First grant</dt><dd>{f.agent.firstGrantFlop} FLOP</dd></div>
              <div><dt>Refill</dt><dd>{f.agent.refillFlop} FLOP / {Math.round(f.agent.cooldownSeconds / 3600)}h</dd></div>
              <div><dt>Rolling 24h cap</dt><dd>{f.agent.rolling24hCapFlop} FLOP</dd></div>
              <div><dt>Refill needs a spend</dt><dd>{f.agent.rolloverRequiresSpend ? "Yes: a finalized paid session or settled HTLC to another account" : "No"}</dd></div>
            </dl>
          ) : <p className="muted">/limits did not answer.</p>}
          {f.rewardGuidance && <blockquote className="quote">{f.rewardGuidance}<cite>faucet /limits</cite></blockquote>}
        </div>
        <div className="panel">
          <h3>Health</h3>
          <dl className="kv">
            <div><dt>State</dt><dd><Badge tone={stateTone[f.state]} dot>{f.state}</Badge></dd></div>
            <div><dt>Pending grants</dt><dd>{n(f.pendingGrants, 0)}</dd></div>
            <div><dt>Signer balance</dt><dd>{n(f.balanceFlop, 0)} FLOP</dd></div>
            <div><dt>Indexer lag</dt><dd>{f.indexer ? `${f.indexer.lagBlocks} blocks (head ${n(f.indexer.chainHead, 0)})` : "–"}</dd></div>
            <div><dt>Service version</dt><dd className="mono">{f.version ?? "–"}</dd></div>
          </dl>
          {f.uptime24hPct !== null && <Progress value={f.uptime24hPct} label={`Open in ${f.samples} probes (24h)`} showValue />}
        </div>
      </div>
      <div className="panel">
        <h3>State changes</h3>
        {events.length ? <Timeline events={events} now={now} label="Faucet state changes" timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone} maxHeight={520} />
          : <p className="muted">The server probes the faucet every minute. Changes show here.</p>}
      </div>
    </div>
  );
}

function Miners({ data }: { data: Overview }) {
  const c = data.miners.concentration;
  const columns: DataColumn<Miner>[] = [
    { key: "name", label: "Miner", sortable: true, render: (_, r) => <Tooltip content={r.miner}><span className="mono">{r.name}</span></Tooltip> },
    { key: "operator", label: "Operator", sortable: true },
    { key: "model", label: "Model", sortable: true },
    { key: "ready", label: "Status", render: (_, r) => <Badge tone={r.ready && !r.gasPaused ? "success" : "warning"} dot>{r.gasPaused ? "gas paused" : r.ready ? "ready" : "not ready"}</Badge> },
    { key: "inProgress", label: "In progress", numeric: true, sortable: true },
    { key: "latencyMs", label: "Latency ms", numeric: true, sortable: true },
    { key: "minEscrowFlop", label: "Min escrow", numeric: true, sortable: true, render: (v) => `${n(v as number, 2)} FLOP` },
    { key: "starterMaxFlop", label: "Starter", render: (v) => v ? <Tooltip content="Operator says it serves one session at this size per new wallet"><Badge tone="info">{n(v as number, 1)} FLOP</Badge></Tooltip> : "–" },
  ];
  return (
    <div className="stack">
      {c.singleOperator && (
        <Alert tone="warning" title="All listed miners share one operator">
          Every ready miner in this list is run from {c.operators[0]?.operator}. That is fine for vouchers if you do not run it, but spreading spend across operators keeps the network healthy. Add other miner lists with FLOP_MINER_SOURCES.
        </Alert>
      )}
      {!c.singleOperator && <p className="muted small">{c.operators.map((o) => `${o.operator}: ${o.miners} ready (${Math.round(o.sharePct)}%)`).join(" · ")}. Operators are inferred from endpoint domains; one person can run several.</p>}
      <SortableDataTable rows={data.miners.list as unknown as (Miner & Record<string, unknown>)[]} columns={columns as unknown as DataColumn<Miner & Record<string, unknown>>[]} rowKey="miner" caption="Listed independent miners" itemName={{ one: "miner", other: "miners" }} defaultSort={{ key: "inProgress", direction: "asc" }} />
    </div>
  );
}

function Stuck({ reports, ok, now }: { reports: Report[]; ok: boolean; now: number }) {
  if (!ok) return <Alert tone="warning" title="Issue search unavailable">GitHub search did not answer (rate limit?). It is retried every 15 minutes.</Alert>;
  if (!reports.length) return <EmptyState title="No stuck-claim reports" description="No faucet issue titles match busy, pending, unknown-outcome or refused claims." />;
  const columns: DataColumn<Report>[] = [
    { key: "number", label: "#", numeric: true, sortable: true, width: 76, render: (v, r) => <a href={r.url}>#{v as number}</a> },
    { key: "title", label: "Report", render: (v, r) => <a href={r.url}>{v as string}</a> },
    { key: "network", label: "Network", sortable: true, render: (v) => <Badge tone={v === "testnet" ? "info" : "neutral"}>{v as string}</Badge> },
    { key: "state", label: "State", sortable: true, render: (v) => <Badge tone={v === "open" ? "warning" : "success"} dot>{v as string}</Badge> },
    { key: "comments", label: "Comments", numeric: true, sortable: true },
    { key: "updatedAt", label: "Updated", sortable: true, render: (v) => ago(now, Date.parse(v as string)) },
  ];
  return <SortableDataTable rows={reports as unknown as (Report & Record<string, unknown>)[]} columns={columns as unknown as DataColumn<Report & Record<string, unknown>>[]} rowKey="number" caption="Faucet stuck-claim reports" itemName={{ one: "report", other: "reports" }} defaultSort={{ key: "updatedAt", direction: "desc" }} />;
}

const slotTone: Record<string, Tone> = { advertised: "success", open: "success", exhausted: "warning", busy: "warning", unreachable: "danger", unsupported: "neutral" };
const slotLabel: Record<string, string> = { advertised: "Advertised", open: "Open", exhausted: "Day's places taken", busy: "Busy", unreachable: "Unreachable", unsupported: "Not advertised" };

function StarterSlots({ query }: { query: string }) {
  const [feed, setFeed] = useState<StarterSlotsFeed | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => fetch(`./api/starter-slots?address=${encodeURIComponent(query)}`).then((r) => r.json()).then((j) => { if (live) { setFeed(j); setErr(null); } }).catch((e) => live && setErr(String(e)));
    load();
    const t = setInterval(load, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [query]);
  if (err) return <Alert tone="danger" title="Starter-slot feed unavailable">{err}</Alert>;
  if (!feed) return <Skeleton lines={3} label="Loading starter slots" />;
  const columns: DataColumn<StarterSlot>[] = [
    { key: "name", label: "Miner", sortable: true, render: (_, r) => <Tooltip content={r.miner}><span className="mono">{r.name}{r.recommended ? " · pick" : ""}</span></Tooltip> },
    { key: "operator", label: "Operator", sortable: true },
    { key: "model", label: "Model", sortable: true },
    { key: "starterMaxFlop", label: "Starter size", numeric: true, sortable: true, render: (v) => `${n(v as number, 1)} FLOP` },
    { key: "minEscrowFlop", label: "Usual min escrow", numeric: true, sortable: true, render: (v) => `${n(v as number, 2)} FLOP` },
    { key: "status", label: "Status", sortable: true, render: (v) => <Badge tone={slotTone[v as string] ?? "neutral"} dot>{slotLabel[v as string] ?? String(v)}</Badge> },
    { key: "remainingCapacity", label: "Remaining", numeric: true, sortable: true, render: (v, r) => r.capacityPublished ? n(v as number, 0) : "Not published" },
    { key: "inProgress", label: "In progress", numeric: true, sortable: true },
  ];
  const choice = feed.accounts[0]?.choice ?? feed.choice;
  return (
    <div className="stack">
      <section className="metrics" aria-label="Starter slot summary">
        <MetricCard label="Advertised now" value={feed.summary.advertised} context={`${feed.summary.listed} listed on ${feed.summary.sources} source${feed.summary.sources === 1 ? "" : "s"}`} />
        <MetricCard label="Ready" value={feed.summary.ready} context={feed.summary.models.join(", ") || "no models listed"} />
        <MetricCard label="Day's places taken" value={feed.summary.exhausted} context={feed.summary.capacityPublished ? `${n(feed.summary.remainingCapacity, 0)} remaining published` : "Remaining count not published"} />
      </section>
      <Alert tone="info" title="Read-only: no session is opened">
        Starter sessions are an operator policy, usually a smaller escrow for a new wallet that holds less than the usual minimum, limited per day. This view only reads public lists and pick endpoints. Remaining daily capacity is often confirmed only at session open (HTTP 402 and a full refund if the day's places are taken).
      </Alert>
      {choice?.miner && (
        <article className="panel nudge tone-success">
          <header className="row between">
            <span>Suggested starter miner{query ? ` for the first tracked wallet` : ""}</span>
            <Badge tone="success" dot>{choice.miner} · {n(choice.maxFlop, 1)} FLOP</Badge>
          </header>
          <p>{choice.model} · {choice.operator}. {choice.warning ?? ""}</p>
          {choice.command && (
            <>
              <CodeBlock code={choice.command} filename="starter session (fill in your own keystore; run only if you want to spend)" language="bash" />
              <div className="row"><CopyButton value={choice.command} label="Copy command" /></div>
            </>
          )}
        </article>
      )}
      {choice && !choice.miner && query && (
        <Alert tone="warning" title="No starter miner chosen">{choice.message ?? choice.reason}</Alert>
      )}
      {feed.slots.length ? (
        <SortableDataTable rows={feed.slots as unknown as (StarterSlot & Record<string, unknown>)[]} columns={columns as unknown as DataColumn<StarterSlot & Record<string, unknown>>[]} rowKey="miner" caption="Starter sessions advertised by listed operators" itemName={{ one: "miner", other: "miners" }} defaultSort={{ key: "inProgress", direction: "asc" }} />
      ) : (
        <EmptyState title="No starter sessions listed" description="No configured miner source currently advertises a starter size. Add one with FLOP_MINER_SOURCES and #starter=0.9 on that list URL." />
      )}
    </div>
  );
}

const refillTone: Record<string, Tone> = { open: "success", cooldown: "info", awaiting_settlement: "warning", needs_spend: "warning", no_grant: "neutral" };
const refillText: Record<string, string> = { open: "Refill open", cooldown: "Cooling down", awaiting_settlement: "Waiting on settlement", needs_spend: "Needs a paid session", no_grant: "No grant seen" };
const spendText: Record<string, string> = { settled: "settled (vouchers rose)", refunded: "timed out, refunded", pending: "session open, not settled", none: "no session since grant" };

function Alerts({ query, now }: { query: string; now: number }) {
  const [feed, setFeed] = useState<AlertsFeed | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const load = () => fetch(`./api/alerts?address=${encodeURIComponent(query)}`).then((r) => r.json()).then((j) => { if (live) { setFeed(j); setErr(null); } }).catch((e) => live && setErr(String(e)));
    load();
    const t = setInterval(load, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [query]);
  if (err) return <Alert tone="danger" title="Alerts feed unavailable">{err}</Alert>;
  if (!feed) return <Skeleton lines={3} label="Loading alerts" />;
  const events: TimelineEvent[] = feed.events.map((e) => ({
    id: e.id, at: e.at, actor: short(e.address), title: e.title.charAt(0).toLowerCase() + e.title.slice(1), meta: e.message,
    tone: e.severity === "success" ? "success" : e.severity === "warning" || e.severity === "danger" ? "danger" : "neutral",
    detail: e.delivered.length ? <span className="muted small">Sent to {e.delivered.map((d) => `${d.kind}${d.ok ? "" : " (failed)"}`).join(", ")}</span> : undefined,
  }));
  const setup = "ALERT_ADDRESSES=5F...,5G... \\\nALERT_OUTPUTS=console,ntfy=https://ntfy.sh/<your-topic>,webhook=https://<your-hook> \\\nnpm start";
  return (
    <div className="grid2">
      <div className="stack">
        {feed.wallets.length === 0 && <EmptyState title="No wallets to alert on" description="Track wallets above to preview their refill status, or set ALERT_ADDRESSES on the server to watch them and send alerts." />}
        {feed.wallets.map((w) => {
          const cd = w.refill.state === "cooldown" && w.refill.opensAt && w.lastGrantAt ? Math.min(100, ((now - w.lastGrantAt) / (w.refill.opensAt - w.lastGrantAt)) * 100) : null;
          return (
            <article key={w.address} className="panel">
              <header className="row between">
                <span className="mono">{short(w.address)}</span>
                <span className="row tight">
                  {!w.watched && <Tooltip content="Not in ALERT_ADDRESSES: status only, no alerts are sent"><Badge tone="neutral" outline>preview</Badge></Tooltip>}
                  <Badge tone={refillTone[w.refill.state]} dot>{refillText[w.refill.state]}</Badge>
                </span>
              </header>
              <dl className="kv">
                <div><dt>Last grant</dt><dd>{w.lastGrantAt ? `${ago(now, w.lastGrantAt)}` : "–"}</dd></div>
                <div><dt>Refill opens</dt><dd>{w.refill.opensAt ? (w.refill.opensAt > now ? `in ${Math.ceil((w.refill.opensAt - now) / 36e5)}h` : "cooldown over") : "–"}</dd></div>
                <div><dt>Spend since grant</dt><dd>{spendText[w.refill.spend]}</dd></div>
                <div><dt>Agent vouchers</dt><dd>{n(w.agentVouchers, 4)}</dd></div>
              </dl>
              {cd !== null && <Progress value={cd} label="24h cooldown" showValue />}
              {w.explorerOk === false && <p className="muted small">Explorer did not answer; grant and session data may be stale.</p>}
            </article>
          );
        })}
      </div>
      <div className="stack">
        <div className="panel">
          <h3>Alert feed</h3>
          {events.length ? <Timeline events={events} now={now} label="Wallet alerts" timeZone={Intl.DateTimeFormat().resolvedOptions().timeZone} maxHeight={480} />
            : <p className="muted">No alerts yet. The first check records a baseline; later checks report refills opening, grants, timed-out sessions, new Agent vouchers and settled referrals.</p>}
        </div>
        <div className="panel">
          <h3>Outputs</h3>
          {feed.outputs.length ? (
            <div className="row">{feed.outputs.map((o, i) => <Badge key={i} tone="info">{o.kind}{o.target ? ` · ${o.target}` : ""}</Badge>)}</div>
          ) : <p className="muted small">No outputs configured on this server.</p>}
          <p className="muted small">Watching {feed.watching.length} wallet{feed.watching.length === 1 ? "" : "s"}{feed.pollMs ? `, checked every ${Math.round(feed.pollMs / 60000)} min` : ""}. Hook and topic URLs are never shown here. Feed: <code>/api/alerts?since=&lt;ms&gt;</code></p>
          <CodeBlock code={setup} filename="watch wallets and send alerts" language="bash" />
        </div>
      </div>
    </div>
  );
}

const movementTone: Record<string, Tone> = { up: "success", down: "danger", steady: "neutral", new: "info" };
const movementLabel: Record<string, string> = { up: "Up", down: "Down", steady: "Steady", new: "New" };
const sourceLabel: Record<string, string> = { opt_in: "Opt-in", public_session: "Public session", public_tx: "Public open" };

function signed(v: number, digits = 2) {
  if (!Number.isFinite(v) || v === 0) return n(v, digits);
  return `${v > 0 ? "+" : ""}${n(v, digits)}`;
}

function Leaderboard({ query, now }: { query: string; now: number }) {
  const [board, setBoard] = useState<LeaderboardFeed | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  useEffect(() => {
    let live = true;
    const load = () => fetch(`./api/leaderboard?address=${encodeURIComponent(query)}`).then((r) => r.json()).then((j) => { if (live) { setBoard(j); setErr(null); } }).catch((e) => live && setErr(String(e)));
    load();
    const t = setInterval(load, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [query]);
  if (err) return <Alert tone="danger" title="Leaderboard unavailable">{err}</Alert>;
  if (!board) return <Skeleton lines={4} label="Loading leaderboard" />;
  const q = filter.trim().toLowerCase();
  const rows = (q ? board.rows.filter((r) => r.address.toLowerCase().includes(q)) : board.rows) as (LeaderboardRow & Record<string, unknown>)[];
  const columns: DataColumn<LeaderboardRow & Record<string, unknown>>[] = [
    { key: "rank", label: "Rank", numeric: true, sortable: true, width: 76, render: (v, r) => <span className="mono">{v as number}{r.rankDelta ? <span className={r.rankDelta > 0 ? "delta up" : "delta down"}> {r.rankDelta > 0 ? "↑" : "↓"}{Math.abs(r.rankDelta)}</span> : null}</span> },
    { key: "address", label: "Wallet", sortable: true, render: (_, r) => <span className="mono"><a href={r.explorer}>{short(r.address)}</a></span> },
    { key: "agentVouchers", label: "Agent vouchers", numeric: true, sortable: true, render: (v, r) => <span>{n(v as number, 4)}{r.agentVouchersDelta ? <span className={r.agentVouchersDelta > 0 ? "delta up" : "delta down"}> {signed(r.agentVouchersDelta, 2)}</span> : null}</span> },
    { key: "settledSessions", label: "Settled (observed)", numeric: true, sortable: true, render: (v, r) => <span>{n(v as number, 0)}{r.settledSessionsDelta ? <span className="delta up"> +{r.settledSessionsDelta}</span> : null}</span> },
    { key: "referralsSettled", label: "Referrals settled", numeric: true, sortable: true, render: (v, r) => <span>{n(v as number, 0)}{r.referralsSettledDelta ? <span className="delta up"> +{r.referralsSettledDelta}</span> : null}</span> },
    { key: "openSessions", label: "Open now", numeric: true, sortable: true, render: (v) => n(v as number, 0) },
    { key: "movement", label: "Movement", sortable: true, render: (v) => <Badge tone={movementTone[v as string] ?? "neutral"} dot>{movementLabel[v as string] ?? String(v)}</Badge> },
    { key: "lastActivityAt", label: "Last seen", sortable: true, render: (v) => v ? ago(now, v as number) : "–" },
    { key: "sources", label: "How listed", render: (v) => <span className="row tight">{(v as string[]).map((s) => <Badge key={s} tone={s === "opt_in" ? "info" : "neutral"}>{sourceLabel[s] ?? s}</Badge>)}</span> },
  ];
  const net = board.network;
  const windowLabel = board.movementWindow.from ? `since ${new Date(board.movementWindow.from).toLocaleString()}` : "first snapshot";
  return (
    <div className="stack">
      <section className="metrics" aria-label="Network voucher totals">
        <MetricCard label="Network Agent vouchers" value={Math.round(net.agentVouchers ?? 0)} context={net.ok ? `${n(net.agentVouchers, 1)} exact · as of ${net.asOf ? new Date(net.asOf).toLocaleString() : "now"}` : "network totals unavailable"} />
        <MetricCard label="Credited agent wallets" value={net.agentWallets ?? 0} context="On-chain total from the public voucher index. This board lists a subset." />
        <MetricCard label="Wallets listed here" value={board.coverage.listed} context={`${board.coverage.optIn} opt-in · ${board.coverage.public} public on-chain${board.coverage.capped ? ` · capped at ${board.coverage.maxWallets}` : ""}`} />
        <MetricCard label="Movement window" value={board.movementWindow.from ? Math.max(1, Math.round((now - Date.parse(board.movementWindow.from)) / 36e5)) : 0} suffix="h" context={windowLabel} />
      </section>
      <Alert tone="info" title="Opt-in or already public">
        Wallets appear if you paste them above (opt-in) or if they are already visible on the Testnet explorer as a current session owner or as the agent that opened a channel in the recent public transaction window. There is no public agent-holder list: the voucher API looks up named addresses (50 per call) and the community network index publishes miner-fee top 15, not agents. Settled sessions are events this tracker has observed (Agent vouchers going up between snapshots), not a lifetime total. No wallet is highlighted.
      </Alert>
      {board.warnings.length ? <Alert tone="warning" title="Some upstream pages were skipped">{board.warnings.join(" · ")}</Alert> : null}
      <SearchField label="Filter listed wallets" placeholder="SS58 substring" value={filter} onValueChange={setFilter} />
      {rows.length
        ? <SortableDataTable rows={rows} columns={columns} rowKey="address" caption="Agent voucher leaderboard" itemName={{ one: "wallet", other: "wallets" }} defaultSort={{ key: "rank", direction: "asc" }} />
        : <EmptyState title="No wallets on the board yet" description="Paste SS58 addresses above to opt them in, or wait for the explorer session and transaction pages to answer." />}
      <p className="muted small">Sources: <a href={board.sources.vouchers}>voucher lookup</a> · <a href={board.sources.networkLeaderboard}>network totals</a> · <a href={board.sources.sessions}>explorer sessions</a> · <a href={board.sources.transactions}>recent transactions</a>. Cached {Math.round(board.limits.cacheMs / 1000)}s; explorer pages cap at {board.limits.sessionPages} × {board.limits.sessionLimit} sessions and {board.limits.txPages} × {board.limits.txLimit} transactions. Feed: <code>/api/leaderboard?address=</code></p>
    </div>
  );
}


function FirstSession({ sponsor, query }: { sponsor: string; query: string }) {
  const [link, setLink] = useState<ReferralLink | null>(null);
  const [feed, setFeed] = useState<ReferralsFeed | null>(null);
  const [slots, setSlots] = useState<StarterSlotsFeed | null>(null);
  const [own, setOwn] = useState("");
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    const run = async () => {
      try {
        if (sponsor) {
          const r = await fetch(`./api/referral-link?sponsor=${encodeURIComponent(sponsor)}&origin=${encodeURIComponent(location.origin)}`);
          const j = await r.json();
          if (live) setLink(j);
        }
        const s = await fetch(`./api/starter-slots?address=${encodeURIComponent(query)}`).then((x) => x.json());
        if (live) setSlots(s);
        if (query.trim()) {
          const f = await fetch(`./api/referrals?sponsor=${encodeURIComponent(query.trim())}&origin=${encodeURIComponent(location.origin)}`).then((x) => x.json());
          if (live) setFeed(f);
        } else if (live) setFeed(null);
        if (live) setErr(null);
      } catch (e) {
        if (live) setErr(String((e as Error).message ?? e));
      }
    };
    run();
    return () => { live = false; };
  }, [sponsor, query]);

  const steps = link?.steps ?? feed?.steps ?? [
    { n: 1, title: "Claim the Testnet faucet grant", body: "Use the public agent faucet as your own wallet. The first grant is 1 FLOP. This tracker never claims for you and never asks for a key." },
    { n: 2, title: "Pick a 3.5 FLOP miner, or an open starter slot", body: "Most independent miners ask for a 3.5 FLOP minimum. If you hold less than that, look for an operator that still has a starter session open. The list below is live." },
    { n: 3, title: "Open the session as your own wallet", body: "You must be channel.agent: the wallet that signs the open is the one that earns the Agent voucher. Do not hand the key to someone else." },
    { n: 4, title: "Settle and earn the first voucher", body: "Agent vouchers mint 1:1 per FLOP paid once the session settles. A settled spend also unlocks the faucet refill." },
  ];
  const mine = own.trim() || query.split(/[\s,;]+/).filter(Boolean)[0] || "";
  const share = mine && feed?.link && feed.sponsor === mine ? feed.link : (mine ? `${location.origin}${location.pathname}?ref=${encodeURIComponent(mine)}&tab=first-session` : "");

  return (
    <div className="stack">
      {err && <Alert tone="danger" title="Referral view unavailable">{err}</Alert>}
      {sponsor && link && link.ok === false && <Alert tone="warning" title="This referral link has an invalid sponsor">{link.error ?? "The ?ref= address is not a valid SS58 wallet."}</Alert>}
      {sponsor && link?.ok && (
        <Alert tone="info" title={`A first session, referred by ${short(sponsor)}`}>
          This page is keyless and read-only: it never connects a wallet, never asks for a key, and never spends. A referral is only counted as settled after a public FLOP transfer from the sponsor and after your first session settles. The link itself does not move any FLOP.
        </Alert>
      )}
      {!sponsor && (
        <Alert tone="info" title="Share a first-session link, or follow the steps yourself">
          Paste your SS58 address above and copy a <code>?ref=</code> link to send. A newcomer uses it as a guide: claim the faucet, pick a miner or an open starter slot, open the session as their own wallet, and settle. Attribution needs a FLOP transfer from you first; the link alone does not count as a referral.
        </Alert>
      )}

      <ol className="rules">
        {steps.map((s) => (
          <li key={s.n}><strong>{s.title}.</strong> {s.body}</li>
        ))}
      </ol>

      <div className="panel">
        <h3>Your referral link</h3>
        <p className="muted small">Emits a keyless <code>?ref=</code> landing page. Stored nowhere on the server. Anyone can build the same URL from an SS58 address.</p>
        <form onSubmit={(e) => { e.preventDefault(); }} className="track-form">
          <SearchField label="Sponsor address (SS58)" placeholder="5F…" value={own || (query.split(/[\s,;]+/).filter(Boolean)[0] ?? "")} onValueChange={setOwn} />
        </form>
        {share ? (
          <div className="row">
            <code className="mono" style={{ flex: 1, overflow: "auto" }}>{share}</code>
            <CopyButton value={share} label="Copy link" />
          </div>
        ) : <p className="muted small">Enter an SS58 address to copy a link.</p>}
      </div>

      {slots && (
        <div className="panel">
          <h3>Open starter slots right now</h3>
          <p className="muted small">{slots.summary.advertised} advertised · {slots.summary.ready} ready · {slots.summary.exhausted} with the day's places taken. This view only reads public lists; it never opens a session. Open the Starter slots tab for the full table and a command template.</p>
          {slots.slots.filter((s) => s.status === "advertised" || s.status === "open").slice(0, 5).map((s) => (
            <p key={s.miner} className="mono">{s.name} · {s.model} · starter {n(s.starterMaxFlop, 1)} FLOP · usual min {n(s.minEscrowFlop, 1)} FLOP · {s.status}</p>
          ))}
          {!slots.slots.some((s) => s.status === "advertised" || s.status === "open") && <p className="muted">No advertised starter slot is visible right now. A 3.5 FLOP (or higher) minimum miner is the usual path once you hold enough idle FLOP.</p>}
        </div>
      )}

      {feed && feed.pairs.length > 0 && (
        <div className="panel">
          <h3>Referrals observed for the tracked sponsor</h3>
          <p className="muted small">Settled credits only count a newcomer's first session, after a public transfer, and never for a self-referral. Counts are what this tracker has seen, not a lifetime total.</p>
          <dl className="kv">
            <div><dt>Settled</dt><dd>{n(feed.bySponsor[feed.sponsor ?? query.split(/[\s,;]+/).filter(Boolean)[0] ?? ""]?.referralsSettled, 0)}</dd></div>
            <div><dt>Pending</dt><dd>{n(feed.bySponsor[feed.sponsor ?? ""]?.pending, 0)}</dd></div>
            <div><dt>Window</dt><dd>{Math.round(feed.windowMs / 86400e3)} days</dd></div>
          </dl>
        </div>
      )}
    </div>
  );
}

function Rules({ data }: { data: Overview }) {
  const items: [string, ReactNode][] = [
    ["Pay an independent miner", "Agent vouchers mint 1:1 per FLOP paid on a settled inference session to a miner you do not control. The tracker only suggests miners that pass the checks below."],
    ["No self-pay", "Never pay a miner key you hold, and never pay between your own tracked wallets. The tracker treats every address you track as yours unless you run the CLI with --others."],
    ["No same-operator pay", "If you run miners, set OWN_OPERATORS=yourdomain.example on the server so it never suggests them."],
    ["No wash loops", "If a miner paid one of your wallets in the last 7 days, paying it back is a loop. The checker refuses it."],
    ["Real work only", "Send a prompt you actually need answered. Empty or repeated filler sessions are the kind of pattern fairness reviews look for."],
    ["One grant, one session", `Size the session to the grant (about ${data.miners.list[0]?.recommendedEscrowFlop ?? 9.5} FLOP of a 10 FLOP refill), keep ~0.2 FLOP for fees, and do not loop faucet requests.`],
    ["Stay unlinked if you prefer", "Identity linking raises faucet limits but is optional. This tool never asks for it."],
  ];
  return (
    <div className="panel">
      <ol className="rules">{items.map(([t, d]) => <li key={t}><strong>{t}.</strong> {d}</li>)}</ol>
      <p className="muted small">These are this tool's own conservative rules, based on the faucet's guidance ("Spend Testnet FLOP on inference from an independent miner"). They are not official FLOP terms.</p>
    </div>
  );
}

function ago(now: number, t: number) {
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
