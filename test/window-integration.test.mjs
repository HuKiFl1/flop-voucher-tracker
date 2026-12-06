// 0.10.0 wiring: app, MCP tool, HTTP route, hosted limits and the CLI for
// window proofs, over the synthetic linked chain. No network.
import { test } from "node:test";
import { synEnv } from "./helpers/synthetic-chain-spec.mjs";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApp, defaultConfig } from "../server/app.mjs";
import { attachHostedRoutes } from "../server/mcp-http.mjs";
import { createTrackerMcpServer } from "../src/mcp.mjs";
import { demoFetch } from "../src/demo-fixtures.mjs";
import { makeWindowChain, windowRpc, credit, ALICE } from "./helpers/synthetic-window.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const A = "https://rpc-w.synthetic.example";
const B = "https://rpc-v.synthetic.example";

function setup({ cross = [], extra = {}, spec = { credits: { 105: [credit("i1")] } } } = {}) {
  const chain = makeWindowChain(spec);
  const a = windowRpc(chain, { url: A });
  const b = windowRpc(chain, { url: B });
  const fetchImpl = async (u, init) => (String(u).startsWith(B) ? b.fetchImpl(u, init) : a.fetchImpl(u, init));
  const dir = mkdtempSync(join(tmpdir(), "fvt-win-"));
  const cfg = { ...defaultConfig({}), port: 0, pollMs: 0, alertPollMs: 0, dataDir: join(dir, "d"), rpcUrl: A, crossRpcUrls: cross, ...extra };
  return { app: createApp(cfg, { fetchImpl, now: () => 1_765_000_000_000 }), chain, dir };
}

test("app.proveWindow + app.verify: every_block finds the transient credit; two nodes confirm", async () => {
  const { app } = setup({ cross: [B] });
  const c = await app.proveWindow(ALICE, { from: 100, everyBlock: true });
  assert.equal(c.result.gap, "not_empty");
  assert.equal(c.sources.length, 2);
  const v = await app.verify(c, { requireSources: 2 });
  assert.equal(v.verdict, "valid");
  assert.equal(v.finality_sources.confirmed, 2);
  const off = await app.verify(c, { offline: true });
  assert.equal(off.verdict, "proof_valid_finality_unchecked");
});

test("app: bad input is refused; the every_block cap is per server (WINDOW_MAX_DENSE_BLOCKS)", async () => {
  const { app } = setup({ extra: { windowMaxDenseBlocks: 4 } });
  await assert.rejects(() => app.proveWindow("nope"), /SS58/);
  await assert.rejects(() => app.proveWindow(ALICE, { rpcUrls: ["http://rpc.example"] }), /rpc url/);
  await assert.rejects(() => app.proveWindow(ALICE, { from: 100, everyBlock: true }), /at most 4 blocks/);
  const ok = await app.proveWindow(ALICE, { from: 107, everyBlock: true });
  assert.equal(ok.result.proven_blocks, 4);
  assert.equal(defaultConfig({ WINDOW_MAX_DENSE_BLOCKS: "16" }).windowMaxDenseBlocks, 16);
  assert.equal(defaultConfig({ WINDOW_MAX_DENSE_BLOCKS: "99999" }).windowMaxDenseBlocks, 120);
});

test("MCP prove_window -> verify_citation", async () => {
  const { app } = setup();
  const { server, tools } = await createTrackerMcpServer({ app, optional: {} });
  assert.ok(tools.includes("prove_window"));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = JSON.parse((await client.callTool({ name: "prove_window", arguments: { address: ALICE, from: 100, every_block: true } })).content[0].text);
    assert.equal(r.citation.result.gap, "not_empty");
    assert.equal(r.provenance.data_path.tool, "prove_window");
    const v = JSON.parse((await client.callTool({ name: "verify_citation", arguments: { citation: r.citation } })).content[0].text);
    assert.equal(v.verdict, "valid");
    const bad = await client.callTool({ name: "prove_window", arguments: { address: "nope" } });
    assert.equal(bad.isError, true);
  } finally { await client.close(); await server.close(); }
});

test("HTTP /api/prove-window answers a citation, 400 on bad input", async () => {
  const { app } = setup();
  const addr = await app.start();
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const r = await fetch(`${base}/api/prove-window?address=${ALICE}&from=100&every_block=1`);
    assert.equal(r.status, 200);
    const c = await r.json();
    assert.equal(c.result.coverage, "every_block");
    assert.equal((await fetch(`${base}/api/prove-window?address=bad`)).status, 400);
    assert.equal((await fetch(`${base}/api/prove-window?address=${ALICE}&from=110&to=100`)).status, 400);
  } finally { await app.stop(); }
});

test("hosted: a window proof costs 10 limiter hits", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fvt-winh-"));
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<!doctype html><title>t</title>");
  const config = { ...defaultConfig({}), port: 0, pollMs: 0, dataDir: join(dir, "data"), webDir: join(dir, "web") };
  const app = createApp(config, { fetchImpl: demoFetch({}), now: () => Date.parse("2026-11-30T22:00:00Z") });
  attachHostedRoutes(app, { config, rateLimit: 12 });
  const addr = await app.start();
  try {
    const h = { "x-forwarded-for": "198.51.100.31" };
    assert.notEqual((await fetch(`http://127.0.0.1:${addr.port}/api/prove-window?address=bad`, { headers: h })).status, 429);
    assert.equal((await fetch(`http://127.0.0.1:${addr.port}/api/prove-window?address=bad`, { headers: h })).status, 429);
  } finally { await app.stop(); }
});

test("CLI: prove-window is listed; verify exits 3 offline-unchecked and 1 when tampered", async () => {
  const help = execFileSync(process.execPath, ["src/cli.mjs", "--help"], { cwd: root, encoding: "utf8", env: synEnv() });
  assert.match(help, /prove-window <ss58>/);
  const { app, dir } = setup();
  const c = await app.proveWindow(ALICE, { from: 100, everyBlock: true });
  const f = join(dir, "w.json");
  writeFileSync(f, JSON.stringify(c));
  const r = spawnSync(process.execPath, ["src/cli.mjs", "verify", f, "--offline"], { cwd: root, encoding: "utf8", env: synEnv() });
  assert.equal(r.status, 3, r.stdout);
  const t = { ...c, result: { ...c.result, gap: "empty" } };
  writeFileSync(f, JSON.stringify(t));
  const r2 = spawnSync(process.execPath, ["src/cli.mjs", "verify", f, "--offline"], { cwd: root, encoding: "utf8", env: synEnv() });
  assert.equal(r2.status, 1, r2.stdout);
  const r3 = spawnSync(process.execPath, ["src/cli.mjs", "prove-window", ALICE, "--from", "zz"], { cwd: root, encoding: "utf8", env: synEnv() });
  assert.equal(r3.status, 2);
});
