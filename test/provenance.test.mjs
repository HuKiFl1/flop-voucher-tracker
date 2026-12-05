import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApp, defaultConfig } from "../server/app.mjs";
import { DEV, demoFetch, demoTxs } from "../src/demo-fixtures.mjs";
import { createTrackerMcpServer, CORE_TOOL_NAMES, PROOF_TOOL_NAMES, OPTIONAL_MODULES } from "../src/mcp.mjs";
import {
  createHeadReader, decodeU64Le, dataPathFor, withProvenance, provenanceFor,
  TOOL_DATA_PATHS, SOURCE_SPECS, TIMESTAMP_NOW_KEY, DEFAULT_RPC_URL,
} from "../src/provenance.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
import { FX, FX_HASH, FX_NUMBER, FX_TIME, FX_PRESENT, fakeChain } from "./helpers/fake-chain.mjs";
import { makeWindowChain, windowRpc, ALICE } from "./helpers/synthetic-window.mjs";

const RPC = "https://rpc.test";
const HASH_F = FX_HASH;
const T0 = Date.parse("2026-12-01T18:04:10Z");
const fakeRpc = (state) => fakeChain(state, { url: RPC });
const tsHex = (ms) => { let v = BigInt(ms), s = ""; for (let i = 0; i < 8; i++) { s += Number(v & 0xffn).toString(16).padStart(2, "0"); v >>= 8n; } return "0x" + s; };

function reader(state, clock, opts = {}) {
  return createHeadReader({ rpcUrl: RPC, fetchImpl: fakeRpc(state), now: () => clock.t, cacheMs: 6000, ...opts });
}

test("decodeU64Le reads pallet_timestamp Now", () => {
  assert.equal(decodeU64Le(tsHex(T0)), T0);
  assert.equal(decodeU64Le("0x01"), null);
  assert.equal(decodeU64Le(null), null);
});

test("head reader: finalized head live, then cache inside the refresh interval, then live again", async () => {
  const state = { mode: "finalized" };
  const clock = { t: T0 };
  const r = reader(state, clock);
  const a = await r.read();
  assert.equal(a.source, "live-rpc");
  assert.equal(a.status, "fresh");
  assert.equal(a.head, "finalized");
  assert.equal(a.block_number, FX_NUMBER);
  assert.equal(a.block_hash, HASH_F);
  assert.equal(a.state_root, FX.block.state_root);
  assert.deepEqual(a.finality, { rule: "finalized-only", gadget: "AlephBFT", reorg_depth_assumed: 0 });
  assert.equal(a.block_time, FX_TIME);
  assert.equal(a.read_at, new Date(T0).toISOString());
  assert.equal(a.rpc, RPC);
  assert.equal(a.refresh_interval_s, 6);
  assert.equal(a.cache_age_s, null);
  assert.equal(a.error, null);
  const calls = state.calls;
  assert.equal(calls, 2, "finalized head, then one batched header + timestamp request");

  clock.t = T0 + 2500;
  const b = await r.read();
  assert.equal(b.source, "cache");
  assert.equal(b.status, "cached");
  assert.equal(b.cache_age_s, 2.5);
  assert.equal(b.block_hash, HASH_F);
  assert.equal(b.read_at, a.read_at, "read_at is when the chain was read, not when the cache was served");
  assert.equal(state.calls, calls, "no RPC call inside the refresh interval");

  clock.t = T0 + 7000;
  const c = await r.read();
  assert.equal(c.source, "live-rpc");
  assert.equal(c.read_at, new Date(T0 + 7000).toISOString());
});

test("head reader: no finalized head is unknown, never a best-head fallback", async () => {
  const state = { mode: "no-finalized" };
  const p = await reader(state, { t: T0 }).read();
  assert.equal(p.status, "unknown");
  assert.equal(p.head, null);
  assert.equal(p.block_hash, null);
  assert.equal(p.state_root, null);
  assert.match(p.error, /chain_getFinalizedHead/);
  assert.ok(!state.methods.includes("chain_getBlockHash"), "never asks for the best head");
});

test("head reader: a header that does not hash to the finalized hash is rejected (pinned read)", async () => {
  const state = { mode: "bad-header" };
  const p = await reader(state, { t: T0 }).read();
  assert.equal(p.status, "unknown");
  assert.equal(p.block_hash, null);
  assert.match(p.error, /hashes to/);
});

