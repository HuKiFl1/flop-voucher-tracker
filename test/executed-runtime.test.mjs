// 0.13.0: metadata from executing the proven :code, not from the node.
//   runtime-exec: blob -> hash check -> zstd (bomb-limited) -> local wasm
//     executor (allocator + logging only; any other host call fails closed) ->
//     Core_version + Metadata_metadata.
//   runtime-schema: the executed metadata must have the storage layouts,
//     hashers and extrinsic format the tracker's fixed decoders assume.
//   chain-spec: codeSubstitutes must be empty (spec bound to the genesis hash).
//   Integration: every citation kind executes its runtime; the node's
//     state_getMetadata / state_getRuntimeVersion are cross-checks only, and a
//     disagreement refuses (cite) or is invalid (verify).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import zlib from "node:zlib";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  decompressCode, runtimeFromBlob, resolveRuntime, crossCheckNode, decodeRuntimeVersion, decodeOpaqueMetadata,
  clearRuntimeCache, RuntimeError, ZSTD_PREFIX, CODE_BOMB_LIMIT,
} from "../src/runtime-exec.mjs";
import { checkRuntimeSchema, storagePrefix, EXPECTED_STORAGE, SCHEMA_USES, fingerprint } from "../src/runtime-schema.mjs";
import { verifyChainSpec, registerChainSpec, assertChainSpec, chainSpecFor, PUBLISHED_CHAIN_SPECS } from "../src/chain-spec.mjs";
import { buildTrie, EMPTY_TRIE_ROOT } from "../src/trie-build.mjs";
import { parseMetadata } from "../src/scale-metadata.mjs";
import { blake2_256, toHex } from "../src/hashing.mjs";
import { citeAccounts, citeVouchers, verifyCitation, TIMESTAMP_NOW_KEY, systemAccountKey } from "../src/chain-proof.mjs";
import { citeClaimBasis, verifyClaimBasis } from "../src/claim-basis.mjs";
import { citeWindow, verifyWindow, clearMetadataCache } from "../src/window-proof.mjs";
import { PREFIXES } from "../src/voucher-proof.mjs";
import { SYSTEM_EVENTS_KEY, SYSTEM_EVENT_COUNT_KEY, SYSTEM_LAST_RUNTIME_UPGRADE_KEY, KNOWN_METADATA } from "../src/events-proof.mjs";
import { syntheticCode, codeHashOf, runtimeWasm, compressCode, encodeRuntimeVersion } from "./helpers/synthetic-runtime.mjs";
import { syntheticMetadata } from "./helpers/synthetic-metadata.mjs";
import { syntheticChainSpec, SYN_SPEC, SYN_SPEC_GENESIS, synEnv } from "./helpers/synthetic-chain-spec.mjs";
import { syntheticState, syntheticRpc, runtimeInfo, ALICE, ALICE_ID, SYN_GENESIS } from "./helpers/synthetic-vouchers.mjs";
import { makeChain, chainRpc, inherent, signedRemark, bindPayload } from "./helpers/synthetic-chain.mjs";
import { makeWindowChain, windowRpc } from "./helpers/synthetic-window.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const E = 10n ** 18n;
const failed = (v) => v.checks.find((c) => !c.ok);
const clone = (x) => JSON.parse(JSON.stringify(x));
const rejectsCode = (p, code) => assert.rejects(p, (e) => { assert.equal(e.code, code, e.message); return true; });
const FX_ABSENT = "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty"; // public dev key //Charlie: absent in synthetic states

/* ------------------------------ executor unit ------------------------------ */
test("executor: a synthetic runtime runs; output is its own Core_version and Metadata_metadata; raw and zstd blobs both work", async () => {
  clearRuntimeCache();
  const md = syntheticMetadata();
  for (const raw of [false, true]) {
    const blob = syntheticCode("unit-ok", { spec_version: 7, raw });
    const rt = await runtimeFromBlob(blob, { codeHash: toHex(blake2_256(blob)) });
    assert.equal(rt.version.spec_name, "flop-testnet");
    assert.equal(rt.version.spec_version, 7);
    assert.equal(rt.version.transaction_version, 2);
    assert.equal(rt.metadata_hash, toHex(blake2_256(md)));
    assert.ok(Buffer.from(rt.metadata).equals(md));
  }
  assert.ok(syntheticCode("unit-ok", { spec_version: 7 }).subarray(0, 8).equals(ZSTD_PREFIX));
});

