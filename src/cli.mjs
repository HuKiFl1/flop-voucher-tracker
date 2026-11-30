#!/usr/bin/env node
// flop-voucher-tracker check <ss58,...>  — prints vouchers, faucet state and a spend nudge as JSON.
// Read-only. For agents and cron jobs; the same data the UI shows.
import { createApp, defaultConfig } from "../server/app.mjs";
const args = process.argv.slice(2).filter((a) => a !== "check");
if (!args.length || args.includes("-h") || args.includes("--help")) {
  console.log("usage: flop-voucher-tracker check <ss58>[,<ss58>...] [--others]\n  --others  treat the addresses as not yours (skip the self-pay check between them)");
  process.exit(args.length ? 0 : 2);
}
const own = !args.includes("--others");
const app = createApp({ ...defaultConfig(), pollMs: 0 });
const o = await app.overview(args.filter((a) => !a.startsWith("--")).join(","), { own });
console.log(JSON.stringify({
  faucet: { state: o.faucet.state, reasons: o.faucet.reasons, agent: o.faucet.agent, pendingGrants: o.faucet.pendingGrants },
  accounts: o.vouchers.accounts.map((a) => ({ address: a.address, freeFlop: a.freeFlop, agentVouchers: a.agentVouchers, nudge: { kind: a.nudge.kind, message: a.nudge.message, maxFlop: a.nudge.maxFlop, miner: a.nudge.miner?.name } })),
  invalid: o.addresses.invalid,
  openStuckReports: o.reports.reports?.filter((r) => r.state === "open").length ?? null,
}, null, 2));
