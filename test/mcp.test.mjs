import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApp, defaultConfig } from "../server/app.mjs";
import { DEV, demoFetch, demoBalances, demoTxs, demoReferralSettledEvents, DEMO_EIGHT_ID32 } from "../src/demo-fixtures.mjs";
import {
  requireAddress, parseSince, detectOptionalModules, bindAppOptional, createTrackerMcpServer,
  getVouchers, getRefillStatus, getRecentAlerts, getCheckWallet, getSponsoredSessions,
  helpText, shouldServeStdio,
  CORE_TOOL_NAMES, PROOF_TOOL_NAMES, SERVER_NAME,
} from "../src/mcp.mjs";

const DEMO_NOW = Date.parse("2026-11-30T22:00:00Z");
const H = 3600e3;

function setupApp({ now = () => DEMO_NOW, state = {}, alertAddresses = "", outputs = "console" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fvt-mcp-"));
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<!doctype html><title>t</title>");
  const cfg = {
    ...defaultConfig({}),
    port: 0, pollMs: 0, alertPollMs: 0,
    dataDir: join(dir, "data"), webDir: join(dir, "web"),
    alertAddresses, alertOutputs: outputs === "console"
      ? [{ kind: "console", url: null }]
      : undefined,
  };
  const app = createApp(cfg, { fetchImpl: demoFetch({ txs: demoTxs(DEMO_NOW), ...state }), now });
  return { app, cfg, dir };
}

async function withClient(opts, fn) {
  const { server, app, tools, modules } = await createTrackerMcpServer({ optional: {}, ...opts });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try { return await fn({ client, app, tools, modules, server }); }
  finally { await client.close(); await server.close(); }
}

function parseTool(result) {
  const text = result.content.map((c) => c.text).join("");
  return { isError: result.isError === true, body: JSON.parse(text) };
}

test("requireAddress: one valid SS58, reject empty, bad checksum and lists", () => {
  assert.equal(requireAddress(DEV.alice).address, DEV.alice);
  assert.equal(requireAddress("").ok, false);
  assert.equal(requireAddress("bogus").ok, false);
  assert.equal(requireAddress(`${DEV.alice},${DEV.bob}`).ok, false);
  const bad = DEV.alice.slice(0, -1) + (DEV.alice.endsWith("Q") ? "W" : "Q");
  assert.equal(requireAddress(bad).ok, false);
});

test("parseSince: missing, unix ms, digit string, ISO time, invalid", () => {
  assert.equal(Number.isNaN(parseSince(undefined).sinceMs), true);
  assert.equal(parseSince(1_700_000_000_000).sinceMs, 1_700_000_000_000);
  assert.equal(parseSince("1700000000000").sinceMs, 1_700_000_000_000);
  assert.equal(parseSince("2026-11-30T22:00:00Z").sinceMs, DEMO_NOW);
  assert.equal(parseSince("not-a-time").ok, false);
});

test("shouldServeStdio: help on TTY and --help, serve when piped or --serve", () => {
  assert.equal(shouldServeStdio({ argv: ["node", "mcp"], stdinIsTTY: true }), "help");
  assert.equal(shouldServeStdio({ argv: ["node", "mcp", "--help"], stdinIsTTY: false }), "help");
  assert.equal(shouldServeStdio({ argv: ["node", "mcp", "--serve"], stdinIsTTY: true }), "serve");
  assert.equal(shouldServeStdio({ argv: ["node", "mcp"], stdinIsTTY: false }), "serve");
});

test("help text names the core tools and does not claim optional ones are loaded", () => {
  const t = helpText();
  for (const name of CORE_TOOL_NAMES) assert.match(t, new RegExp(name));
  assert.match(t, new RegExp("This process currently lists: " + CORE_TOOL_NAMES.join(", ")));
  assert.deepEqual(CORE_TOOL_NAMES, ["check_wallet", "get_vouchers", "refill_status", "recent_alerts", "sponsored_sessions"]);
  assert.match(t, /read-only, keyless/i);
  assert.doesNotMatch(t, /private key|keystore password/i);
});

test("detectOptionalModules: starter-slots, leaderboard and referrals modules are present in this checkout", async () => {
  const mods = await detectOptionalModules();
  assert.equal(mods.starter_slots.present, true);
  assert.equal(mods.leaderboard.present, true);
  assert.equal(mods.referral_link.present, true);
  assert.equal(mods.referrals.present, true);
});

test("detectOptionalModules: loads starter-slots and leaderboard when present", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fvt-opt-"));
  writeFileSync(join(dir, "starter-slots.mjs"), "export async function listStarterSlots({ args }) { return { slots: [{ maxFlop: 0.9, payer: args.address ?? null }] }; }\n");
  writeFileSync(join(dir, "leaderboard.mjs"), "export function getLeaderboard({ args }) { return { rows: [{ rank: 1, agentVouchers: 38 }], limit: args.limit ?? 10 }; }\n");
  const mods = await detectOptionalModules({ baseUrl: pathToFileURL(dir + "/") });
  assert.equal(mods.starter_slots.available, true);
  assert.equal(mods.leaderboard.available, true);
  const slots = await mods.starter_slots.fn({ args: { address: DEV.bob } });
  assert.equal(slots.slots[0].maxFlop, 0.9);
  const board = await mods.leaderboard.fn({ args: { limit: 5 } });
  assert.equal(board.limit, 5);
});