test("adversarial executor: hash mismatch, corrupted blob, unknown prefix, non-wasm, decompression bomb all fail closed", async () => {
  clearRuntimeCache();
  const blob = syntheticCode("unit-adv");
  const other = syntheticCode("unit-adv-other");
  await rejectsCode(runtimeFromBlob(blob, { codeHash: toHex(blake2_256(other)) }), "code_hash_mismatch");
  await rejectsCode(runtimeFromBlob(blob, { codeHash: "nope" }), "code_hash_mismatch");
  const corrupt = Buffer.from(blob); corrupt[corrupt.length - 5] ^= 0xff; corrupt[20] ^= 0xff;
  await rejectsCode(runtimeFromBlob(corrupt, { codeHash: toHex(blake2_256(corrupt)) }), "bad_blob");
  assert.throws(() => decompressCode(Buffer.from("not a runtime at all, just bytes")), (e) => e.code === "bad_blob");
  const notWasm = Buffer.concat([ZSTD_PREFIX, zlib.zstdCompressSync(Buffer.from("hello, definitely not wasm"))]);
  assert.throws(() => decompressCode(notWasm), (e) => e.code === "bad_blob" && /not a wasm/.test(e.message));
  const bomb = Buffer.concat([ZSTD_PREFIX, zlib.zstdCompressSync(Buffer.concat([Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]), Buffer.alloc(4 * 1024 * 1024)]))]);
  assert.ok(bomb.length < 4096, "a tiny blob");
  assert.throws(() => decompressCode(bomb, { limit: 1024 * 1024 }), (e) => e.code === "code_bomb");
  assert.equal(decompressCode(bomb).length, 4 * 1024 * 1024 + 8, "under the real 50 MiB limit it decompresses");
  assert.equal(CODE_BOMB_LIMIT, 50 * 1024 * 1024);
});

test("adversarial executor: a missing host function, a trap, an endless loop, an oversized allocation, no __heap_base, and bad output all fail closed", async () => {
  clearRuntimeCache();
  const run = (label, o) => { const b = syntheticCode(label, o); return runtimeFromBlob(b, { codeHash: toHex(blake2_256(b)), timeoutMs: 1500 }); };
  await assert.rejects(run("m-host", { mode: "missing_host" }), (e) => e.code === "missing_host_function" && /ext_test_not_provided_version_1/.test(e.message));
  await rejectsCode(run("m-trap", { mode: { Metadata_metadata: "trap" } }), "trap");
  await rejectsCode(run("m-loop", { mode: { Core_version: "loop" } }), "timeout");
  await rejectsCode(run("m-alloc", { mode: "huge_alloc" }), "allocator");
  await assert.rejects(run("m-nohb", { heapBaseExport: false }), (e) => e.code === "bad_runtime" && /__heap_base/.test(e.message));
  await assert.rejects(run("m-bigmem", { minPages: 20000 }), (e) => e.code === "bad_runtime" && /minimum memory pages/.test(e.message));
  await rejectsCode(run("m-badver", { version: Buffer.from([1, 2, 3]) }), "bad_output");
  await rejectsCode(run("m-badmd", { metadata: Buffer.from("meta-but-junk") }), "bad_output");
  // Trailing bytes after RuntimeVersion or a wrong OpaqueMetadata length are refused too.
  assert.throws(() => decodeRuntimeVersion(Buffer.concat([encodeRuntimeVersion(), Buffer.from([9, 9])])), (e) => e.code === "bad_output");
  assert.throws(() => decodeOpaqueMetadata(Buffer.from([8, 1])), (e) => e.code === "bad_output");
  const v = decodeRuntimeVersion(encodeRuntimeVersion({ spec_version: 5, transaction_version: null, system_version: null }));
  assert.equal(v.spec_version, 5); assert.equal(v.transaction_version, null);
});