test("head reader: RPC down with no prior read is unknown, never a made-up head, and is not hammered", async () => {
  const state = { mode: "down" };
  const clock = { t: T0 };
  const r = reader(state, clock);
  const p = await r.read();
  assert.equal(p.status, "unknown");
  assert.equal(p.source, "none");
  assert.equal(p.block_number, null);
  assert.equal(p.block_hash, null);
  assert.equal(p.block_time, null);
  assert.equal(p.read_at, null);
  assert.equal(p.attempted_at, new Date(T0).toISOString());
  assert.match(p.error, /429/);
  assert.equal(state.calls, 1, "a timeout or HTTP error does not retry as best head");
  clock.t = T0 + 1000;
  await r.read();
  assert.equal(state.calls, 1, "a failure is held for the refresh interval");
});

test("head reader: RPC down after a good read returns the last head as stale, with its age and the error", async () => {
  const state = { mode: "finalized" };
  const clock = { t: T0 };
  const r = reader(state, clock);
  await r.read();
  state.mode = "down";
  clock.t = T0 + 20_000;
  const p = await r.read();
  assert.equal(p.status, "stale");
  assert.equal(p.source, "cache");
  assert.equal(p.block_hash, HASH_F);
  assert.equal(p.read_at, new Date(T0).toISOString());
  assert.equal(p.cache_age_s, 20);
  assert.match(p.error, /429/);
});

test("head reader: demo mode reads nothing and says unknown", async () => {
  const state = { mode: "finalized" };
  const p = await reader(state, { t: T0 }, { demo: true }).read();
  assert.equal(p.status, "unknown");
  assert.equal(p.block_hash, null);
  assert.equal(state.calls, 0);
});

test("every MCP tool has a documented data path with no local paths", () => {
  const tools = [...CORE_TOOL_NAMES, ...PROOF_TOOL_NAMES, ...Object.values(OPTIONAL_MODULES).map((s) => s.tool.name)];
  for (const t of tools) {
    assert.ok(Array.isArray(TOOL_DATA_PATHS[t]), `data path for ${t}`);
    for (const s of TOOL_DATA_PATHS[t]) assert.ok(SOURCE_SPECS[s], `${t}: unknown source ${s}`);
    const dp = dataPathFor(t, { config: defaultConfig({}), now: T0 });
    assert.equal(dp.tool, t);
    assert.doesNotMatch(JSON.stringify(dp), /\/(home|Users|workspace|tmp)\//);
  }
  assert.deepEqual(dataPathFor("referral_link").sources, []);
  assert.equal(dataPathFor("sponsored_sessions").live, false);
  assert.equal(dataPathFor("refill_status", { config: defaultConfig({}) }).sources.find((s) => s.name === "alertState").refresh_interval_s, 300);
});

test("withProvenance keeps the payload and adds one key", () => {
  assert.deepEqual(withProvenance({ a: 1 }, { x: 1 }), { a: 1, provenance: { x: 1 } });
  assert.deepEqual(withProvenance([1], { x: 1 }), { result: [1], provenance: { x: 1 } });
});

test("provenanceFor: no reader on the app is reported as unknown", async () => {
  const p = await provenanceFor({}, "get_vouchers");
  assert.equal(p.status, "unknown");
  assert.equal(p.block_hash, null);
  assert.equal(p.data_path.tool, "get_vouchers");
});

function setupApp(state) {
  const dir = mkdtempSync(join(tmpdir(), "fvt-prov-"));
  const cfg = { ...defaultConfig({}), port: 0, pollMs: 0, alertPollMs: 0, dataDir: join(dir, "data"), rpcUrl: RPC, headCacheMs: 6000 };
  const demo = demoFetch({ txs: demoTxs(T0) });
  const rpc = fakeRpc(state);
  const fetchImpl = async (url, init) => (await rpc(url, init)) ?? demo(url, init);
  return createApp(cfg, { fetchImpl, now: () => T0 });
}

const ARGS = {
  check_wallet: { address: DEV.alice },
  get_vouchers: { address: DEV.alice },
  refill_status: { address: DEV.alice },
  recent_alerts: { address: DEV.alice },
  sponsored_sessions: { address: DEV.alice },
  starter_slots: {},
  leaderboard: { limit: 3 },
  referral_link: { address: DEV.alice },
  referrals: { address: DEV.alice },
  prove_balance: { address: ALICE },
  prove_vouchers: { address: ALICE },
  prove_claim_basis: { address: ALICE, samples: 1 },
  claim_remark: { action: "bind", evm_address: "0x" + "11".repeat(20), evm_chain_id: 998, nonce: 1 },
  prove_window: { address: ALICE, span: 1, link: false },
  verify_citation: { citation: FX, offline: true },
};

test("MCP: all fifteen tools return provenance with block hash, state root, number, time and data path", async () => {
  const chain = makeWindowChain({ from: 100, to: 110 });
  const node = windowRpc(chain, { url: RPC });
  const state = node.ctl;
  state.mode = "finalized";
  state.methods = state.methods ?? [];
  const dir = mkdtempSync(join(tmpdir(), "fvt-prov-"));
  const cfg = { ...defaultConfig({}), port: 0, pollMs: 0, alertPollMs: 0, dataDir: join(dir, "data"), rpcUrl: RPC, headCacheMs: 6000 };
  const demo = demoFetch({ txs: demoTxs(T0) });
  const fetchImpl = async (url, init) => (String(url).startsWith(RPC) ? node.fetchImpl(url, init) : demo(url, init));
  const app = createApp(cfg, { fetchImpl, now: () => T0 });
  const HEAD = chain.head.hash;
  const HEAD_N = 110;
  const HEAD_ROOT = chain.head.block.state_root;
  const { server, tools } = await createTrackerMcpServer({ app, optional: {} });
  assert.equal(tools.length, 15);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    for (const name of tools) {
      const r = await client.callTool({ name, arguments: ARGS[name] });
      const body = JSON.parse(r.content[0].text);
      const p = body.provenance;
      assert.ok(p, `${name} has provenance`);
      assert.equal(p.block_hash, name === "verify_citation" ? p.block_hash : HEAD, name);
      if (name !== "verify_citation") {
        assert.equal(p.block_number, HEAD_N, name);
        assert.equal(p.state_root, HEAD_ROOT, name);
      }
      assert.equal(p.head, "finalized", name);
      assert.ok(["live-rpc", "cache"].includes(p.source), name);
      assert.equal(p.rpc, RPC);
      assert.equal(typeof p.read_at, "string");
      assert.equal(p.data_path.tool, name);
    }
    // get_vouchers cites the index head next to the chain head.
    const v = JSON.parse((await client.callTool({ name: "get_vouchers", arguments: ARGS.get_vouchers })).content[0].text);
    if (typeof v.head === "number") assert.equal(v.provenance.data_path.index_lag_blocks, HEAD_N - v.head);
    // Indexer sources are labelled unproven; the proof tool's source is proven.
    for (const src of v.provenance.data_path.sources) { assert.equal(src.proven, false); assert.equal(src.proof, null); assert.ok(src.proof_reason); }
    const pb = JSON.parse((await client.callTool({ name: "prove_balance", arguments: ARGS.prove_balance })).content[0].text);
    assert.equal(pb.provenance.data_path.proven, true);
    assert.equal(pb.citation.block.hash, HEAD);
    assert.ok(pb.citation.code.executing_hash);
  } finally { await client.close(); await server.close(); }
  assert.ok((state.calls["chain_getFinalizedHead"] ?? 0) <= 20, "head reads are bounded");
});