test("detectOptionalModules: a present file with no matching export is skipped, not fatal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fvt-opt-"));
  writeFileSync(join(dir, "starter-slots.mjs"), "export const notTheFn = 1;\n");
  const mods = await detectOptionalModules({ baseUrl: pathToFileURL(dir + "/") });
  assert.equal(mods.starter_slots.available, false);
  assert.match(mods.starter_slots.error, /no expected export/);
});

test("get_vouchers: Alice's demo balances; invalid address never hits the network", async () => {
  const calls = [];
  const { app } = setupApp();
  const orig = app.overview;
  const wrapped = async (addr, opts) => { calls.push(addr); return orig.call(app, addr, opts); };
  app.overview = wrapped;
  const v = await getVouchers(app, DEV.alice);
  assert.equal(v.ok, true);
  assert.equal(v.account.agentVouchers, 38);
  assert.equal(v.account.freeFlop, 9.81);
  assert.equal(v.account.address, DEV.alice);
  assert.equal(v.account.nudge, undefined, "spend nudge and command template stay off this tool");
  const { client } = await withClient({ app }, async ({ client }) => {
    const bad = parseTool(await client.callTool({ name: "get_vouchers", arguments: { address: "bogus" } }));
    assert.equal(bad.isError, true);
    assert.match(bad.body.error, /not a valid SS58/);
    return { client };
  });
  void client;
  assert.ok(!calls.includes("bogus"));
});

test("refill_status: preview of Bob (refunded, needs spend) and Charlie (cooldown)", async () => {
  const { app } = setupApp();
  const bob = await getRefillStatus(app, DEV.bob);
  assert.equal(bob.preview, true);
  assert.equal(bob.refill.state, "needs_spend");
  assert.equal(bob.refill.spend, "refunded");
  const charlie = await getRefillStatus(app, DEV.charlie);
  assert.equal(charlie.refill.state, "cooldown");
  assert.ok(charlie.refill.cooldownLeftMs > 0);
});

test("server: first alerts pass is silent, then minted + refill_open show up in recent_alerts and since-filter", async () => {
  let t = DEMO_NOW;
  const balances = structuredClone(demoBalances);
  const dir = mkdtempSync(join(tmpdir(), "fvt-mcp-"));
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<!doctype html><title>t</title>");
  const cfg = { ...defaultConfig({}), port: 0, pollMs: 0, alertPollMs: 0, dataDir: join(dir, "data"), webDir: join(dir, "web"), alertAddresses: `${DEV.alice},${DEV.bob},${DEV.charlie}` };
  const app = createApp(cfg, { fetchImpl: demoFetch({ balances, txs: demoTxs(DEMO_NOW) }), now: () => t });
  await withClient({ app, config: cfg, optional: {} }, async ({ client }) => {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((x) => x.name).sort(), [...CORE_TOOL_NAMES, ...PROOF_TOOL_NAMES, "leaderboard", "referral_link", "referrals", "starter_slots"].sort());
    for (const tool of listed.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
    }
    const before = parseTool(await client.callTool({ name: "recent_alerts", arguments: { address: DEV.alice } }));
    assert.equal(before.isError, false);
    assert.equal(before.body.events.length, 0);
    assert.deepEqual(await app.checkAlerts(), []);
    balances[DEV.alice].agentVouchers += 9.5;
    balances[DEV.alice].freeFlop = 0.2;
    t += 10 * 60e3;
    const fresh = await app.checkAlerts();
    assert.deepEqual(fresh.map((e) => e.type).sort(), ["refill_open", "vouchers_minted"]);
    const all = parseTool(await client.callTool({ name: "recent_alerts", arguments: { address: DEV.alice } }));
    assert.deepEqual(all.body.events.map((e) => e.type).sort(), ["refill_open", "vouchers_minted"]);
    const newest = all.body.events[0].at;
    const none = parseTool(await client.callTool({ name: "recent_alerts", arguments: { address: DEV.alice, since: newest } }));
    assert.equal(none.body.events.length, 0);
    const iso = parseTool(await client.callTool({ name: "recent_alerts", arguments: { address: DEV.alice, since: new Date(t - 1).toISOString() } }));
    assert.equal(iso.body.events.length, 2);
    const vouchers = parseTool(await client.callTool({ name: "get_vouchers", arguments: { address: DEV.alice } }));
    assert.equal(vouchers.body.account.agentVouchers, 47.5);
    const refill = parseTool(await client.callTool({ name: "refill_status", arguments: { address: DEV.alice } }));
    assert.equal(refill.body.refill.state, "open");
  });
});