test("resolveRuntime: supplied blobs first; a node serving other bytes is skipped and named; none matching is code_unavailable or code_hash_mismatch", async () => {
  clearRuntimeCache();
  const blob = syntheticCode("res-1"), h = codeHashOf("res-1");
  const node = (served) => ({ rpcUrl: "https://n.example", call: async () => (served == null ? null : toHex(served)), batch: async () => [] });
  const viaBlob = await resolveRuntime({ rpcs: [node(syntheticCode("res-2"))], at: "0x" + "11".repeat(32), codeHash: h, blobs: [syntheticCode("res-2"), blob] });
  assert.equal(viaBlob.source, "supplied");
  clearRuntimeCache();
  await rejectsCode(resolveRuntime({ rpcs: [node(syntheticCode("res-2"))], at: "0x" + "11".repeat(32), codeHash: h }), "code_hash_mismatch");
  await rejectsCode(resolveRuntime({ rpcs: [node(null)], at: "0x" + "11".repeat(32), codeHash: h }), "code_unavailable");
  await rejectsCode(resolveRuntime({ rpcs: [], codeHash: h }), "code_unavailable");
  const ok = await resolveRuntime({ rpcs: [node(syntheticCode("res-2")), node(blob)], at: "0x" + "11".repeat(32), codeHash: h });
  assert.equal(ok.code_hash, h);
});

test("crossCheckNode: node metadata or runtime version that differs from the execution is a mismatch, never a fallback", async () => {
  clearRuntimeCache();
  const blob = syntheticCode("cc-1", { spec_version: 1014042 });
  const rt = await runtimeFromBlob(blob, { codeHash: toHex(blake2_256(blob)) });
  const node = (md, rv) => ({ rpcUrl: "https://n.example", batch: async () => [toHex(md), rv] });
  const good = { specName: "flop-testnet", specVersion: 1014042, transactionVersion: 2 };
  assert.equal((await crossCheckNode(node(syntheticMetadata(), good), "0x00", rt)).ok, true);
  assert.equal((await crossCheckNode(node(syntheticMetadata({ ledgerIssuedIndex: 9 }), good), "0x00", rt)).ok, false);
  assert.match((await crossCheckNode(node(syntheticMetadata(), { ...good, specVersion: 1014043 }), "0x00", rt)).detail, /Core_version says/);
  assert.equal((await crossCheckNode(node(syntheticMetadata(), { ...good, transactionVersion: 3 }), "0x00", rt)).ok, false);
  await rejectsCode(crossCheckNode({ rpcUrl: "x", batch: async () => { throw new Error("down"); } }, "0x00", rt), "code_unavailable");
});

/* --------------------------------- schema ---------------------------------- */
test("schema: the executed metadata must match the decoders; field, width, hasher, call index and extrinsic changes are each caught", () => {
  const md = (sc) => parseMetadata(syntheticMetadata({ schema: sc }));
  assert.deepEqual(checkRuntimeSchema(md()).mismatches, []);
  assert.match(checkRuntimeSchema(md({ wideAccountInfo: true })).mismatches.join(), /System::Account: value layout/);
  assert.match(checkRuntimeSchema(md({ accountHashers: ["Twox64Concat", "Blake2_128Concat"] })).mismatches.join(), /Assets::Account: hashers/);
  assert.match(checkRuntimeSchema(md({ remarkIndex: 8 })).mismatches.join(), /System call 7/);
  assert.match(checkRuntimeSchema(md({ extrinsicVersion: 5 })).mismatches.join(), /extrinsic: version 5/);
  assert.match(checkRuntimeSchema(md({ drop: ["Ledger::Credits"] })).mismatches.join(), /Ledger::Credits: not in/);
  // Per citation kind: a balance citation does not care about Ledger, a voucher citation does.
  assert.equal(checkRuntimeSchema(md({ drop: ["Ledger::Credits"] }), SCHEMA_USES.balance).ok, true);
  assert.equal(checkRuntimeSchema(md({ drop: ["Ledger::Credits"] }), SCHEMA_USES.vouchers).ok, false);
  assert.equal(checkRuntimeSchema(md({ remarkIndex: 8 }), SCHEMA_USES.balance).ok, true);
  assert.equal(checkRuntimeSchema(md({ remarkIndex: 8 }), SCHEMA_USES.remark).ok, false);
  assert.throws(() => checkRuntimeSchema(md(), { items: ["Nope::Nope"] }), /no expected layout/);
});

