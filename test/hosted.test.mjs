import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp, defaultConfig } from "../server/app.mjs";
import { attachHostedRoutes, createLimiter, clientKey } from "../server/mcp-http.mjs";
import { DEV, demoFetch } from "../src/demo-fixtures.mjs";

function setup(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fvt-host-"));
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<!doctype html><title>t</title>");
  const config = { ...defaultConfig({}), port: 0, pollMs: 0, dataDir: join(dir, "data"), webDir: join(dir, "web") };
  const app = createApp(config, { fetchImpl: demoFetch({}), now: () => Date.parse("2026-11-30T22:00:00Z") });
  attachHostedRoutes(app, { config, ...opts });
  return app;
}
async function withServer(app, fn) {
  const addr = await app.start();
  try { return await fn(`http://127.0.0.1:${addr.port}`); } finally { await app.stop(); }
}

test("limiter: allows `limit` hits per window, then reports retry-after, then recovers", () => {
  let t = 0;
  const take = createLimiter({ limit: 2, windowMs: 1000, now: () => t });
  assert.equal(take("a").ok, true);
  assert.equal(take("a").ok, true);
  const third = take("a");
  assert.equal(third.ok, false);
  assert.ok(third.retryAfterS >= 1);
  assert.equal(take("b").ok, true, "keys are independent");
  t = 1001;
  assert.equal(take("a").ok, true);
});

test("clientKey: uses the right-most x-forwarded-for entry (the one our proxy added)", () => {
  assert.equal(clientKey({ headers: { "x-forwarded-for": "6.6.6.6, 203.0.113.9" }, socket: { remoteAddress: "10.0.0.1" } }), "203.0.113.9");
  assert.equal(clientKey({ headers: {}, socket: { remoteAddress: "10.0.0.1" } }), "10.0.0.1");
  assert.equal(clientKey({ headers: { "x-forwarded-for": "1.1.1.1" }, socket: { remoteAddress: "10.0.0.1" } }, { trustProxy: false }), "10.0.0.1");
});

test("remote MCP: lists the read-only tools and answers check_wallet over HTTP", async () => {
  await withServer(setup(), async (base) => {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["check_wallet", "prove_balance", "verify_citation"]) assert.ok(names.includes(n), n);
    assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true), "every tool is read-only");
    const r = await client.callTool({ name: "check_wallet", arguments: { address: DEV.alice } });
    const body = JSON.parse(r.content[0].text);
    assert.ok(body.provenance, "provenance is present");
    await client.close();
  });
});

test("remote MCP: GET is 405 and a bad body is a 400 JSON error", async () => {
  await withServer(setup(), async (base) => {
    const g = await fetch(`${base}/mcp`);
    assert.equal(g.status, 405);
    assert.equal(g.headers.get("allow"), "POST");
    const bad = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{nope" });
    assert.equal(bad.status, 400);
  });
});

test("rate limit: /mcp and /api/prove return 429 with Retry-After once a client is over the limit", async () => {
  await withServer(setup({ rateLimit: 2 }), async (base) => {
    const h = { "x-forwarded-for": "198.51.100.7" };
    for (let i = 0; i < 2; i++) assert.notEqual((await fetch(`${base}/api/prove?address=bad`, { headers: h })).status, 429);
    const over = await fetch(`${base}/api/prove?address=bad`, { headers: h });
    assert.equal(over.status, 429);
    assert.ok(Number(over.headers.get("retry-after")) >= 1);
    // another client and an unguarded route are unaffected
    assert.notEqual((await fetch(`${base}/api/prove?address=bad`, { headers: { "x-forwarded-for": "198.51.100.8" } })).status, 429);
    assert.equal((await fetch(`${base}/api/health`, { headers: h })).status, 200);
  });
});

test("remoteMcp off: /mcp is not routed and the app stays GET-only", async () => {
  await withServer(setup({ remoteMcp: false }), async (base) => {
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status, 405);
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
  });
});

test("hosting config: render.yaml and Dockerfile carry no secrets, paths or personal data and enable the hosted routes", () => {
  const render = readFileSync(new URL("../render.yaml", import.meta.url), "utf8");
  const docker = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  for (const text of [render, docker]) {
    assert.doesNotMatch(text, /\/home\/|\/Users\//i, "no local paths");
    assert.doesNotMatch(text, /\b5[1-9A-HJ-NP-Za-km-z]{47}\b/, "no SS58 address");
  }
  assert.match(render, /healthCheckPath: \/api\/health/);
  assert.match(render, /REMOTE_MCP/);
  assert.match(docker, /REMOTE_MCP/);
});

test("rate limit: a claim-basis proof costs 5 hits; prove-vouchers is guarded too", async () => {
  await withServer(setup({ rateLimit: 6 }), async (base) => {
    const h = { "x-forwarded-for": "198.51.100.21" };
    assert.notEqual((await fetch(`${base}/api/prove-claim-basis?address=bad`, { headers: h })).status, 429); // 5 of 6
    assert.equal((await fetch(`${base}/api/prove-claim-basis?address=bad`, { headers: h })).status, 429);   // needs 5, 1 left (a refused request keeps what it took)
    const g = { "x-forwarded-for": "198.51.100.22" };
    for (let i = 0; i < 6; i++) assert.notEqual((await fetch(`${base}/api/prove-vouchers?address=bad`, { headers: g })).status, 429);
    assert.equal((await fetch(`${base}/api/prove-vouchers?address=bad`, { headers: g })).status, 429);
  });
});

test("remote MCP lists the claim-basis tools and refuses caller-supplied RPC urls (ALLOW_USER_RPC_URLS unset)", async () => {
  await withServer(setup(), async (base) => {
    const client = new Client({ name: "t", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const n of ["prove_claim_basis", "claim_remark", "prove_vouchers"]) assert.ok(names.includes(n), n);
    const r = await client.callTool({ name: "prove_claim_basis", arguments: { address: DEV.alice, rpc_urls: ["https://rpc-b.synthetic.example"] } });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /caller-supplied/);
    const v = await client.callTool({ name: "verify_citation", arguments: { citation: { schema: "x" }, rpc_url: "https://rpc-b.synthetic.example" } });
    assert.equal(v.isError, true);
    assert.match(v.content[0].text, /caller-supplied/);
    const rem = await client.callTool({ name: "claim_remark", arguments: { action: "bind", evm_address: "0x" + "11".repeat(20), evm_chain_id: 998, nonce: 1 } });
    assert.notEqual(rem.isError, true);
    await client.close();
  });
});
