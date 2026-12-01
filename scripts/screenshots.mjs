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
  ["wallets", "light"], ["wallets", "dark"], ["faucet", "light"], ["miners", "light"], ["stuck", "light"], ["alerts", "light"], ["alerts", "dark"], ["dashboard", "light"], ["dashboard", "dark"], ["leaderboard", "light"], ["leaderboard", "dark"], ["rules", "light"],
];
for (const [tab, scheme] of shots) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: scheme, reducedMotion: "reduce", deviceScaleFactor: 1 });
  await page.goto(`${base}/?a=${encodeURIComponent(addresses)}&tab=${tab}`, { waitUntil: "networkidle" });
  await page.waitForSelector("table, [role=feed], ol, h2, svg", { timeout: 15000 }).catch(() => {});
  if (tab === "dashboard") await page.waitForFunction(() => /60[ ,]?357/.test(document.body.innerText), { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(tab === "dashboard" ? 2000 : 800);
  const file = `${out}/${tab}-${scheme}.png`;
  await page.screenshot({ path: file, fullPage: true });
  console.log(file);
  await page.close();
}
const mobile = [
  ["dashboard-mobile", "light"],
  ["dashboard-mobile", "dark"],
];
for (const [name, scheme] of mobile) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: scheme, reducedMotion: "reduce", deviceScaleFactor: 2 });
  await page.goto(`${base}/dashboard?a=${encodeURIComponent(addresses)}&tab=dashboard`, { waitUntil: "networkidle" });
  await page.waitForSelector("h2, table, [role=feed], svg", { timeout: 15000 }).catch(() => {});
  await page.waitForFunction(() => /60[ ,]?357/.test(document.body.innerText), { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(2000);
  const file = `${out}/${name}-${scheme}.png`;
  await page.screenshot({ path: file, fullPage: true });
  console.log(file);
  await page.close();
}
await browser.close();