test("schema: every storage prefix the tracker hard-codes is twox128(pallet) ++ twox128(item) of an entry the schema checks", () => {
  const p = (n) => storagePrefix(...n.split("::"));
  assert.equal(PREFIXES.ledgerInstruments, p("Ledger::Instruments"));
  assert.equal(PREFIXES.ledgerInstrumentCount, p("Ledger::CounterForInstruments"));
  assert.equal(PREFIXES.ledgerCredits, p("Ledger::Credits"));
  assert.equal(PREFIXES.ledgerCreditCount, p("Ledger::CounterForCredits"));
  assert.equal(PREFIXES.assetsAsset, p("Assets::Asset"));
  assert.equal(PREFIXES.assetsAccount, p("Assets::Account"));
  assert.equal(PREFIXES.holderOnHold, p("Holder::BalancesOnHold"));
  assert.equal(TIMESTAMP_NOW_KEY, p("Timestamp::Now"));
  assert.ok(systemAccountKey(ALICE_ID).startsWith(p("System::Account")));
  assert.equal(SYSTEM_EVENTS_KEY, p("System::Events"));
  assert.equal(SYSTEM_EVENT_COUNT_KEY, p("System::EventCount"));
  assert.equal(SYSTEM_LAST_RUNTIME_UPGRADE_KEY, p("System::LastRuntimeUpgrade"));
  const names = EXPECTED_STORAGE.map((e) => `${e.pallet}::${e.item}`);
  for (const n of ["Ledger::Instruments", "Assets::Account", "Holder::BalancesOnHold", "Timestamp::Now", "System::Account", "System::Events"]) assert.ok(names.includes(n));
  // Fingerprints ignore Rust type paths but not field names.
  const m = parseMetadata(syntheticMetadata());
  const acct = m.pallets.find((x) => x.name === "System").storage.entries.find((e) => e.name === "Account");
  assert.match(fingerprint(m, acct.type.value), /^\{nonce:u32,/);
});

/* -------------------------------- chain spec -------------------------------- */
test("chain spec: genesis recomputed from raw storage binds the spec; codeSubstitutes present fails hard; child tries and junk are refused", async () => {
  const r = verifyChainSpec(JSON.stringify(SYN_SPEC));
  assert.equal(r.genesis, SYN_SPEC_GENESIS);
  assert.deepEqual(r.code_substitutes, []);
  assert.ok(r.sha256);
  const tampered = syntheticChainSpec({ extraTop: { "0x01": "0x02" } });
  assert.notEqual(verifyChainSpec(tampered).genesis, SYN_SPEC_GENESIS, "any storage change moves the genesis hash");
  const subs = syntheticChainSpec({ codeSubstitutes: { 1234: "0x0061736d01000000" } });
  assert.equal(verifyChainSpec(subs).genesis, SYN_SPEC_GENESIS, "codeSubstitutes are not in the genesis (why the published file is trusted)");
  assert.deepEqual(verifyChainSpec(subs).code_substitutes, ["1234"]);
  assert.throws(() => registerChainSpec(subs), (e) => e.code === "code_substitute");
  assert.throws(() => verifyChainSpec(syntheticChainSpec({ childrenDefault: { "0xaa": {} } })), (e) => e.code === "bad_spec");
  assert.throws(() => verifyChainSpec("{not json"), (e) => e.code === "bad_spec");
  assert.throws(() => verifyChainSpec({ genesis: { runtimeGenesis: {} } }), /not a raw chain spec/);
  assert.equal(buildTrie([]).root, EMPTY_TRIE_ROOT);
  await assert.rejects(assertChainSpec("0x" + "77".repeat(32)), (e) => e.code === "chain_spec_unavailable");
  const fl = PUBLISHED_CHAIN_SPECS["0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800"];
  assert.deepEqual(fl.code_substitutes, []);
  assert.match(fl.source, /^https:\/\/github\.com\/flop-labs\/network\/releases\//);
  // A node that exposes sync_state_genSyncSpec is asked too.
  const node = (res) => ({ call: async () => { if (res instanceof Error) throw res; return res; } });
  assert.equal((await assertChainSpec(SYN_SPEC_GENESIS, { rpc: node(new Error("Method not found")) })).node_sync_spec, "not_exposed");
  assert.equal((await assertChainSpec(SYN_SPEC_GENESIS, { rpc: node({ codeSubstitutes: {} }) })).node_sync_spec, "checked_no_substitutes");
  await assert.rejects(assertChainSpec(SYN_SPEC_GENESIS, { rpc: node({ codeSubstitutes: { 9: "0x00" } }) }), (e) => e.code === "code_substitute");
});

test("adversarial: a substitute present refuses every cite; a citation for a genesis with no checked spec is chain_spec_unavailable", async () => {
  const st = syntheticState({ systemAccount: true });
  await assert.rejects(citeAccounts([ALICE], { rpc: syntheticRpc(st, { syncSpec: { codeSubstitutes: { 500: "0x00" } } }).rpc }), /codeSubstitutes/);
  const c = await citeAccounts([ALICE], { rpc: syntheticRpc(st).rpc });
  assert.equal(c.chain_spec.code_substitutes, 0);
  const other = clone(c); other.chain.genesis_hash = "0x" + "77".repeat(32);
  const v = await verifyCitation(other, { offline: true });
  assert.equal(v.verdict, "chain_spec_unavailable"); assert.equal(v.terminal, false);
  const chain = makeChain({ heights: [1000, 1600, 2200] });
  await assert.rejects(citeClaimBasis(ALICE, { rpc: chainRpc(chain, { syncSpec: { codeSubstitutes: { 7: "0x00" } } }).rpc, samples: 2 }), /codeSubstitutes/);
  const w = makeWindowChain({});
  await assert.rejects(citeWindow(ALICE, { rpc: windowRpc(w, { syncSpec: { codeSubstitutes: { 7: "0x00" } } }).rpc, from: 100 }), /codeSubstitutes/);
});

test("CLI: --chain-spec with codeSubstitutes exits 1; without a checked spec a synthetic citation is chain_spec_unavailable (exit 3); with it, it verifies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fvt-cs-"));
  const st = syntheticState({ systemAccount: true });
  const c = await citeAccounts([ALICE], { rpc: syntheticRpc(st).rpc });
  const f = join(dir, "c.json"); writeFileSync(f, JSON.stringify(c));
  const subs = join(dir, "subs.json"); writeFileSync(subs, JSON.stringify(syntheticChainSpec({ codeSubstitutes: { 1: "0x00" } })));
  const run = (args, env = { ...process.env, FVT_CHAIN_SPEC: "" }) => spawnSync(process.execPath, ["src/cli.mjs", ...args], { cwd: root, encoding: "utf8", env });
  const bad = run(["verify", f, "--offline", "--chain-spec", subs]);
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(JSON.parse(bad.stdout).error, /codeSubstitutes/);
  const none = run(["verify", f, "--offline"]);
  assert.equal(none.status, 3); assert.equal(JSON.parse(none.stdout).verdict, "chain_spec_unavailable");
  const ok = run(["verify", f, "--offline"], synEnv());
  assert.equal(ok.status, 3); assert.equal(JSON.parse(ok.stdout).verdict, "proof_valid_finality_unchecked");
  // Offline re-execution with --code (raw blob file).
  const codeFile = join(dir, "code.bin"); writeFileSync(codeFile, st.runtime.blob);
  const re = run(["verify", f, "--offline", "--code", codeFile], synEnv());
  assert.equal(re.status, 3);
  assert.equal(JSON.parse(re.stdout).code.runtime.reexecuted, true);
});