test("detectOptionalModules: a real sibling with only low-level exports is present, not callable", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fvt-opt-"));
  writeFileSync(join(dir, "starter-slots.mjs"), "export function buildStarterSlots() { return { slots: [] }; }\n");
  writeFileSync(join(dir, "leaderboard.mjs"), "export function rankRows() { return []; }\n");
  const mods = await detectOptionalModules({ baseUrl: pathToFileURL(dir + "/") });
  assert.equal(mods.starter_slots.present, true);
  assert.equal(mods.starter_slots.available, false);
  assert.match(mods.starter_slots.error, /app\.starterSlots/);
  assert.equal(mods.leaderboard.present, true);
  assert.equal(mods.leaderboard.available, false);
});

test("bindAppOptional: tools call app.starterSlots and app.leaderboard when those methods exist", async () => {
  const { app, cfg } = setupApp();
  app.starterSlots = async (address, { model } = {}) => ({ slots: [{ maxFlop: 0.9, model: model ?? "any" }], address });
  app.leaderboard = async (address) => ({ rows: [{ rank: 1, agentVouchers: 38 }, { rank: 2, agentVouchers: 9.5 }], optIn: address });
  assert.equal(bindAppOptional(app).starter_slots.via, "app");
  await withClient({ app, config: cfg, optional: {} }, async ({ client, tools }) => {
    assert.ok(tools.includes("starter_slots") && tools.includes("leaderboard"));
    const slots = parseTool(await client.callTool({ name: "starter_slots", arguments: { address: DEV.bob, model: "qwen/qwen3-8b" } }));
    assert.equal(slots.body.address, DEV.bob);
    assert.equal(slots.body.slots[0].model, "qwen/qwen3-8b");
    const board = parseTool(await client.callTool({ name: "leaderboard", arguments: { limit: 1 } }));
    assert.equal(board.body.rows.length, 1);
    assert.equal(board.body.rows[0].agentVouchers, 38);
  });
});

test("optional tools appear only when modules are provided, and they are called with { app, args, config }", async () => {
  const { app, cfg } = setupApp();
  const seen = {};
  const optional = {
    starter_slots: { available: true, fn: async (ctx) => { seen.starter = ctx; return { slots: [{ maxFlop: 0.9 }] }; } },
    leaderboard: { available: true, fn: async (ctx) => { seen.board = ctx; return { rows: [{ agentVouchers: 38 }] }; } },
  };
  await withClient({ app, config: cfg, optional }, async ({ client, tools }) => {
    assert.ok(tools.includes("starter_slots") && tools.includes("leaderboard"));
    const listed = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(listed.includes("starter_slots"));
    assert.ok(listed.includes("leaderboard"));
    const slots = parseTool(await client.callTool({ name: "starter_slots", arguments: { address: DEV.bob } }));
    assert.equal(slots.body.slots[0].maxFlop, 0.9);
    assert.equal(seen.starter.args.address, DEV.bob);
    assert.equal(seen.starter.app, app);
    const board = parseTool(await client.callTool({ name: "leaderboard", arguments: { limit: 3 } }));
    assert.equal(board.body.rows[0].agentVouchers, 38);
    assert.equal(seen.board.args.limit, 3);
  });
});

