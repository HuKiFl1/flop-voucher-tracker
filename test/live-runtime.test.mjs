// Live checks for 0.13.0 local runtime execution and the chain-spec check.
// Skipped unless FVT_LIVE=1. Run: FVT_LIVE=1 node --test test/live-runtime.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRpc, DEFAULT_RPC_URL, citeAccounts, verifyCitation } from "../src/chain-proof.mjs";
import { runtimeFromBlob, clearRuntimeCache } from "../src/runtime-exec.mjs";
import { checkRuntimeSchema } from "../src/runtime-schema.mjs";
import { verifyChainSpec, PUBLISHED_CHAIN_SPECS } from "../src/chain-spec.mjs";
import { KNOWN_METADATA, KNOWN_CODE_HASHES } from "../src/events-proof.mjs";
import { blake2_256, toHex } from "../src/hashing.mjs";

const LIVE = process.env.FVT_LIVE === "1";
const opts = { skip: !LIVE && "set FVT_LIVE=1", timeout: 10 * 60_000 };
const FLOP = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
const DEV_ALICE = "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY"; // public Substrate dev key
const rpc = () => createRpc({ rpcUrl: process.env.FLOP_RPC_URL ?? DEFAULT_RPC_URL, timeoutMs: 120_000 });
const CODE = "0x3a636f6465";

async function execAt(r, at) {
  const hex = await r.call("state_getStorage", [CODE, at]);
  const blob = Buffer.from(hex.slice(2), "hex");
  return runtimeFromBlob(blob, { codeHash: toHex(blake2_256(blob)) });
}

test("live: the finalized :code executes locally; Metadata_metadata matches the node and the release pin; schema passes", opts, async () => {
  clearRuntimeCache();
  const r = rpc();
  const at = await r.call("chain_getFinalizedHead");
  const rt = await execAt(r, at);
  const nodeMd = await r.call("state_getMetadata", [at]);
  const nodeRv = await r.call("state_getRuntimeVersion", [at]);
  assert.equal(rt.metadata_hash, toHex(blake2_256(Buffer.from(nodeMd.slice(2), "hex"))));
  assert.equal(rt.version.spec_version, nodeRv.specVersion);
  assert.equal(rt.version.transaction_version, nodeRv.transactionVersion);
  const key = `${rt.version.spec_name}/${rt.version.spec_version}`;
  if (KNOWN_METADATA[key]) { assert.equal(rt.metadata_hash, KNOWN_METADATA[key]); assert.equal(rt.code_hash, KNOWN_CODE_HASHES[key]); }
  assert.deepEqual(checkRuntimeSchema(rt.md).mismatches, []);
  console.log(key, rt.code_hash, rt.metadata_hash);
});

test("live: the older 1014042 runtime (block 745003) executes to its release metadata pin", opts, async () => {
  clearRuntimeCache();
  const r = rpc();
  const at = await r.call("chain_getBlockHash", [745003]);
  const rt = await execAt(r, at);
  assert.equal(rt.version.spec_version, 1014042);
  assert.equal(rt.code_hash, KNOWN_CODE_HASHES["flop-testnet/1014042"]);
  assert.equal(rt.metadata_hash, KNOWN_METADATA["flop-testnet/1014042"]);
});

test("live: the published FLOP Testnet chain spec hashes to the pin, recomputes the genesis, and has no codeSubstitutes", opts, async () => {
  const pin = PUBLISHED_CHAIN_SPECS[FLOP];
  const res = await fetch(pin.source, { redirect: "follow" });
  assert.equal(res.status, 200);
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(createHash("sha256").update(buf).digest("hex"), pin.sha256.replace(/^0x/, ""));
  const v = verifyChainSpec(buf);
  assert.equal(v.genesis, FLOP);
  assert.deepEqual(v.code_substitutes, []);
});

test("live: prove_balance executes the runtime and verifies", opts, async () => {
  clearRuntimeCache();
  const r = rpc();
  const c = await citeAccounts([DEV_ALICE], { rpc: r });
  assert.equal(c.code.storage_layout, "verified_by_execution");
  assert.equal(c.code.runtime.metadata_source, "local_execution");
  const v = await verifyCitation(c, { rpc: r });
  assert.ok(["valid", "not_finalized_on_node"].includes(v.verdict), JSON.stringify(v.checks.filter((x) => !x.ok)));
  assert.equal(v.code.runtime.reexecuted, true);
});