/* ---------------------------- integration: cites ---------------------------- */
test("prove_balance / prove_vouchers: the runtime is executed from the proven :code; the citation records it; verify re-executes", async () => {
  clearMetadataCache();
  const st = syntheticState({ systemAccount: true, free: 9n });
  const { rpc } = syntheticRpc(st);
  const c = await citeAccounts([ALICE], { rpc });
  const r = c.code.runtime;
  assert.equal(r.code_hash, st.runtime.hash);
  assert.equal(r.metadata_hash, toHex(blake2_256(st.runtime.metadata)));
  assert.equal(r.metadata_source, "local_execution");
  assert.equal(r.schema, "balance");
  assert.equal(c.chain.spec_version, r.spec_version);
  assert.equal(c.chain.transaction_version, 2);
  const v = await verifyCitation(c, { rpc });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
  assert.equal(v.code.runtime.reexecuted, true);
  clearMetadataCache();
  const off = await verifyCitation(c, { offline: true });
  assert.equal(off.code.runtime.reexecuted, false, "offline without --code: recorded, not re-derived");
  assert.ok(off.checks.some((x) => /not re-executed offline/.test(x.detail ?? "")));
  const offCode = await verifyCitation(c, { offline: true, code: [st.runtime.blob] });
  assert.equal(offCode.code.runtime.reexecuted, true);
  const vc = await citeVouchers(ALICE, { rpc });
  assert.equal(vc.code.runtime.schema, "vouchers");
  assert.equal((await verifyCitation(vc, { rpc })).verdict, "valid");
});