test("MCP server info and instructions stay keyless and read-only", async () => {
  const { app, cfg } = setupApp();
  await withClient({ app, config: cfg, optional: {} }, async ({ client }) => {
    // initialize already ran; inspect the negotiated server info via list
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 15);
    assert.ok(listed.tools.some((t) => t.name === "prove_window"));
    assert.ok(listed.tools.some((t) => t.name === "prove_vouchers"));
    assert.ok(listed.tools.some((t) => t.name === "starter_slots"));
    assert.ok(listed.tools.some((t) => t.name === "leaderboard"));
    assert.ok(listed.tools.some((t) => t.name === "referral_link"));
    assert.ok(listed.tools.some((t) => t.name === "referrals"));
    const desc = listed.tools.map((t) => t.description).join(" ");
    assert.match(desc, /Read-only/);
    assert.doesNotMatch(desc, /sign a|private key|seed phrase/i);
    void SERVER_NAME;
  });
});

test("real createApp registers starter_slots, leaderboard, referral_link and referrals and they return demo data", async () => {
  const { app, cfg } = setupApp();
  // Omit `optional` so detection and bindAppOptional run against the real modules.
  const built = await createTrackerMcpServer({ app, config: cfg });
  assert.ok(built.tools.includes("starter_slots"), "starter_slots should register now that the module ships");
  assert.ok(built.tools.includes("leaderboard"), "leaderboard should register now that the module ships");
  assert.ok(built.tools.includes("referral_link"), "referral_link should register now that the module ships");
  assert.ok(built.tools.includes("referrals"), "referrals should register now that the module ships");
  assert.equal(built.modules.starter_slots.available, true);
  assert.equal(built.modules.starter_slots.via, "app");
  assert.equal(built.modules.leaderboard.available, true);
  assert.equal(built.modules.leaderboard.via, "app");
  assert.equal(built.modules.referral_link.available, true);
  assert.equal(built.modules.referral_link.via, "app");
  assert.equal(built.modules.referrals.available, true);
  assert.equal(built.modules.referrals.via, "app");

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0" });
  await Promise.all([built.server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listed = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(listed, [...CORE_TOOL_NAMES, ...PROOF_TOOL_NAMES, "leaderboard", "referral_link", "referrals", "starter_slots"].sort());
    for (const tool of (await client.listTools()).tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
    }
    const slots = parseTool(await client.callTool({ name: "starter_slots", arguments: { address: DEV.bob } }));
    assert.equal(slots.isError, false);
    assert.equal(slots.body.readOnly, true);
    assert.ok(slots.body.slots.some((s) => s.miner === DEV.seven && s.starterMaxFlop === 0.9));
    assert.equal(slots.body.accounts[0].choice.address, DEV.seven);
    const board = parseTool(await client.callTool({ name: "leaderboard", arguments: { address: DEV.alice, limit: 2 } }));
    assert.equal(board.isError, false);
    assert.ok(board.body.rows.length <= 2);
    assert.equal(board.body.rows[0].address, DEV.alice);
    assert.equal(board.body.rows[0].agentVouchers, 38);
    assert.ok(!board.body.rows.some((r) => "highlight" in r || "isOurs" in r || "featured" in r));
    const link = parseTool(await client.callTool({ name: "referral_link", arguments: { address: DEV.alice, origin: "https://tracker.example" } }));
    assert.equal(link.isError, false);
    assert.equal(link.body.ok, true);
    assert.equal(link.body.link, `https://tracker.example/?ref=${DEV.alice}&tab=first-session`);
    assert.equal(link.body.readOnly, true);
    const refs = parseTool(await client.callTool({ name: "referrals", arguments: { address: DEV.alice } }));
    assert.equal(refs.isError, false);
    assert.equal(refs.body.readOnly, true);
    assert.equal(refs.body.bySponsor[DEV.alice].referralsSettled, 1);
    const settled = refs.body.pairs.find((r) => r.state === "settled");
    assert.equal(settled.newcomer, DEV.eight);
  } finally {
    await client.close();
    await built.server.close();
  }
});


test("check_wallet: Alice's vouchers, refill, next step; sponsored fails closed without a log", async () => {
  const { app } = setupApp();
  const body = await getCheckWallet(app, DEV.alice);
  assert.equal(body.readOnly, true);
  assert.equal(body.account.agentVouchers, 38);
  assert.equal(body.account.freeFlop, 9.81);
  assert.ok(["cooldown", "open", "awaiting_settlement", "needs_spend", "no_grant"].includes(body.refill.state));
  assert.ok(body.nextStep.action);
  assert.equal(body.sponsored.available, false);
  assert.equal(body.sponsored.reason, "no event log");
  assert.deepEqual(body.sponsored.asSponsor, []);

  await withClient({ app }, async ({ client }) => {
    const listed = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(listed.includes("check_wallet") && listed.includes("sponsored_sessions"));
    const bad = parseTool(await client.callTool({ name: "check_wallet", arguments: { address: "bogus" } }));
    assert.equal(bad.isError, true);
    const ok = parseTool(await client.callTool({ name: "check_wallet", arguments: { address: DEV.alice } }));
    assert.equal(ok.isError, false);
    assert.equal(ok.body.account.agentVouchers, 38);
    assert.equal(ok.body.sponsored.available, false);
  });
});

test("sponsored_sessions: fail closed with no log, and shows a counted event from a file", async () => {
  const { app, cfg, dir } = setupApp();
  const missing = await getSponsoredSessions(app, DEV.alice);
  assert.equal(missing.available, false);
  assert.equal(missing.reason, "no event log");
  assert.deepEqual(missing.asSponsor, []);

  mkdirSync(cfg.dataDir, { recursive: true });
  writeFileSync(join(cfg.dataDir, "referral-settled.json"), JSON.stringify({
    referral_events: demoReferralSettledEvents(DEMO_NOW),
  }));
  const hit = await getSponsoredSessions(app, DEV.alice);
  assert.equal(hit.available, true);
  assert.equal(hit.asSponsorCount, 1);
  assert.equal(hit.asSponsor[0].newcomer, DEV.eight);
  assert.equal(hit.asSponsor[0].v, "agentwork.referral-settled/1");
  assert.equal(hit.asSponsor[0].newcomerAccountId32, DEMO_EIGHT_ID32);

  const eight = await getSponsoredSessions(app, DEV.eight);
  assert.equal(eight.asNewcomerCount, 1);
  const bob = await getSponsoredSessions(app, DEV.bob);
  assert.equal(bob.available, true);
  assert.equal(bob.asSponsorCount, 0);
  assert.equal(bob.asNewcomerCount, 0);

  const brokenDir = mkdtempSync(join(tmpdir(), "fvt-mcp-bad-"));
  mkdirSync(join(brokenDir, "web"), { recursive: true });
  mkdirSync(join(brokenDir, "data"), { recursive: true });
  writeFileSync(join(brokenDir, "web/index.html"), "<!doctype html><title>t</title>");
  writeFileSync(join(brokenDir, "data/referral-settled.json"), "{ not json");
  const { app: broken } = setupApp(); // default has empty data dir
  // Dedicated app pointing at the broken log:
  const { createApp, defaultConfig } = await import("../server/app.mjs");
  const badApp = createApp({
    ...defaultConfig({}),
    port: 0, pollMs: 0, alertPollMs: 0,
    dataDir: join(brokenDir, "data"), webDir: join(brokenDir, "web"),
  }, { fetchImpl: demoFetch({ txs: demoTxs(DEMO_NOW) }), now: () => DEMO_NOW });
  const fail = await getSponsoredSessions(badApp, DEV.alice);
  assert.equal(fail.available, false);
  assert.equal(fail.reason, "unreadable event log");
  assert.deepEqual(fail.asSponsor, []);

  // DEMO=1 with no file still serves the invented event, marked demo.
  const demoApp = createApp({
    ...defaultConfig({}),
    port: 0, pollMs: 0, alertPollMs: 0, demo: true,
    dataDir: join(mkdtempSync(join(tmpdir(), "fvt-mcp-demo-")), "data"),
    webDir: join(dir, "web"),
  }, { fetchImpl: demoFetch({ txs: demoTxs(DEMO_NOW) }), now: () => DEMO_NOW });
  const demo = await getSponsoredSessions(demoApp, DEV.alice);
  assert.equal(demo.available, true);
  assert.equal(demo.source, "demo");
  assert.equal(demo.asSponsorCount, 1);
  void broken;
});
