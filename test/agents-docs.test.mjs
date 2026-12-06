import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, defaultConfig } from "../server/app.mjs";
import { CORE_TOOL_NAMES, OPTIONAL_MODULES } from "../src/mcp.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const agents = readFileSync(new URL("../AGENTS.md", import.meta.url), "utf8");
const skill = readFileSync(new URL("../SKILL.md", import.meta.url), "utf8");
const skillCopy = readFileSync(new URL("../skills/flop-voucher-tracker/SKILL.md", import.meta.url), "utf8");

const CLI_SUBCOMMANDS = ["check", "alerts", "starter-slots", "leaderboard", "ref", "referrals", "sponsored", "prove-claim-basis", "prove-window", "claim-remark", "mcp"];

test("SKILL.md frontmatter has name and description, and the skills/ copy matches", () => {
  assert.equal(skill, skillCopy);
  assert.match(skill, /^---\nname: flop-voucher-tracker\n/);
  const desc = skill.match(/^description:\s*(.+)$/m);
  assert.ok(desc, "SKILL.md needs a description in the YAML frontmatter");
  assert.match(desc[1], /voucher|refill|starter|referral/i);
  assert.match(desc[1], /when/i);
});

test("AGENTS.md stays in sync with CLI help subcommands", () => {
  const help = execFileSync(process.execPath, ["src/cli.mjs", "--help"], { cwd: root, encoding: "utf8" });
  for (const cmd of CLI_SUBCOMMANDS) {
    assert.match(help, new RegExp(`flop-voucher-tracker ${cmd}\\b`));
    assert.match(agents, new RegExp(`\`${cmd}\`|flop-voucher-tracker ${cmd}\\b`));
  }
});

test("AGENTS.md lists every MCP tool", () => {
  const tools = [...CORE_TOOL_NAMES, ...Object.values(OPTIONAL_MODULES).map((s) => s.tool.name)];
  assert.deepEqual(tools, ["check_wallet", "get_vouchers", "refill_status", "recent_alerts", "sponsored_sessions", "starter_slots", "leaderboard", "referral_link", "referrals"]);
  for (const name of tools) {
    assert.match(agents, new RegExp("`" + name + "`"));
  }
});

test("defaultConfig binds localhost unless production, and HOST wins", () => {
  assert.equal(defaultConfig({}).host, "127.0.0.1");
  assert.equal(defaultConfig({ NODE_ENV: "production" }).host, "0.0.0.0");
  assert.equal(defaultConfig({ NODE_ENV: "production", HOST: "127.0.0.1" }).host, "127.0.0.1");
});

test("HTTP server serves /llms.txt, /AGENTS.md and /SKILL.md from the repo root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fvt-docs-"));
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<!doctype html><title>t</title>");
  const app = createApp({
    ...defaultConfig({}),
    port: 0, pollMs: 0, alertPollMs: 0,
    dataDir: join(dir, "data"), webDir: join(dir, "web"),
  }, { fetchImpl: async () => new Response("{}", { status: 200, headers: { "content-type": "application/json" } }) });
  const addr = await app.start();
  try {
    const base = `http://127.0.0.1:${addr.port}`;
    const llms = await fetch(`${base}/llms.txt`);
    assert.equal(llms.status, 200);
    assert.match(await llms.text(), /FLOP Voucher Tracker/);
    const agentsRes = await fetch(`${base}/AGENTS.md`);
    assert.equal(agentsRes.status, 200);
    assert.match(await agentsRes.text(), /flop-voucher-tracker check/);
    const skillRes = await fetch(`${base}/SKILL.md`);
    assert.equal(skillRes.status, 200);
    assert.match(await skillRes.text(), /name: flop-voucher-tracker/);
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).ok, true);
  } finally {
    await app.stop();
  }
});