test("adversarial: a node serving a :code blob that does not hash to the proven leaf, or a proven blob that is corrupt, makes the cite refuse", async () => {
  clearMetadataCache();
  const st = syntheticState({ systemAccount: true });
  await assert.rejects(citeAccounts([ALICE], { rpc: syntheticRpc(st, { codeBlob: toHex(syntheticCode("someone-else")) }).rpc }), (e) => e.code === "code_hash_mismatch");
  const good = syntheticCode("code-spec-1014042");
  const corrupt = Buffer.from(good); corrupt[corrupt.length - 3] ^= 0x55; corrupt[30] ^= 0x55;
  const bad = syntheticState({ systemAccount: true, rawCode: corrupt });
  await assert.rejects(citeAccounts([ALICE], { rpc: syntheticRpc(bad).rpc }), (e) => e.code === "bad_blob");
  const trapping = syntheticState({ systemAccount: true, codeOpts: { mode: "missing_host" } });
  await assert.rejects(citeAccounts([ALICE], { rpc: syntheticRpc(trapping).rpc }), (e) => e.code === "missing_host_function");
});

test("adversarial: node metadata or runtime version that disagrees with the executed runtime refuses the cite and makes verify invalid", async () => {
  clearMetadataCache();
  const st = syntheticState({ systemAccount: true });
  const otherMd = toHex(syntheticMetadata({ ledgerIssuedIndex: 9 }));
  await assert.rejects(citeAccounts([ALICE], { rpc: syntheticRpc(st, { metadata: otherMd }).rpc }), (e) => e.code === "node_disagrees");
  clearMetadataCache();
  await assert.rejects(citeVouchers(ALICE, { rpc: syntheticRpc(st, { runtimeVersion: { specName: "flop-testnet", specVersion: 1014099, transactionVersion: 2 } }).rpc }), (e) => e.code === "node_disagrees");
  clearMetadataCache();
  const c = await citeAccounts([ALICE], { rpc: syntheticRpc(st).rpc });
  clearMetadataCache();
  const v = await verifyCitation(c, { rpc: syntheticRpc(st, { metadata: otherMd }).rpc });
  assert.equal(v.verdict, "invalid"); assert.match(failed(v).detail, /Metadata_metadata/);
  clearMetadataCache();
  const v2 = await verifyCitation(c, { rpc: syntheticRpc(st, { codeBlob: null }).rpc });
  assert.equal(v2.verdict, "runtime_unavailable"); assert.equal(v2.terminal, false);
});

test("adversarial: the executed metadata says the layout changed (field, hasher, call index) -> refused, even when the node agrees", async () => {
  clearMetadataCache();
  const wide = syntheticState({ systemAccount: true, codeOpts: { metaOpts: { schema: { wideAccountInfo: true } } } });
  await assert.rejects(citeAccounts([ALICE], { rpc: syntheticRpc(wide).rpc }), (e) => e.code === "layout_changed" && /System::Account/.test(e.message));
  const hashers = syntheticState({ codeOpts: { metaOpts: { schema: { accountHashers: ["Twox64Concat", "Blake2_128Concat"] } } } });
  await assert.rejects(citeVouchers(ALICE, { rpc: syntheticRpc(hashers).rpc }), (e) => e.code === "layout_changed" && /hashers/.test(e.message));
  // prove_balance does not read Assets, so the Assets hasher change does not block it.
  const ok = syntheticState({ systemAccount: true, codeOpts: { metaOpts: { schema: { accountHashers: ["Twox64Concat", "Blake2_128Concat"] } } } });
  assert.ok((await citeAccounts([ALICE], { rpc: syntheticRpc(ok).rpc })).code.runtime);
  // A remark block whose runtime moved remark_with_event: the remark is rejected, not read with the old format.
  const chain = makeChain({ heights: [1000, 1600, 2200], body: { 2200: [inherent(1), signedRemark({ payload: bindPayload() })] }, code: { 2200: "remark-moved" }, codeOpts: { "remark-moved": { metaOpts: { schema: { remarkIndex: 8 } } } } });
  const c = await citeClaimBasis(ALICE, { rpc: chainRpc(chain).rpc, samples: 1, remarks: ["2200:1"] });
  assert.equal(c.remark_hints_rejected.length, 1);
  assert.match(c.remark_hints_rejected[0].reason, /System call 7 is missing.*refusing/);
});

