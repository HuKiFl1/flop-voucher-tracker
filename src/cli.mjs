#!/usr/bin/env node
// flop-voucher-tracker check         <ss58,...>  — vouchers, faucet state and a spend nudge as JSON.
// flop-voucher-tracker alerts        <ss58,...>  — one alert pass (cron-friendly): prints refill status,
//   sends any new events to ALERT_OUTPUTS (default: console). State is kept in DATA_DIR, so
//   the first run only records a baseline and later runs report what changed.
// flop-voucher-tracker starter-slots [ss58,...]  — which miners advertise starter sessions right now.
// flop-voucher-tracker leaderboard   [ss58,...]  — public Agent-voucher leaderboard (opt-in addresses
//   plus wallets already visible on the explorer). Addresses are optional.
// flop-voucher-tracker mcp [--serve]             — stdio MCP server (read-only, keyless).
// Read-only and keyless: never opens a session or spends FLOP.
import { createApp, defaultConfig } from "../server/app.mjs";
import { parseOutputs } from "./alerts.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const usage = () => {
  console.log("usage:\n  flop-voucher-tracker check <ss58>[,<ss58>...] [--others]\n  flop-voucher-tracker alerts <ss58>[,<ss58>...]\n  flop-voucher-tracker starter-slots [ss58][,<ss58>...] [--model <slug>] [--others]\n  flop-voucher-tracker leaderboard [ss58][,<ss58>...]\n  flop-voucher-tracker mcp [--serve]\n\n  --others  treat the addresses as not yours (skip the self-pay check between them)\n  ALERT_OUTPUTS=console,webhook=https://...,ntfy=https://ntfy.sh/<topic>\n  LEADERBOARD_ADDRESSES  optional extra opt-in list for the leaderboard\n  mcp       stdio MCP server (read-only). Prints help on a terminal; pass --serve to force stdio.");
};
if (!cmd || cmd === "-h" || cmd === "--help") { usage(); process.exit(cmd ? 0 : 2); }

if (cmd === "mcp") {
  const { startMcp } = await import("./mcp.mjs");
  const out = await startMcp({ argv: process.argv });
  // Help (or a terminal with no --serve) already printed and can exit.
  // Stdio serve must keep this process alive; exiting here would close the server.
  if (out.mode !== "serve") process.exit(0);
} else {
  const KNOWN = new Set(["alerts", "check", "starter-slots", "slots", "leaderboard"]);
  const sub = KNOWN.has(cmd) ? (cmd === "slots" ? "starter-slots" : cmd) : "check";
  const args = sub === cmd || cmd === "slots" ? rest : [cmd, ...rest];

  function flag(name) {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : null;
  }
  const addresses = args.filter((a) => !a.startsWith("--") && a !== flag("--model")).join(",");
  if ((sub === "check" || sub === "alerts") && !addresses) { usage(); process.exit(2); }

  const base = defaultConfig();
  if (sub === "leaderboard") {
    const app = createApp({ ...base, pollMs: 0 });
    const board = await app.leaderboard(addresses);
    console.log(JSON.stringify({
      network: board.network,
      coverage: board.coverage,
      movementWindow: board.movementWindow,
      warnings: board.warnings,
      rows: board.rows.map((r) => ({
        rank: r.rank, rankDelta: r.rankDelta, address: r.address, agentVouchers: r.agentVouchers,
        agentVouchersDelta: r.agentVouchersDelta, settledSessions: r.settledSessions,
        settledSessionsDelta: r.settledSessionsDelta, openSessions: r.openSessions,
        movement: r.movement, sources: r.sources, lastActivityAt: r.lastActivityAt,
      })),
    }, null, 2));
  } else if (sub === "alerts") {
    const app = createApp({ ...base, pollMs: 0, alertAddresses: addresses, alertOutputs: parseOutputs(process.env.ALERT_OUTPUTS ?? "console") });
    const fresh = await app.checkAlerts(addresses);
    const feed = await app.alertsFeed(addresses, NaN);
    console.log(JSON.stringify({
      newEvents: fresh.map((e) => ({ type: e.type, address: e.address, title: e.title, delivered: e.delivery?.map((d) => ({ kind: d.kind, ok: d.ok })) })),
      wallets: feed.wallets.map((w) => ({ address: w.address, agentVouchers: w.agentVouchers, freeFlop: w.freeFlop, refill: { state: w.refill.state, label: w.refill.label, opensAt: w.refill.opensAt ? new Date(w.refill.opensAt).toISOString() : null, spend: w.refill.spend } })),
    }, null, 2));
  } else if (sub === "starter-slots") {
    const own = !args.includes("--others");
    const model = flag("--model");
    const app = createApp({ ...base, pollMs: 0 });
    const body = await app.starterSlots(addresses, { model, own });
    console.log(JSON.stringify({
      summary: body.summary,
      notes: body.notes,
      slots: body.slots.map((s) => ({
        name: s.name, miner: s.miner, endpoint: s.endpoint, model: s.model, operator: s.operator,
        ready: s.ready, waiting: s.waiting, inProgress: s.inProgress,
        minEscrowFlop: s.minEscrowFlop, offerMinEscrowFlop: s.offerMinEscrowFlop,
        starterMaxFlop: s.starterMaxFlop, status: s.status,
        remainingCapacity: s.remainingCapacity, capacityPublished: s.capacityPublished,
        recommended: s.recommended, note: s.note,
      })),
      accounts: body.accounts,
    }, null, 2));
  } else {
    const own = !args.includes("--others");
    const app = createApp({ ...base, pollMs: 0 });
    const o = await app.overview(addresses, { own });
    console.log(JSON.stringify({
      faucet: { state: o.faucet.state, reasons: o.faucet.reasons, agent: o.faucet.agent, pendingGrants: o.faucet.pendingGrants },
      accounts: o.vouchers.accounts.map((a) => ({ address: a.address, freeFlop: a.freeFlop, agentVouchers: a.agentVouchers, nudge: { kind: a.nudge.kind, message: a.nudge.message, maxFlop: a.nudge.maxFlop, miner: a.nudge.miner?.name } })),
      invalid: o.addresses.invalid,
      openStuckReports: o.reports.reports?.filter((r) => r.state === "open").length ?? null,
    }, null, 2));
  }
}