test("README, AGENTS.md and SKILL.md document provenance and the data path for every tool", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const tools = [...CORE_TOOL_NAMES, ...Object.values(OPTIONAL_MODULES).map((s) => s.tool.name)];
  for (const doc of [readme, agents]) {
    for (const f of ["read_at", "block_number", "block_hash", "live-rpc", "cache_age_s", "refresh_interval_s", "https://testnet.flop.network", "finalized", "unknown", "stale"]) {
      assert.ok(doc.includes(f), `doc mentions ${f}`);
    }
    const table = doc.slice(doc.indexOf("### Data path per tool"));
    for (const name of tools) assert.match(table, new RegExp("\\| `" + name + "` \\|"));
  }
  for (const f of ["provenance", "block_hash", "read_at", "refill_status", "sponsored_sessions", "stale", "unknown"]) assert.ok(skill.includes(f), `SKILL.md mentions ${f}`);
});

test("docs state the finality rule and what is proven vs unproven (0.7.0)", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");
  for (const [name, doc] of [["README", readme], ["AGENTS", agents], ["SKILL", skill], ["llms", llms]]) {
    for (const f of ["AlephBFT", "finalized", "prove", "verify", "state_root", "proven: false"]) assert.ok(doc.includes(f), `${name} mentions ${f}`);
    assert.match(doc, /reorg depth (assumed is )?0|reorg_depth_assumed/, `${name} states the reorg depth`);
    assert.match(doc, /not GRANDPA|does not run GRANDPA/, `${name} says it is not GRANDPA`);
  }
  for (const doc of [readme, agents]) for (const t of ["prove_balance", "verify_citation", "/api/prove", "proof_valid_finality_unchecked", "not_finalized_on_node"]) assert.ok(doc.includes(t), t);
});

test("docs describe claim basis (0.9.0): tools, route, limits and the no-lock caveat", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  for (const [name, doc] of [["README", readme], ["AGENTS", agents], ["SKILL", skill], ["llms", llms]]) {
    for (const f of ["prove_claim_basis", "claim_remark", "FLOPCLAIM", "require", "minimum", "retry"]) assert.ok(doc.toLowerCase().includes(f.toLowerCase()), `${name} mentions ${f}`);
    assert.match(doc, /nothing on FLOP (can )?locks? a voucher/i, `${name} says nothing locks a voucher`);
  }
  for (const doc of [readme, agents]) for (const f of ["/api/prove-claim-basis", "/api/claim-remark", "FLOP_CROSS_RPC_URLS", "remark_hints_rejected", "claim-basis@1", "DNS rebinding"]) assert.ok(doc.includes(f), f);
  assert.match(changelog, /^## 0\.9\.0/m);
});

test("docs describe window proofs (0.10.0): tool, route, range proofs, gap states and the intra-block limit", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  for (const [name, doc] of [["README", readme], ["AGENTS", agents], ["SKILL", skill], ["llms", llms]]) {
    for (const f of ["prove_window", "range proof", "Ledger::Credits", "empty_at_proven_blocks_only", "not_empty", "nonce", "inside one block"]) assert.ok(doc.toLowerCase().includes(f.toLowerCase()), `${name} mentions ${f}`);
  }
  for (const doc of [readme, agents]) for (const f of ["/api/prove-window", "window-proof@1", "every_block", "LastRuntimeUpgrade", "incomplete_proof", "WINDOW_MAX_DENSE_BLOCKS"]) assert.ok(doc.includes(f), f);
  assert.match(agents, /flop-voucher-tracker prove-window\b/);
  assert.match(changelog, /^## 0\.10\.0/m);
});

test("docs describe events completeness (0.11.0): flag, schema, verdicts, metadata pin, caps, offline metadata and limits", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const hosting = readFileSync(new URL("../docs/hosting.md", import.meta.url), "utf8");
  const render = readFileSync(new URL("../render.yaml", import.meta.url), "utf8");
  for (const [name, doc] of [["README", readme], ["AGENTS", agents], ["SKILL", skill], ["llms", llms]]) {
    for (const f of ["System::Events", "complete_empty", "incomplete_proof", "--events", "--metadata", "metadata_unavailable", "window-proof@2"]) assert.ok(doc.includes(f), `${name} mentions ${f}`);
  }
  for (const doc of [readme, agents]) for (const f of ["events=1", "Ledger.Issued", "Ledger.Credited", "EventCount", "WINDOW_MAX_EVENT_BLOCKS", "blake2_256", "reconcile", "Events completeness (0.11.0)", "state_getMetadata"]) assert.ok(doc.includes(f), f);
  assert.match(agents, /prove-window <ss58> \[--from <n\|0x\.\.>\] \[--to <n\|0x\.\.>\] \[--span N\] \[--every-block\] \[--events\]/);
  assert.ok(hosting.includes("WINDOW_MAX_EVENT_BLOCKS") && render.includes("WINDOW_MAX_EVENT_BLOCKS"));
  assert.match(changelog, /^## 0\.11\.0/m);
  assert.equal(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, "0.13.0");
});

