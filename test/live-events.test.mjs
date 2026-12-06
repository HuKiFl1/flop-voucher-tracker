// Live smoke test for events mode against the public FLOP Testnet node.
// Skipped unless FVT_LIVE=1 (the public node is slow: 10 to 20 s per read
// proof). Run: FVT_LIVE=1 node --test test/live-events.test.mjs
// No account is hard-coded: the second cite picks a beneficiary of a Ledger
// credit found in the first window.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRpc, DEFAULT_RPC_URL } from "../src/chain-proof.mjs";
import { citeWindow, verifyWindow, cachedMetadata, retryingRpc } from "../src/window-proof.mjs";
import { eventsProofAt } from "../src/events-proof.mjs";
import { decodeEvents } from "../src/scale-metadata.mjs";
import { accountId32ToSs58 } from "../src/ss58.mjs";
import { KNOWN_METADATA, KNOWN_CODE_HASHES } from "../src/events-proof.mjs";

const LIVE = process.env.FVT_LIVE === "1";
const DEV_ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"; // public Substrate dev key
const BLOCKS = Number(process.env.FVT_LIVE_BLOCKS ?? 4);

test("live: events window on FLOP Testnet; every block proven or named; a found credit is classified and verifies", { skip: !LIVE && "set FVT_LIVE=1", timeout: 30 * 60_000 }, async () => {
  const rpc = retryingRpc(createRpc({ rpcUrl: process.env.FLOP_RPC_URL ?? DEFAULT_RPC_URL, timeoutMs: 120_000 }), 3);
  const fin = await rpc.call("chain_getHeader", [await rpc.call("chain_getFinalizedHead")]);
  const to = parseInt(fin.number, 16) - 2;
  const c = await citeWindow(DEV_ALICE, { rpc, from: to - BLOCKS, to, events: true, eventsBatch: 1, retries: 2 });
  console.log(c.claim);
  const ev = c.result.events;
  assert.equal(c.schema, "flop-voucher-tracker/window-proof@2");
  assert.ok(["complete_empty", "not_empty", "incomplete_proof"].includes(ev.verdict));
  assert.equal(ev.blocks_proven + ev.missing.length, BLOCKS);
  const pin = c.events.metadata[0];
  console.log("metadata pin", pin.spec_name, pin.spec_version, pin.hash, "release pin:", KNOWN_METADATA[`${pin.spec_name}/${pin.spec_version}`] === pin.hash);
  console.log("per-block proof bytes", c.events.proofs.map((p) => p.proof.reduce((s, x) => s + (x.length - 2) / 2, 0)));
  const v = await verifyWindow(c, { rpcs: [rpc] });
  console.log("verify", v.verdict);
  assert.ok(["valid", "not_finalized_on_node"].includes(v.verdict), JSON.stringify(v.checks.filter((x) => !x.ok)));

  // Pick a beneficiary of a Ledger credit in the window and prove it is found.
  const md = cachedMetadata(pin.hash);
  assert.ok(md, "the pinned metadata is loaded");
  const byHash = new Map(c.headers.map((h) => [h.hash, h]));
  let who = null;
  for (const p of c.events.proofs) {
    const raw = eventsProofAt(byHash.get(p.block_hash), p.proof);
    const hit = decodeEvents(md, raw.events_bytes).find((e) => e.pallet === "Ledger" && (e.event === "Issued" || e.event === "Credited"));
    if (hit) { who = hit.fields.beneficiary; break; }
  }
  if (!who) { console.log("no Ledger credit in this window; second half skipped"); return; }
  const enc = accountId32ToSs58(who);
  assert.ok(enc.ok, enc.error);
  const c2 = await citeWindow(enc.address, { rpc, from: to - BLOCKS, to, events: true, eventsBatch: 1, retries: 2 });
  console.log(c2.claim, JSON.stringify(c2.result.events.counts), JSON.stringify(c2.result.events.reconcile));
  assert.equal(c2.result.events.verdict, "not_empty");
  assert.ok(c2.result.events.findings.some((f) => f.kind === "credit_issued" || f.kind === "credit_pending"));
  const v2 = await verifyWindow(c2, { rpcs: [rpc] });
  assert.ok(["valid", "not_finalized_on_node"].includes(v2.verdict));
});

test("live: :code hash pinned across the real set_code block 745004 (public chain data): swap recorded, both runtimes are known releases and execute locally to their release metadata", { skip: !LIVE && "set FVT_LIVE=1", timeout: 30 * 60_000 }, async () => {
  const rpc = retryingRpc(createRpc({ rpcUrl: process.env.FLOP_RPC_URL ?? DEFAULT_RPC_URL, timeoutMs: 120_000 }), 3);
  // 745001..745004 ends at the set_code block (spec 1014042 executes all of it); 745005.. runs 1014047.
  const before = await citeWindow(DEV_ALICE, { rpc, from: 745001, to: 745004, events: true, eventsBatch: 1, retries: 2 });
  const ev = before.result.events;
  console.log("swaps", JSON.stringify(ev.code.swaps.map((s) => [s.block, s.kind, s.old_code_hash.slice(0, 12), s.new_code_hash.slice(0, 12)])));
  assert.deepEqual(ev.code.swaps.map((s) => [s.block, s.kind]), [[745004, "code_swap_spec_unobserved"]]);
  assert.equal(ev.code.storage_layout, "verified_by_execution");
  assert.equal(before.events.metadata[0].known_release_code, true);
  assert.equal(before.events.metadata[0].runtime.metadata_source, "local_execution");
  assert.equal(before.events.metadata[0].runtime.metadata_hash, KNOWN_METADATA["flop-testnet/1014042"]);
  assert.equal(ev.code.swaps[0].old_code_hash, KNOWN_CODE_HASHES["flop-testnet/1014042"]);
  assert.equal(ev.code.swaps[0].new_code_hash, KNOWN_CODE_HASHES["flop-testnet/1014047"]);
  assert.ok(JSON.stringify(before.events.code).length < 8000, "the multi-megabyte :code value is not in the citation");
  const after = await citeWindow(DEV_ALICE, { rpc, from: 745005, to: 745009, events: true, eventsBatch: 1, retries: 2, codeMode: "every_block" });
  assert.deepEqual(after.result.events.code.swaps, []);
  assert.equal(after.result.events.code.executing_code_hashes[0], KNOWN_CODE_HASHES["flop-testnet/1014047"]);
  for (const c of [before, after]) {
    const v = await verifyWindow(c, { rpcs: [rpc] });
    assert.ok(["valid", "not_finalized_on_node"].includes(v.verdict), JSON.stringify(v.checks.filter((x) => !x.ok)));
  }
});
