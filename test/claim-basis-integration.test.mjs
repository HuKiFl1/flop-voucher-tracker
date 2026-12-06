// 0.9.0 wiring: app, MCP tools, HTTP routes and the CLI over the synthetic chain. No network.
import { test } from "node:test";
import { synEnv } from "./helpers/synthetic-chain-spec.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createApp, defaultConfig } from "../server/app.mjs";
import { createTrackerMcpServer } from "../src/mcp.mjs";
import { makeChain, chainRpc, signedRemark, inherent, bindPayload, ALICE, ALICE_ID } from "./helpers/synthetic-chain.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const E = 10n ** 18n;
const A = "https://rpc-a.synthetic.example";
const B = "https://rpc-b.synthetic.example";
const bind = signedRemark({ signerId: ALICE_ID, payload: bindPayload(), callIndex: 7 });

function setup({ cross = [], ctlB = {}, extra = {} } = {}) {
  const chain = makeChain({ heights: [1000, 1600, 2200], balance: { 1000: 8n * E, 1600: 10n * E, 2200: 12n * E }, body: { 1600: [inherent(1), bind] } });
  const a = chainRpc(chain, { url: A });
  const b = chainRpc(chain, { url: B, ...ctlB });
  const fetchImpl = async (u, init) => (String(u).startsWith(B) ? b.fetchImpl(u, init) : a.fetchImpl(u, init));
  const dir = mkdtempSync(join(tmpdir(), "fvt-cb-"));
  const cfg = { ...defaultConfig({}), port: 0, pollMs: 0, alertPollMs: 0, dataDir: join(dir, "d"), rpcUrl: A, crossRpcUrls: cross, ...extra };
  return { app: createApp(cfg, { fetchImpl, now: () => 1_765_000_000_000 }), chain, dir };
}

test("app.proveClaimBasis + app.verify: windowed basis, proven bind, two nodes confirm", async () => {
  const { app } = setup({ cross: [B] });
  const c = await app.proveClaimBasis(ALICE, { samples: 3, spacing: 600, remarks: ["1600:1"] });
  assert.equal(c.basis.sizing.basis_vouchers, "8");
  assert.equal(c.binding.current.evm_address, "0x" + "aa".repeat(20));
  assert.equal(c.binding.current.block_number, 1600);
  assert.equal(c.sources.length, 2);
  const v = await app.verify(c, { requireSources: 2 });
  assert.equal(v.verdict, "valid");
  assert.equal(v.finality_sources.confirmed, 2);
  // one node only, but two required: never valid
  const one = setup().app;
  const v1 = await one.verify(c, { requireSources: 2 });
  assert.notEqual(v1.verdict, "valid");
});

test("app: bad input is refused before any RPC call; extra RPC urls must be public https", async () => {
  const { app } = setup();
  await assert.rejects(() => app.proveClaimBasis("nope"), /SS58/);
  await assert.rejects(() => app.proveClaimBasis(ALICE, { rpcUrls: ["http://rpc.example"] }), /rpc url/);
  await assert.rejects(() => app.proveClaimBasis(ALICE, { rpcUrls: ["https://127.0.0.1/"] }), /rpc url/);
  await assert.rejects(() => app.proveClaimBasis(ALICE, { rpcUrls: ["https://169.254.169.254/"] }), /rpc url/);
  await assert.rejects(() => app.proveClaimBasis(ALICE, { samples: 99 }), /samples/);
  await assert.rejects(() => app.verify({ schema: "flop-voucher-tracker/claim-basis@1" }, { rpcUrls: ["https://localhost/"] }), /rpc url/);
});

test("defaultConfig drops cross-check urls that are not public https", () => {
  const c = defaultConfig({ FLOP_CROSS_RPC_URLS: "https://rpc-b.synthetic.example, http://x.example, https://10.0.0.1/, https://user:pw@h.example/" });
  assert.equal(c.crossRpcUrls.length, 1);
  assert.match(c.crossRpcUrls[0], /^https:\/\/rpc-b\.synthetic\.example/);
});

test("at most claimBasisMaxConcurrent proofs run at once; the next one is told to retry", async () => {
  const { app } = setup({ extra: { claimBasisMaxConcurrent: 1 } });
  const first = app.proveClaimBasis(ALICE, { samples: 1 });
  await assert.rejects(() => app.proveClaimBasis(ALICE, { samples: 1 }), /^Error: busy/);
  await first;
  await app.proveClaimBasis(ALICE, { samples: 1 });
});

