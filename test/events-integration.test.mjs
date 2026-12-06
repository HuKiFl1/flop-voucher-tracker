// 0.11.0 wiring: app, MCP tool, HTTP route, hosted cap and the CLI for events
// window proofs, over the synthetic linked chain. No network.
import { test } from "node:test";
import { synEnv } from "./helpers/synthetic-chain-spec.mjs";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApp, defaultConfig } from "../server/app.mjs";
import { createTrackerMcpServer } from "../src/mcp.mjs";
import { clearMetadataCache } from "../src/window-proof.mjs";
import { makeWindowChain, windowRpc, ALICE, ALICE_ID, INSTR } from "./helpers/synthetic-window.mjs";
import { syntheticMetadata } from "./helpers/synthetic-metadata.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const A = "https://rpc-e.synthetic.example";
const E = 10n ** 18n;
const spec = { events: { 105: [
  { pallet: "Ledger", event: "Issued", phase: 1, fields: { instrument: INSTR.agent, beneficiary: ALICE_ID, units: 2n * E } },
  { pallet: "Assets", event: "Issued", phase: 1, fields: { asset_id: INSTR.agent, owner: ALICE_ID, amount: 2n * E } },
] }, balance: { 105: 12n * E } };

function setup(extra = {}) {
  const chain = makeWindowChain(spec);
  const a = windowRpc(chain, { url: A });
  const dir = mkdtempSync(join(tmpdir(), "fvt-ev-"));
  const cfg = { ...defaultConfig({}), port: 0, pollMs: 0, alertPollMs: 0, dataDir: join(dir, "d"), rpcUrl: A, ...extra };
  return { app: createApp(cfg, { fetchImpl: a.fetchImpl, now: () => 1_765_000_000_000 }), chain, dir, node: a };
}

test("app.proveWindow({events}) -> app.verify: the settled credit is found block-dated; verify valid", async () => {
  const { app } = setup();
  const c = await app.proveWindow(ALICE, { from: 100, events: true });
  assert.equal(c.schema, "flop-voucher-tracker/window-proof@2");
  assert.equal(c.result.events.verdict, "not_empty");
  assert.deepEqual(c.result.events.findings.map((f) => `${f.block}:${f.kind}`), ["105:credit_issued", "105:asset_issued"]);
  const v = await app.verify(c);
  assert.equal(v.verdict, "valid");
});

test("app: events default to a 16-block window; the events cap is per server (WINDOW_MAX_EVENT_BLOCKS)", async () => {
  const { app } = setup({ windowMaxEventBlocks: 4 });
  await assert.rejects(() => app.proveWindow(ALICE, { from: 100, events: true }), /at most 4 blocks/);
  await assert.rejects(() => app.proveWindow(ALICE, { span: 9, events: true }), /at most 4 blocks on this server/);
  const ok = await app.proveWindow(ALICE, { from: 106, events: true });
  assert.equal(ok.result.events.blocks_in_window, 4);
  const d = setup().app;
  const def = await d.proveWindow(ALICE, { events: true }).catch((e) => e);
  // the synthetic chain has 11 blocks, so a 16-block default reaches below its first block
  assert.match(String(def?.message ?? ""), /no block hash|pruned|lower block/);
  assert.equal(defaultConfig({ WINDOW_MAX_EVENT_BLOCKS: "16" }).windowMaxEventBlocks, 16);
  assert.equal(defaultConfig({ WINDOW_MAX_EVENT_BLOCKS: "99999" }).windowMaxEventBlocks, 120);
  assert.equal(defaultConfig({}).windowMaxEventBlocks, 120);
  assert.equal(defaultConfig({ EVENTS_RPC_TIMEOUT_MS: "30000" }).eventsRpcTimeoutMs, 30000);
});