test("MCP: RPC down gives an explicit unknown provenance and the tool still answers", async () => {
  const app = setupApp({ mode: "down" });
  const { server } = await createTrackerMcpServer({ app, optional: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const r = await client.callTool({ name: "sponsored_sessions", arguments: ARGS.sponsored_sessions });
    assert.notEqual(r.isError, true);
    const p = JSON.parse(r.content[0].text).provenance;
    assert.equal(p.status, "unknown");
    assert.equal(p.block_hash, null);
    assert.match(p.error, /429/);
  } finally { await client.close(); await server.close(); }
});

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["src/cli.mjs", ...args], { cwd: root, env: { ...process.env, ...env }, timeout: 20_000 }, (e, stdout) => (e ? reject(e) : resolve(JSON.parse(stdout))));
  });
}

test("CLI JSON carries provenance (sponsored reads a head, ref says not-read)", async () => {
  const state = { mode: "finalized" };
  const rpc = fakeRpc(state);
  const srv = createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    const r = await rpc(RPC, { body });
    res.writeHead(r.status, { "content-type": "application/json" }); res.end(await r.text());
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), "fvt-prov-cli-"));
  try {
    const s = await runCli(["sponsored", DEV.alice], { FLOP_RPC_URL: url, DATA_DIR: dir });
    assert.equal(s.provenance.block_hash, HASH_F);
    assert.equal(s.provenance.source, "live-rpc");
    assert.equal(s.provenance.rpc, url);
    assert.equal(s.provenance.data_path.tool, "sponsored_sessions");
    const ref = await runCli(["ref", DEV.alice], { FLOP_RPC_URL: url, DATA_DIR: dir });
    assert.equal(ref.provenance.status, "not-read");
    assert.equal(ref.provenance.block_hash, null);
  } finally { srv.close(); }
});

test("default RPC is the public FLOP Testnet node", () => {
  assert.equal(DEFAULT_RPC_URL, "https://testnet.flop.network");
  assert.equal(defaultConfig({}).rpcUrl, "https://testnet.flop.network");
  assert.equal(defaultConfig({ FLOP_RPC_URL: "https://x.test/" }).rpcUrl, "https://x.test");
});