test("docs describe executing code per block (0.12.0): code hash key, modes, swap kinds, fail-closed rules and stated limits", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const review = readFileSync(new URL("../docs/self-review-0.12.0.md", import.meta.url), "utf8");
  for (const [name, doc] of [["README", readme], ["AGENTS", agents], ["SKILL", skill], ["llms", llms]]) {
    for (const f of ["silent_code_swap", "code_every_block", "undeclared_code_change"]) assert.ok(doc.includes(f), `${name} mentions ${f}`);
  }
  for (const [name, doc] of [["README", readme], ["AGENTS", agents], ["SKILL", skill]]) assert.ok(/archive node/.test(doc), `${name} says an archive node is needed`);
  for (const doc of [readme, agents]) for (const f of ["Executing code per block (0.12.0)", "0x3a636f6465", "blake2_256(:code)", "code_swap_spec_unobserved", "noop_code_write", "storage_layout", "KNOWN_CODE_HASHES", "--code-every-block", "code=every_block", "wasm-runtime-overrides", "apply_authorized_upgrade", "state version 0"]) assert.ok(doc.includes(f), `docs mention ${f}`);
  assert.match(changelog, /^## 0\.12\.0/m);
  for (const f of ["silent_code_swap", "set_code_without_checks", "Out of scope", "Fixed", "pruned"]) assert.ok(review.includes(f), `self-review mentions ${f}`);
  const bad = new RegExp(["fl" + "ood", "n4" + "e", "gm" + "ail", "/ho" + "me/", "/work" + "space/"].join("|"), "i");
  assert.ok(!bad.test(review), "self-review carries nothing personal or local");
});

test("docs describe the executed runtime and chain spec (0.13.0): local execution, cross-check, codeSubstitutes, verdicts and out-of-scope assumptions", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const llms = readFileSync(new URL("../llms.txt", import.meta.url), "utf8");
  const changelog = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8");
  const review = readFileSync(new URL("../docs/self-review-0.13.0.md", import.meta.url), "utf8");
  const skill2 = readFileSync(new URL("../skills/flop-voucher-tracker/SKILL.md", import.meta.url), "utf8");
  assert.equal(skill, skill2, "both SKILL.md copies match");
  for (const [name, doc] of [["README", readme], ["AGENTS", agents], ["SKILL", skill], ["llms", llms]]) {
    for (const f of ["Metadata_metadata", "codeSubstitutes", "verified_by_execution", "runtime_unavailable", "chain_spec_unavailable", "--chain-spec", "22.15"]) assert.ok(doc.includes(f), `${name} mentions ${f}`);
  }
  for (const doc of [readme, agents]) {
    for (const f of ["Executed runtime and chain spec (0.13.0)", "missing_host_function", "node_disagrees", "layout_changed", "--code <file>", "FVT_CHAIN_SPEC", "sync_state_genSyncSpec", "485ecb44635609ab261ea3002c3c9fdc7a5dab38caf28a86f654cadf443893be", "Out of scope (each with its assumption)", "Executor determinism", ":heappages", "Chain-spec source"]) assert.ok(doc.includes(f), `docs mention ${f}`);
  }
  assert.match(changelog, /^## 0\.13\.0/m);
  assert.match(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).engines.node, /22\.15/);
  for (const f of ["codeSubstitutes", "Out of scope", "Fixed", "Terminal states never downgrade", "order independent", "Executor determinism"]) assert.ok(review.includes(f), `self-review mentions ${f}`);
  const bad = new RegExp(["fl" + "ood", "n4" + "e", "gm" + "ail", "/ho" + "me/", "/work" + "space/"].join("|"), "i");
  assert.ok(!bad.test(review), "self-review carries nothing personal or local");
});
