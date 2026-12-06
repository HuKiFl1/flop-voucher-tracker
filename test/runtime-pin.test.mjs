// 0.11.1: event decoding pinned to System::LastRuntimeUpgrade at block N, with a
// cross-check against the parent's proven LastRuntimeUpgrade, the
// RuntimeEnvironmentUpdated header digest (set_code blocks) and the node's
// state_getRuntimeVersion. Includes the live FLOP Testnet set_code boundary
// (block 745004, public chain data) and synthetic upgrade paths.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeWindowChain, windowRpc, ALICE } from "./helpers/synthetic-window.mjs";
import { citeWindow, verifyWindow, decodeLastRuntimeUpgrade } from "../src/window-proof.mjs";
import { checkExecutingRuntime, headerSignalsRuntimeEnvironmentUpdate } from "../src/events-proof.mjs";
import { proofDb, lookup } from "../src/trie.mjs";
import { blockFromRpcHeader, headerHash } from "../src/chain-proof.mjs";

const LRU_KEY = "0x26aa394eea5630e07c48ae0c9558cef7f9cce9c888469bb1a0dceaa129672ef8";

function liveBoundary() {
  const fx = JSON.parse(readFileSync(new URL("./fixtures/set-code-boundary-live.json", import.meta.url)));
  return fx.blocks.map((b) => {
    const header = { hash: b.hash, ...blockFromRpcHeader(b.header) };
    assert.equal(headerHash(header), b.hash, "fixture header hashes to its block hash");
    const l = lookup(header.state_root, LRU_KEY, proofDb(b.last_runtime_upgrade_proof));
    return { number: b.number, header, lru: l.found ? decodeLastRuntimeUpgrade(l.value) : null, node: { spec_name: b.node_runtime_version.spec_name, spec_version: b.node_runtime_version.spec_version } };
  });
}

test("live set_code boundary: LastRuntimeUpgrade at the set_code block names the executing spec; state_getRuntimeVersion is one block early", () => {
  const bs = liveBoundary();
  const at = (n) => bs.find((b) => b.number === n);
  assert.equal(at(745004).lru.spec_version, 1014042);
  assert.equal(at(745004).node.spec_version, 1014047); // one block early
  assert.equal(headerSignalsRuntimeEnvironmentUpdate(at(745004).header), true);
  assert.equal(at(745005).lru.spec_version, 1014047);
  assert.equal(headerSignalsRuntimeEnvironmentUpdate(at(745003).header), false);
  for (const n of [745004, 745005, 745006]) {
    const b = at(n), p = at(n - 1);
    const r = checkExecutingRuntime({
      number: n, lru: b.lru, parentLru: p.lru,
      codeChange: headerSignalsRuntimeEnvironmentUpdate(b.header), parentCodeChange: headerSignalsRuntimeEnvironmentUpdate(p.header),
      parentNodeRuntime: p.node, nodeRuntime: b.node,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.spec.spec_version, n === 745004 ? 1014042 : 1014047);
  }
});

test("cross-check fails closed: missing LastRuntimeUpgrade, downgrade, unchanged across a code change, parent/child disagreement, node disagreement", () => {
  const v42 = { spec_name: "flop-testnet", spec_version: 1014042 }, v47 = { spec_name: "flop-testnet", spec_version: 1014047 };
  const base = { number: 10, lru: v42, parentLru: v42 };
  assert.equal(checkExecutingRuntime(base).ok, true);
  assert.match(checkExecutingRuntime({ ...base, lru: null }).reason, /no System::LastRuntimeUpgrade in this block/);
  assert.match(checkExecutingRuntime({ ...base, parentLru: null }).reason, /no System::LastRuntimeUpgrade at the parent/);
  assert.match(checkExecutingRuntime({ ...base, lru: v42, parentLru: v47 }).reason, /went down/);
  assert.match(checkExecutingRuntime({ ...base, parentCodeChange: true }).reason, /unchanged/);
  assert.match(checkExecutingRuntime({ ...base, lru: v47, parentLru: v42 }).reason, /no RuntimeEnvironmentUpdated digest/);
  assert.match(checkExecutingRuntime({ ...base, lru: v47, parentLru: v42, codeChange: true, parentCodeChange: true }).reason, /stock FRAME writes it in the next block/);
  assert.match(checkExecutingRuntime({ ...base, parentNodeRuntime: v47 }).reason, /the node reports runtime/);
  assert.match(checkExecutingRuntime({ ...base, nodeRuntime: v47 }).reason, /no RuntimeEnvironmentUpdated digest/);
  // Expected skew: set_code block, node at N names the new spec -> still ok, decoded with the old spec.
  const skew = checkExecutingRuntime({ ...base, codeChange: true, nodeRuntime: v47, parentNodeRuntime: v42 });
  assert.equal(skew.ok, true); assert.equal(skew.spec.spec_version, 1014042);
  // First block of the new runtime: parent is the set_code block; node's runtime at the parent is not used.
  const first = checkExecutingRuntime({ ...base, lru: v47, parentLru: v42, parentCodeChange: true, parentNodeRuntime: v42 });
  assert.equal(first.ok, true); assert.equal(first.node_check, "not_used_parent_is_set_code_block");
  // spec_name change counts as a change.
  assert.match(checkExecutingRuntime({ ...base, lru: { spec_name: "other", spec_version: 1014042 } }).reason, /changed from the parent/);
});

async function cite(spec, opts = {}, ctl = {}) {
  const ch = makeWindowChain(spec);
  const node = windowRpc(ch, ctl);
  const c = await citeWindow(ALICE, { rpc: node.rpc, events: true, ...opts });
  return { ch, node, c };
}

test("synthetic set_code boundary: the set_code block is decoded with the old spec from LastRuntimeUpgrade", async () => {
  // set_code in 105 (digest 0x08); LastRuntimeUpgrade becomes 1014043 at 106.
  const { c, node } = await cite({ from: 100, to: 105, envUpdated: { 105: true }, spec: { 106: 1014043 } }, { from: 100, to: 105 });
  assert.equal(c.result.events.verdict, "complete_empty", JSON.stringify(c.result.events.missing));
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(v.checks.filter((x) => !x.ok)));
});