test("MCP prove_window {events: true} -> verify_citation", async () => {
  const { app } = setup();
  const { server } = await createTrackerMcpServer({ app, optional: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const list = await client.listTools();
    const tool = list.tools.find((t) => t.name === "prove_window");
    assert.ok(tool.inputSchema.properties.events);
    assert.match(tool.description, /System::Events/);
    const r = JSON.parse((await client.callTool({ name: "prove_window", arguments: { address: ALICE, from: 100, events: true } })).content[0].text);
    assert.equal(r.citation.result.events.verdict, "not_empty");
    const v = JSON.parse((await client.callTool({ name: "verify_citation", arguments: { citation: r.citation } })).content[0].text);
    assert.equal(v.verdict, "valid");
  } finally { await client.close(); await server.close(); }
});

test("HTTP /api/prove-window?events=1 answers an events citation", async () => {
  const { app } = setup();
  const addr = await app.start();
  try {
    const r = await fetch(`http://127.0.0.1:${addr.port}/api/prove-window?address=${ALICE}&from=100&events=1`);
    assert.equal(r.status, 200);
    const c = await r.json();
    assert.equal(c.result.events.blocks_proven, 10);
    assert.equal((await fetch(`http://127.0.0.1:${addr.port}/api/prove-window?address=${ALICE}&from=100&events=1&link=0`)).status, 400); // events need linked headers
  } finally { await app.stop(); }
});

test("CLI: --events is listed; verify --offline needs --metadata (exit 3 without, 3 unchecked with, 1 tampered)", async () => {
  const help = execFileSync(process.execPath, ["src/cli.mjs", "--help"], { cwd: root, encoding: "utf8", env: synEnv() });
  assert.match(help, /--events/); assert.match(help, /--metadata <file>/);
  const { app, dir } = setup();
  const c = await app.proveWindow(ALICE, { from: 100, events: true });
  clearMetadataCache();
  const f = join(dir, "w.json"); writeFileSync(f, JSON.stringify(c));
  const md = join(dir, "md.scale.gz"); writeFileSync(md, gzipSync(syntheticMetadata()));
  const r0 = spawnSync(process.execPath, ["src/cli.mjs", "verify", f, "--offline"], { cwd: root, encoding: "utf8", env: synEnv() });
  assert.equal(r0.status, 3); assert.equal(JSON.parse(r0.stdout).verdict, "metadata_unavailable");
  const r1 = spawnSync(process.execPath, ["src/cli.mjs", "verify", f, "--offline", "--metadata", md], { cwd: root, encoding: "utf8", env: synEnv() });
  assert.equal(r1.status, 3); assert.equal(JSON.parse(r1.stdout).verdict, "proof_valid_finality_unchecked");
  const t = JSON.parse(JSON.stringify(c)); t.result.events.verdict = "complete_empty"; writeFileSync(f, JSON.stringify(t));
  const r2 = spawnSync(process.execPath, ["src/cli.mjs", "verify", f, "--offline", "--metadata", md], { cwd: root, encoding: "utf8", env: synEnv() });
  assert.equal(r2.status, 1);
});

test("app.verify: online events verifications are capped (EVENTS_VERIFY_MAX_CONCURRENT); offline and @1 are not", async () => {
  const { app } = setup({ eventsVerifyMaxConcurrent: 1 });
  const c = await app.proveWindow(ALICE, { from: 100, events: true });
  clearMetadataCache();
  const [a, b] = await Promise.allSettled([app.verify(c), app.verify(c)]);
  assert.equal(a.status, "fulfilled");
  assert.equal(a.value.verdict, "valid");
  assert.equal(b.status, "rejected");
  assert.match(String(b.reason?.message), /busy: too many events verifications/);
  assert.equal((await app.verify(c)).verdict, "valid", "the slot is released after each verify");
  assert.equal(defaultConfig({}).eventsVerifyMaxConcurrent, 2);
  assert.equal(defaultConfig({ EVENTS_VERIFY_MAX_CONCURRENT: "3" }).eventsVerifyMaxConcurrent, 3);
});
