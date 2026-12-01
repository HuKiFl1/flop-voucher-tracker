#!/usr/bin/env node
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createApp, defaultConfig } from "./app.mjs";
import { parseOutputs } from "../src/alerts.mjs";
import { attachHostedRoutes } from "./mcp-http.mjs";

const demo = process.env.DEMO === "1";
const cfg = defaultConfig();
// Render sets RENDER_EXTERNAL_URL to the service's public origin; use it for ?ref= links unless TRACKER_ORIGIN is set.
if (!process.env.TRACKER_ORIGIN && !process.env.FLOP_TRACKER_ORIGIN && /^https:\/\//.test(process.env.RENDER_EXTERNAL_URL ?? "")) cfg.trackerOrigin = process.env.RENDER_EXTERNAL_URL.replace(/\/$/, "");
let fetchImpl = globalThis.fetch;
let demoState = null;
let fx = null;
if (demo) {
  fx = await import("../src/demo-fixtures.mjs");
  demoState = { balances: structuredClone(fx.demoBalances), txs: fx.demoTxs(Date.now()), sink: [] };
  fetchImpl = fx.demoFetch(demoState);
  cfg.dataDir = `${cfg.dataDir}/demo`;
  cfg.alertAddresses = cfg.alertAddresses || [fx.DEV.alice, fx.DEV.bob, fx.DEV.charlie].join(",");
  cfg.leaderboardAddresses = cfg.leaderboardAddresses || [fx.DEV.alice, fx.DEV.bob, fx.DEV.charlie].join(",");
  // A 3h-old baseline so the Leaderboard tab has movement to show on first load.
  const snapFile = join(cfg.dataDir, "leaderboard-snapshot.json");
  if (!existsSync(snapFile)) {
    const at = Date.now() - 3 * 3600e3;
    const baseline = {
      [fx.DEV.alice]: { rank: 2, agentVouchers: 28.5, settledSessions: 3 },
      [fx.DEV.bob]: { rank: 5, agentVouchers: 0, settledSessions: 0 },
      [fx.DEV.charlie]: { rank: 3, agentVouchers: 9.5, settledSessions: 1 },
      [fx.DEV.eve]: { rank: 1, agentVouchers: 22, settledSessions: 2 },
      [fx.DEV.ferdie]: { rank: 4, agentVouchers: 4.5, settledSessions: 1 },
    };
    mkdirSync(cfg.dataDir, { recursive: true });
    writeFileSync(snapFile, JSON.stringify({ at, baselineAt: at, baseline, current: baseline }));
  }
  if (!process.env.ALERT_OUTPUTS) cfg.alertOutputs = parseOutputs("console,webhook=https://hooks.example/demo,ntfy=https://ntfy.example/demo-topic");
  cfg.alertPollMs = 0;
}
// In demo mode the baseline check runs on a clock set a little in the past, so the
// second check falls outside the API caches and sees the changed demo data.
let clockOffset = demo ? -61_000 : 0;
const app = createApp(cfg, { fetchImpl, now: () => Date.now() + clockOffset });
if (demo) {
  if (app.history.length === 0) {
    // A short invented history so the timeline has something to show.
    const t = Date.now();
    const seed = [[-6.5, "open"], [-5.2, "degraded", ["/health reports ready=false"]], [-4.9, "open"], [-2.1, "closed", ["Faucet status is \"busy\""]], [-1.8, "open"]];
    for (const [h, state, reasons = []] of seed) app.history.push({ at: t + h * 3600e3, state, pendingGrants: 16, usedPct: 2.8, reasons });
  }
  if (app.alertState.events.length === 0) {
    // Baseline, then a settled session for Alice and a timeout for Bob, so the alert feed has events.
    await app.checkAlerts(cfg.alertAddresses, { send: false });
    clockOffset = 0;
    demoState.balances[fx.DEV.alice].agentVouchers += 9.5;
    demoState.balances[fx.DEV.alice].freeFlop = 0.31;
    demoState.txs[fx.DEV.bob].unshift({ hash: "0xdemo", section: "computeChannel", method: "timeout", sender: fx.DEV.bob, params: [], success: true, timestamp: Date.now() - 60e3 });
    await app.checkAlerts(cfg.alertAddresses);
  }
}
// Hosted copy: REMOTE_MCP=1 adds POST /mcp (stateless streamable HTTP, read-only tools).
// RATE_LIMIT_PER_MIN (default 30 per client) fronts /mcp and /api/prove either way.
if (process.env.REMOTE_MCP === "1" || process.env.RATE_LIMIT_PER_MIN) {
  attachHostedRoutes(app, { config: cfg, remoteMcp: process.env.REMOTE_MCP === "1", rateLimit: Number(process.env.RATE_LIMIT_PER_MIN ?? 30), trustProxy: process.env.TRUST_PROXY !== "0" });
}
const addr = await app.start();
console.log(`flop-voucher-tracker${demo ? " (demo data)" : ""} on http://${addr.address}:${addr.port} — read-only; faucet probe every ${cfg.pollMs / 1000}s${cfg.alertAddresses && !demo ? `; alerts every ${cfg.alertPollMs / 1000}s` : ""}`);
