#!/usr/bin/env node
// flop-voucher-tracker check  <ss58,...>  — vouchers, faucet state and a spend nudge as JSON.
// flop-voucher-tracker alerts <ss58,...>  — one alert pass (cron-friendly): prints refill status,
//   sends any new events to ALERT_OUTPUTS (default: console). State is kept in DATA_DIR, so
//   the first run only records a baseline and later runs report what changed.
// Read-only and keyless.
import { createApp, defaultConfig } from "../server/app.mjs";
import { parseOutputs } from "./alerts.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const usage = () => {
  console.log("usage:\n  flop-voucher-tracker check <ss58>[,<ss58>...] [--others]\n  flop-voucher-tracker alerts <ss58>[,<ss58>...]\n  flop-voucher-tracker mcp [--serve]\n\n  --others  treat the addresses as not yours (skip the self-pay check between them)\n  ALERT_OUTPUTS=console,webhook=https://...,ntfy=https://ntfy.sh/<topic>\n  mcp       stdio MCP server (read-only). Prints help on a terminal; pass --serve to force stdio.");
};
if (!cmd || cmd === "-h" || cmd === "--help") { usage(); process.exit(cmd ? 0 : 2); }

if (cmd === "mcp") {
  const { startMcp } = await import("./mcp.mjs");
  const out = await startMcp({ argv: process.argv });
  // Help (or a terminal with no --serve) already printed and can exit.
  // Stdio serve must keep this process alive; exiting here would close the server.
  if (out.mode !== "serve") process.exit(0);
} else {
  // Backwards compatible: `cli <addr>` means `cli check <addr>`.
  const sub = cmd === "alerts" || cmd === "check" ? cmd : "check";
  const args = sub === cmd ? rest : [cmd, ...rest];
  const addresses = args.filter((a) => !a.startsWith("--")).join(",");
  if (!addresses) { usage(); process.exit(2); }

  const base = defaultConfig();
  if (sub === "alerts") {
    const app = createApp({ ...base, pollMs: 0, alertAddresses: addresses, alertOutputs: parseOutputs(process.env.ALERT_OUTPUTS ?? "console") });
    const fresh = await app.checkAlerts(addresses);
    const feed = await app.alertsFeed(addresses, NaN);
    console.log(JSON.stringify({
      newEvents: fresh.map((e) => ({ type: e.type, address: e.address, title: e.title, delivered: e.delivery?.map((d) => ({ kind: d.kind, ok: d.ok })) })),
      wallets: feed.wallets.map((w) => ({ address: w.address, agentVouchers: w.agentVouchers, freeFlop: w.freeFlop, refill: { state: w.refill.state, label: w.refill.label, opensAt: w.refill.opensAt ? new Date(w.refill.opensAt).toISOString() : null, spend: w.refill.spend } })),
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