test("set_code block: the chain label is the EXECUTING runtime's Core_version (old code), not the node's runtime version at that block (new code)", async () => {
  clearMetadataCache();
  const chain = makeChain({ heights: [1000, 1600, 2200], code: { 2200: "code-spec-1014043" }, envUpdated: { 2200: true } });
  const node = chainRpc(chain);
  const nodeSays = await node.rpc.call("state_getRuntimeVersion", [chain.head.hash]);
  assert.equal(nodeSays.specVersion, 1014043, "the node runs the NEW code in the set_code block's state");
  const c = await citeVouchers(ALICE, { rpc: node.rpc });
  assert.equal(c.code.set_code_block, true);
  assert.equal(c.chain.spec_version, 1014042, "storage in this block was written by the old code");
  assert.equal(c.code.runtime.code_hash, c.code.executing_hash);
  assert.equal((await verifyCitation(c, { rpc: node.rpc })).verdict, "valid");
  const t = clone(c); t.chain.spec_version = 1014043;
  const v = await verifyCitation(t, { offline: true });
  assert.equal(v.verdict, "invalid"); assert.equal(failed(v).name, "code: chain label");
});

test("adversarial verify: tampered runtime records are invalid (metadata hash, wasm hash, schema, code hash)", async () => {
  clearMetadataCache();
  const st = syntheticState({ systemAccount: true });
  const { rpc } = syntheticRpc(st);
  const c = await citeAccounts([ALICE], { rpc });
  for (const edit of [
    (x) => { x.code.runtime.metadata_hash = "0x" + "12".repeat(32); },
    (x) => { x.code.runtime.wasm_hash = "0x" + "12".repeat(32); },
    (x) => { x.code.runtime.schema = "nope"; },
    (x) => { x.code.runtime.code_hash = "0x" + "12".repeat(32); },
    (x) => { x.code.runtime.metadata_source = "node"; },
    (x) => { x.code.storage_layout = "known_release"; },
  ]) {
    const t = clone(c); edit(t);
    clearMetadataCache();
    const v = await verifyCitation(t, { rpc });
    assert.equal(v.verdict, "invalid", JSON.stringify(t.code.runtime));
  }
});

/* --------------------------- integration: windows --------------------------- */
const issued = (units, who = ALICE_ID, ext = 1) => [
  { pallet: "Ledger", event: "Issued", phase: ext, fields: { instrument: "0x" + "00".repeat(32), beneficiary: who, units } },
];
test("code swap mid-range: each code is executed once and decodes its own blocks; pins and snapshots carry executed-runtime records", async () => {
  clearMetadataCache();
  const SWAP = { from: 100, to: 108, envUpdated: { 105: true }, code: { 105: "swapped" }, metaByCode: { swapped: { ledgerIssuedIndex: 9 } } };
  const ch = makeWindowChain(SWAP);
  const node = windowRpc(ch);
  const c = await citeWindow(ALICE, { rpc: node.rpc, from: 100, events: true });
  assert.equal(c.events.metadata.length, 2);
  for (const p of c.events.metadata) {
    assert.equal(p.runtime.metadata_source, "local_execution");
    assert.equal(p.runtime.code_hash, p.code_hash);
    assert.equal(p.hash, p.runtime.metadata_hash);
  }
  assert.notEqual(c.events.metadata[0].hash, c.events.metadata[1].hash);
  assert.equal(c.result.events.code.storage_layout, "verified_by_execution");
  assert.equal(c.code.runtimes.length, 2, "snapshot A runs the old code, snapshot B the swapped one");
  assert.equal(c.chain.spec_version, 1014042);
  assert.ok(c.result.open.some((o) => /Metadata_metadata, executed here/.test(o)));
  const v = await verifyWindow(c, { rpcs: [node.rpc] });
  assert.equal(v.verdict, "valid", JSON.stringify(failed(v)));
  // The node lies about the swapped code's metadata at verify time: invalid.
  clearMetadataCache();
  const liar = windowRpc(ch, { url: "https://liar.example", metadata: (n) => (n >= 105 ? toHex(syntheticMetadata()) : undefined) });
  const vl = await verifyWindow(c, { rpcs: [liar.rpc] });
  assert.equal(vl.verdict, "invalid", JSON.stringify(failed(vl)));
  // Offline: --code re-executes both; without blobs or metadata it is a retry, never a guess.
  clearMetadataCache();
  const off = await verifyWindow(c, { offline: true, code: [ch.codeBytes("code-spec-1014042"), ch.codeBytes("swapped")] });
  assert.equal(off.verdict, "proof_valid_finality_unchecked", JSON.stringify(failed(off)));
  clearMetadataCache();
  assert.equal((await verifyWindow(c, { offline: true })).verdict, "metadata_unavailable");
  // Tampering with a pin's runtime record is invalid.
  const t = clone(c); t.events.metadata[1].runtime.metadata_hash = t.events.metadata[0].hash;
  clearMetadataCache();
  assert.equal((await verifyWindow(t, { rpcs: [node.rpc] })).verdict, "invalid");
});