test("synthetic unusual paths are flagged, not guessed: code change without spec bump; LastRuntimeUpgrade change without digest", async () => {
  // codeMode "off" is the 0.11 behaviour: the :code hash is not read, so a digest at an unchanged spec stays undetectable.
  const a = await cite({ from: 100, to: 105, envUpdated: { 104: true } }, { from: 100, to: 105, codeMode: "off" });
  assert.equal(a.c.result.events.verdict, "incomplete_proof");
  const m = a.c.result.events.missing.find((x) => x.block === 105);
  assert.match(m.reason, /signals a runtime environment update but LastRuntimeUpgrade is unchanged/);
  const va = await verifyWindow(a.c, { rpcs: [a.node.rpc] });
  assert.equal(va.verdict, "valid", "the flagged block is part of the recomputed result");
  const b = await cite({ from: 100, to: 106, spec: { 105: 1014043 } }, { from: 100, to: 106 }).catch((e) => e);
  // A LastRuntimeUpgrade change makes the window's runtime non-uniform (0.10 rule): refused outright.
  assert.ok(b instanceof Error && /runtime/.test(b.message), String(b?.message ?? b));
});

test("order independence: shuffled events proofs give the same result across the boundary", async () => {
  const { c, node } = await cite({ from: 100, to: 105, envUpdated: { 105: true } }, { from: 100, to: 105 });
  const s = JSON.parse(JSON.stringify(c));
  s.events.proofs.reverse(); s.headers.reverse();
  const v = await verifyWindow(s, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid");
  assert.deepEqual(v.result, c.result);
});

test("LastRuntimeUpgrade missing at a block, or proven absent at its parent: flagged", async () => {
  const a = await cite({ from: 100, to: 105, lruMissing: { 103: true } }, { from: 100, to: 105 });
  assert.equal(a.c.result.events.verdict, "incomplete_proof");
  assert.match(a.c.result.events.missing.find((x) => x.block === 103).reason, /no System::LastRuntimeUpgrade in this block/);
  const b = await cite({ from: 100, to: 105, lruMissing: { 102: true } }, { from: 100, to: 105 });
  assert.ok(b.c.result.events.missing.some((x) => x.block === 103 && /no System::LastRuntimeUpgrade at the parent/.test(x.reason)), JSON.stringify(b.c.result.events.missing));
});

test("node runtime version disagreeing with LastRuntimeUpgrade away from a set_code block: flagged; at a state whose code is executed it refuses (0.13.0)", async () => {
  // The node lies at 102 and 103 only (not at a snapshot or pin state): those blocks are flagged.
  const { c, node } = await cite({ from: 100, to: 105 }, { from: 100, to: 105 }, { runtimeVersion: (n) => (n === 102 || n === 103 ? 1014099 : undefined) });
  assert.equal(c.result.events.verdict, "incomplete_proof");
  assert.ok(c.result.events.missing.length > 0 && c.result.events.missing.every((x) => /the node reports runtime flop-testnet\/1014099/.test(x.reason)), JSON.stringify(c.result.events.missing));
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid");
  // Everywhere: its runtime version contradicts the executed Core_version at the pinned state -> refuse.
  await assert.rejects(cite({ from: 100, to: 105 }, { from: 100, to: 105 }, { runtimeVersion: 1014099 }), /disagrees with the executed runtime/);
});

test("offline verify applies the proven cross-check (LastRuntimeUpgrade + digest) and says the node comparison was not asked", async () => {
  const { c } = await cite({ from: 100, to: 105, envUpdated: { 104: true } }, { from: 100, to: 105, codeMode: "off" });
  const { syntheticMetadata } = await import("./helpers/synthetic-metadata.mjs");
  const v2 = await verifyWindow(c, { offline: true, metadata: [syntheticMetadata()] });
  assert.ok(v2.checks.some((x) => x.name === "events: executing runtime" && /offline/.test(x.detail)), JSON.stringify(v2.checks));
  assert.equal(v2.verdict, "proof_valid_finality_unchecked", JSON.stringify(v2.checks.filter((x) => !x.ok)));
  assert.ok(v2.result.events.missing.some((x) => x.block === 105));
});

test("recorded node runtime versions: offline verify replays the cross-check; a node that contradicts them online is invalid", async () => {
  const { syntheticMetadata } = await import("./helpers/synthetic-metadata.mjs");
  const { c, ch } = await cite({ from: 100, to: 105 }, { from: 100, to: 105 }, { runtimeVersion: (n) => (n === 102 || n === 103 ? 1014099 : undefined) });
  assert.equal(c.result.events.verdict, "incomplete_proof");
  assert.ok(c.events.node_runtime_versions.length > 0);
  const off = await verifyWindow(c, { offline: true, metadata: [syntheticMetadata()] });
  assert.equal(off.verdict, "proof_valid_finality_unchecked", JSON.stringify(off.checks.filter((x) => !x.ok)));
  assert.deepEqual(off.result, c.result);
  const liar = windowRpc(ch, { url: "https://contra.synthetic.example", runtimeVersion: 1014050 });
  const on = await verifyWindow(c, { rpcs: [liar.rpc], metadata: [syntheticMetadata()] });
  assert.equal(on.verdict, "invalid");
  assert.match(on.checks.find((x) => !x.ok).detail, /not the pinned|the citation recorded|disagree|runtime version/);
  const bad = JSON.parse(JSON.stringify(c)); bad.events.node_runtime_versions.push({ ...bad.events.node_runtime_versions[0] });
  const vb = await verifyWindow(bad, { offline: true, metadata: [syntheticMetadata()] });
  assert.equal(vb.verdict, "invalid");
});

test("metadata pin for a window ending at the set_code block is the old (executing) spec, not the node's new one", async () => {
  const { c } = await cite({ from: 100, to: 105, envUpdated: { 105: true }, spec: { 106: 1014043 } }, { from: 100, to: 105 });
  assert.equal(c.events.metadata.length, 1);
  assert.equal(c.events.metadata[0].spec_version, 1014042);
  assert.equal(c.events.node_runtime_versions.find((x) => x.block_hash === c.headers.find((h) => h.number === 105).hash).spec_version, 1014043);
});
