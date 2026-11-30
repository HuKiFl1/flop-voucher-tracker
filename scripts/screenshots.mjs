#!/usr/bin/env node
// Captures README screenshots from a running server (default: demo data on :8788).
//   DEMO=1 PORT=8788 node server/index.mjs &  then  node scripts/screenshots.mjs
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const base = process.env.BASE_URL ?? "http://127.0.0.1:8788";
const out = process.env.OUT_DIR ?? "docs/screenshots";
const addresses = process.env.ADDRESSES ?? [
  "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
  "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty",
  "5FLSigC9HGRKVhB9FiEo4Y3koPsNmBmLJbpXg2mp1hXcS59Y",
  "5DAAnrj7VHTznn2AWBemMuyBwZWs6FNFjdyVXUeYum3PTXFy",
].join(",");
mkdirSync(out, { recursive: true });

const browser = await chromium.launch();
const shots = [
  ["wallets", "light"], ["wallets", "dark"], ["faucet", "light"], ["miners", "light"], ["stuck", "light"], ["alerts", "light"], ["alerts", "dark"], ["leaderboard", "light"], ["leaderboard", "dark"], ["rules", "light"],
];
for (const [tab, scheme] of shots) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: scheme, reducedMotion: "reduce", deviceScaleFactor: 1 });
  await page.goto(`${base}/?a=${encodeURIComponent(addresses)}&tab=${tab}`, { waitUntil: "networkidle" });
  await page.waitForSelector("table, [role=feed], ol", { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);
  const file = `${out}/${tab}-${scheme}.png`;
  await page.screenshot({ path: file, fullPage: true });
  console.log(file);
  await page.close();
}
await browser.close();