test("window without events: snapshots execute their runtimes; a node metadata mismatch at a snapshot refuses; the chain label is the newest snapshot's executing runtime", async () => {
  clearMetadataCache();
  const ch = makeWindowChain({ from: 100, to: 104 });
  const c = await citeWindow(ALICE, { rpc: windowRpc(ch).rpc, from: 100 });
  assert.equal(c.code.runtimes.length, 1);
  assert.equal(c.code.runtimes[0].schema, "window");
  assert.equal(c.result.code.storage_layout, "verified_by_execution");
  assert.equal((await verifyWindow(c, { rpcs: [windowRpc(ch).rpc] })).verdict, "valid");
  clearMetadataCache();
  await assert.rejects(citeWindow(ALICE, { rpc: windowRpc(ch, { metadata: toHex(syntheticMetadata({ ledgerIssuedIndex: 9 })) }).rpc, from: 100 }), /disagrees with the executed runtime/);
  const t = clone(c); t.code.runtimes = [];
  assert.equal((await verifyWindow(t, { offline: true })).verdict, "invalid");
  const dup = clone(c); dup.code.runtimes = [c.code.runtimes[0], c.code.runtimes[0]];
  assert.equal((await verifyWindow(dup, { offline: true })).verdict, "invalid", "a duplicated record is not one per hash");
});

test("order independence and terminal states: shuffled runtime records verify the same; a missing chain spec or unserved runtime never hides an invalid proof", async () => {
  clearMetadataCache();
  const ch = makeWindowChain({ from: 100, to: 108, envUpdated: { 105: true }, code: { 105: "swapped" }, metaByCode: { swapped: { ledgerIssuedIndex: 9 } } });
  const node = windowRpc(ch);
  const c = await citeWindow(ALICE, { rpc: node.rpc, from: 100, events: true });
  assert.equal(c.code.runtimes.length, 2);
  const shuffled = clone(c); shuffled.code.runtimes.reverse(); shuffled.events.metadata.reverse();
  const a = await verifyWindow(c, { offline: true, code: [ch.codeBytes("code-spec-1014042"), ch.codeBytes("swapped")] });
  const b = await verifyWindow(shuffled, { offline: true, code: [ch.codeBytes("swapped"), ch.codeBytes("code-spec-1014042")] });
  assert.equal(a.verdict, b.verdict); assert.deepEqual(a.result, b.result);
  // Unknown genesis AND a broken proof: invalid, not a retry.
  const st = syntheticState({ systemAccount: true });
  const pc = await citeAccounts([ALICE], { rpc: syntheticRpc(st).rpc });
  const broken = clone(pc); broken.chain.genesis_hash = "0x" + "77".repeat(32); broken.block.state_root = "0x" + "00".repeat(32);
  assert.equal((await verifyCitation(broken, { offline: true })).verdict, "invalid");
  const wb = clone(c); wb.chain.genesis_hash = "0x" + "77".repeat(32); wb.headers[0].state_root = "0x" + "00".repeat(32);
  assert.equal((await verifyWindow(wb, { offline: true })).verdict, "invalid");
  // Runtime blob unserved but the proof broken: invalid.
  clearMetadataCache();
  const nb = clone(pc); nb.items[0].value = "0x00";
  assert.equal((await verifyCitation(nb, { rpc: syntheticRpc(st, { codeBlob: null }).rpc })).verdict, "invalid");
});

test("caches are content-addressed: the same code hash at another block reuses the execution; a different code hash never does", async () => {
  clearRuntimeCache();
  const a = syntheticCode("cache-a"), b = syntheticCode("cache-b", { metaOpts: { ledgerIssuedIndex: 9 } });
  const ra = await runtimeFromBlob(a, { codeHash: toHex(blake2_256(a)) });
  const rb = await runtimeFromBlob(b, { codeHash: toHex(blake2_256(b)) });
  assert.notEqual(ra.metadata_hash, rb.metadata_hash);
  assert.equal(ra.version.spec_version, rb.version.spec_version, "same spec label, different code, different metadata");
  assert.equal(await runtimeFromBlob(a, { codeHash: toHex(blake2_256(a)) }), ra);
});