async function withMcp(app, fn) {
  const { server } = await createTrackerMcpServer({ app, optional: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  try { return await fn(client); } finally { await client.close(); await server.close(); }
}
const json = (r) => JSON.parse(r.content[0].text);

test("MCP prove_claim_basis -> verify_citation (two nodes required) and claim_remark", async () => {
  const { app } = setup({ cross: [B] });
  await withMcp(app, async (client) => {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes("prove_claim_basis") && names.includes("claim_remark"));
    const r = json(await client.callTool({ name: "prove_claim_basis", arguments: { address: ALICE, samples: 3, spacing: 600, remarks: ["1600:1"] } }));
    assert.equal(r.citation.basis.sizing.basis_vouchers, "8");
    assert.equal(r.provenance.data_path.tool, "prove_claim_basis");
    assert.equal(r.provenance.data_path.proven, true);
    const v = json(await client.callTool({ name: "verify_citation", arguments: { citation: r.citation, require_sources: 2 } }));
    assert.equal(v.verdict, "valid");
    // tampering with the basis is caught, terminally
    const bad = structuredClone(r.citation); bad.basis.sizing.basis_vouchers = "9";
    const vb = json(await client.callTool({ name: "verify_citation", arguments: { citation: bad } }));
    assert.equal(vb.verdict, "invalid");
    // SSRF-shaped verifier urls are refused
    for (const u of ["https://127.0.0.1/rpc", "https://169.254.169.254/", "https://localhost/"]) {
      const x = await client.callTool({ name: "verify_citation", arguments: { citation: r.citation, rpc_url: u } });
      assert.equal(x.isError, true, u);
    }
    const rem = json(await client.callTool({ name: "claim_remark", arguments: { action: "bind", evm_address: "0x" + "11".repeat(20), evm_chain_id: 998, nonce: 1 } }));
    assert.equal(rem.bytes, 99);
    const bad2 = await client.callTool({ name: "claim_remark", arguments: { action: "pledge", evm_address: "0x" + "11".repeat(20), evm_chain_id: 998, nonce: 1 } });
    assert.equal(bad2.isError, true);
    const badAddr = await client.callTool({ name: "prove_claim_basis", arguments: { address: "nope" } });
    assert.equal(badAddr.isError, true);
  });
});

test("HTTP: /api/prove-claim-basis 200, 400 on bad input, /api/claim-remark", async () => {
  const { app } = setup();
  const addr = await app.start();
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const ok = await fetch(`${base}/api/prove-claim-basis?address=${ALICE}&samples=2&spacing=600`);
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).samples.length, 2);
    for (const q of ["address=nope", `address=${ALICE}&samples=99`, `address=${ALICE}&rpc2=http://x.example`, `address=${ALICE}&remarks=zzz`]) {
      const r = await fetch(`${base}/api/prove-claim-basis?${q}`);
      assert.equal(r.status, 400, q);
    }
    const rem = await fetch(`${base}/api/claim-remark?action=bind&evm_address=0x${"11".repeat(20)}&evm_chain_id=998&nonce=1`);
    assert.equal(rem.status, 200);
    assert.equal((await rem.json()).bytes, 99);
    assert.equal((await fetch(`${base}/api/claim-remark?action=bind`)).status, 400);
  } finally { await app.stop(); }
});

const cli = (args, opts = {}) => spawnSync(process.execPath, ["src/cli.mjs", ...args], { cwd: root, encoding: "utf8", env: synEnv(), ...opts });

test("CLI: claim-remark prints a payload, exits 2 on bad input; usage lists the new commands", () => {
  const ok = cli(["claim-remark", "--action", "bind", "--evm", "0x" + "11".repeat(20), "--evm-chain-id", "998", "--nonce", "1"]);
  assert.equal(ok.status, 0);
  assert.equal(JSON.parse(ok.stdout).bytes, 99);
  assert.equal(cli(["claim-remark", "--action", "bind"]).status, 2);
  const help = execFileSync(process.execPath, ["src/cli.mjs", "--help"], { cwd: root, encoding: "utf8", env: synEnv() });
  for (const t of ["prove-claim-basis", "claim-remark", "--require-sources"]) assert.ok(help.includes(t), t);
  assert.equal(cli(["prove-claim-basis", "nope"]).status, 2);
  assert.equal(cli(["prove-claim-basis", ALICE, "--samples", "x"]).status, 2);
});

test("CLI verify: offline claim-basis file exits 3 (finality unchecked); a tampered one exits 1; private --rpc2 exits 2", async () => {
  const { app, dir } = setup();
  const c = await app.proveClaimBasis(ALICE, { samples: 2, spacing: 600 });
  const f = join(dir, "c.json"); writeFileSync(f, JSON.stringify(c));
  const r = cli(["verify", f, "--offline"]);
  assert.equal(r.status, 3);
  assert.equal(JSON.parse(r.stdout).verdict, "proof_valid_finality_unchecked");
  const bad = structuredClone(c); bad.basis.sizing.basis_vouchers = "99";
  const g = join(dir, "bad.json"); writeFileSync(g, JSON.stringify(bad));
  assert.equal(cli(["verify", g, "--offline"]).status, 1);
  assert.equal(cli(["verify", f, "--rpc2", "https://10.1.2.3/"]).status, 2);
  assert.equal(cli(["verify", f, "--rpc", "https://localhost/"]).status, 2);
});

test("ALLOW_USER_RPC_URLS=0: caller-supplied RPC urls are refused everywhere, configured nodes still work", async () => {
  assert.equal(defaultConfig({}).allowUserRpcUrls, true);
  assert.equal(defaultConfig({ ALLOW_USER_RPC_URLS: "0" }).allowUserRpcUrls, false);
  const { app } = setup({ cross: [B], extra: { allowUserRpcUrls: false } });
  await assert.rejects(() => app.proveClaimBasis(ALICE, { samples: 1, rpcUrls: [B] }), /caller-supplied/);
  const c = await app.proveClaimBasis(ALICE, { samples: 1 });
  await assert.rejects(() => app.verify(c, { rpcUrl: B }), /caller-supplied/);
  await assert.rejects(() => app.verify(c, { rpcUrls: [B] }), /caller-supplied/);
  assert.equal((await app.verify(c, { requireSources: 2 })).verdict, "valid");
  assert.equal((await app.verify(c, { offline: true, rpcUrl: B })).verdict, "proof_valid_finality_unchecked");
});
