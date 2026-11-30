#!/usr/bin/env node
import { createApp, defaultConfig } from "./app.mjs";

const demo = process.env.DEMO === "1";
const cfg = defaultConfig();
let fetchImpl = globalThis.fetch;
if (demo) {
  const { demoFetch } = await import("../src/demo-fixtures.mjs");
  fetchImpl = demoFetch();
  cfg.dataDir = `${cfg.dataDir}/demo`;
}
const app = createApp(cfg, { fetchImpl });
if (demo && app.history.length === 0) {
  // A short invented history so the timeline has something to show.
  const t = Date.now();
  const seed = [[-6.5, "open"], [-5.2, "degraded", ["/health reports ready=false"]], [-4.9, "open"], [-2.1, "closed", ["Faucet status is \"busy\""]], [-1.8, "open"]];
  for (const [h, state, reasons = []] of seed) app.history.push({ at: t + h * 3600e3, state, pendingGrants: 16, usedPct: 2.8, reasons });
}
const addr = await app.start();
console.log(`flop-voucher-tracker${demo ? " (demo data)" : ""} on http://${addr.address}:${addr.port} — read-only; faucet probe every ${cfg.pollMs / 1000}s`);
