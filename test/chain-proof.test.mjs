import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { blake2b, blake2_256, twox128, xxhash64, toHex, fromHex } from "../src/hashing.mjs";
import { decodeNode, lookup, proofDb, encodeCompact, decodeCompact, ProofError } from "../src/trie.mjs";
import {
  citeAccounts, verifyCitation, createRpc, headerHash, systemAccountKey, decodeAccountInfo,
  TIMESTAMP_NOW_KEY, CITATION_SCHEMA, FINALITY, UNPROVEN_SOURCES,
} from "../src/chain-proof.mjs";
import { SOURCE_SPECS } from "../src/provenance.mjs";
import { FX, FX_HASH, FX_NUMBER, FX_PRESENT, FX_ABSENT, fakeChain } from "./helpers/fake-chain.mjs";
import { syntheticState, syntheticRpc, ALICE } from "./helpers/synthetic-vouchers.mjs";

const RPC = "https://rpc.test";
const root = fileURLToPath(new URL("..", import.meta.url));
const clone = (x) => structuredClone(x);
const rpcFor = (state) => createRpc({ rpcUrl: RPC, fetchImpl: fakeChain(state, { url: RPC }) });
const offline = (c) => verifyCitation(c, { offline: true });
const failed = (r) => r.checks.find((c) => !c.ok)?.name;

/* -------------------------------- hashing -------------------------------- */
test("blake2b matches node's blake2b512 and known blake2b-256 vectors", () => {
  for (const n of [0, 1, 3, 127, 128, 129, 255, 256, 1000]) {
    const d = Buffer.alloc(n, n & 0xff);
    assert.equal(blake2b(d, 64).toString("hex"), createHash("blake2b512").update(d).digest("hex"), `len ${n}`);
  }
  assert.equal(toHex(blake2_256(new Uint8Array())), "0x0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8");
});

test("twox128 / xxhash64 give the well-known Substrate prefixes", () => {
  assert.equal(toHex(twox128("System")), "0x26aa394eea5630e07c48ae0c9558cef7");
  assert.equal(toHex(Buffer.concat([twox128("Timestamp"), twox128("Now")])), TIMESTAMP_NOW_KEY);
  assert.equal(xxhash64(Buffer.alloc(0), 0), 0xef46db3751d8e999n);
});

test("SCALE compact round-trips at every width", () => {
  for (const n of [0, 1, 63, 64, 16383, 16384, 2 ** 30 - 1, 2 ** 30, 2 ** 40]) {
    const e = encodeCompact(n);
    assert.equal(decodeCompact(e).value, n);
    assert.equal(decodeCompact(e).len, e.length);
  }
});

/* --------------------------- header and proof ---------------------------- */
test("fixture header hashes to its finalized block hash", () => {
  assert.equal(headerHash(FX.block), FX_HASH);
});

test("fixture proof: present value, hashed (state v1) value, and proof of absence", () => {
  const db = proofDb(FX.proof);
  const ts = lookup(FX.block.state_root, TIMESTAMP_NOW_KEY, db);
  assert.equal(ts.found, true);
  assert.equal(toHex(ts.value), FX.items[0].value);
  const acct = lookup(FX.block.state_root, FX.items[1].key, db);
  assert.equal(acct.found, true);
  assert.equal(acct.value.length, 80, "AccountInfo is stored by hash under state version 1");
  assert.equal(decodeAccountInfo(acct.value).free, FX.items[1].decoded.free);
  const none = lookup(FX.block.state_root, FX.items[2].key, db);
  assert.equal(none.found, false);
});

test("a missing node is an incomplete proof, never 'absent'", () => {
  const db = proofDb(FX.proof);
  // Drop the hashed AccountInfo value: the walk reaches the leaf but cannot read the value.
  const valueHash = toHex(blake2_256(fromHex(FX.items[1].value)));
  db.delete(valueHash);
  assert.throws(() => lookup(FX.block.state_root, FX.items[1].key, db), (e) => e instanceof ProofError && e.code === "incomplete_proof");
  // A key under a subtree the proof never covered also throws instead of saying absent.
  const other = systemAccountKey("0x" + "cd".repeat(32));
  try { const r = lookup(FX.block.state_root, other, proofDb(FX.proof)); assert.equal(r.found, false); }
  catch (e) { assert.equal(e.code, "incomplete_proof"); }
});

test("decodeNode rejects malformed encodings", () => {
  assert.throws(() => decodeNode(Buffer.from([])), ProofError);
  assert.throws(() => decodeNode(Buffer.from([0x00, 0x00])), ProofError);
  assert.throws(() => decodeNode(Buffer.from([0x0f])), ProofError);
  assert.throws(() => decodeNode(Buffer.from([0x42, 0xab])), ProofError, "truncated leaf");
  const real = fromHex(FX.proof[0]);
  assert.throws(() => decodeNode(Buffer.concat([real, Buffer.from([0])])), ProofError, "trailing bytes");
});

/* -------------------------------- verify --------------------------------- */
test("verify offline: the captured citation passes every local check", async () => {
  const r = await offline(FX);
  assert.equal(r.verdict, "proof_valid_finality_unchecked");
  assert.equal(r.valid, false, "offline is never 'valid': finality is unchecked");
  assert.equal(r.terminal, false);
  assert.equal(r.as_of.block_hash, FX_HASH);
  assert.equal(r.items.find((i) => i.address === FX_ABSENT).found, false);
  assert.equal(r.checks.filter((c) => !c.ok).map((c) => c.name).join(), "finality");
});

test("order independence: shuffled, reversed and duplicated proof nodes verify the same", async () => {
  for (const proof of [[...FX.proof].reverse(), [...FX.proof, ...FX.proof], [FX.proof[3], ...FX.proof.filter((_, i) => i !== 3)]]) {
    const r = await offline({ ...clone(FX), proof });
    assert.equal(r.verdict, "proof_valid_finality_unchecked");
  }
});

const TAMPER = {
  "flipped byte in a proof node": (c) => { const i = 2; const b = fromHex(c.proof[i]); b[b.length - 1] ^= 1; c.proof[i] = toHex(b); },
  "removed proof node": (c) => { c.proof = c.proof.slice(1); },
  "empty proof": (c) => { c.proof = []; },
  "changed state_root": (c) => { c.block.state_root = "0x" + "11".repeat(32); },
  "changed block number": (c) => { c.block.number += 1; },
  "changed block hash": (c) => { c.block.hash = "0x" + "22".repeat(32); },
  "changed digest log": (c) => { c.block.digest_logs = c.block.digest_logs.slice(1); },
  "inflated balance value": (c) => { const b = fromHex(c.items[1].value); b[16] ^= 0xff; c.items[1].value = toHex(b); },
  "inflated decoded balance": (c) => { c.items[1].decoded.free = "999" + c.items[1].decoded.free; },
  "value claimed for an absent account": (c) => { c.items[2].value = c.items[1].value; c.items[2].decoded = c.items[1].decoded; },
  "present account claimed absent": (c) => { c.items[1].value = null; c.items[1].decoded = null; },
  "address swapped onto another account's proof": (c) => { c.items[1].address = FX_ABSENT; },
  "key swapped to another account": (c) => { c.items[1].key = c.items[2].key; },
  "account_id swapped (key recomputed)": (c) => { c.items[1].account_id = "0x" + "ab".repeat(32); c.items[1].key = systemAccountKey(c.items[1].account_id); },
  "duplicate item": (c) => { c.items.push(clone(c.items[1])); },
  "unknown item kind": (c) => { c.items[1].kind = "voucher_total"; },
  "block time not the proven Timestamp::Now": (c) => { c.block.time = "2030-01-01T00:00:00.000Z"; },
  "block time with no timestamp item": (c) => { c.items.shift(); },
  "best-head citation": (c) => { c.finality.head = "best"; },
  "wrong schema": (c) => { c.schema = "something-else"; },
  "uppercase hex hash": (c) => { c.block.hash = c.block.hash.toUpperCase().replace("0X", "0x"); },
};

for (const [name, mutate] of Object.entries(TAMPER)) {
  test(`tampered citation fails: ${name}`, async () => {
    const c = clone(FX);
    mutate(c);
    const r = await offline(c);
    assert.equal(r.verdict, "invalid", `${name}: got ${r.verdict}`);
    assert.equal(r.valid, false);
    assert.equal(r.terminal, true);
    assert.ok(failed(r), "names the failed check");
  });
}

test("verify online: header re-fetched by hash, canonical and finalized -> valid (terminal)", async () => {
  const state = { mode: "finalized" };
  const r = await verifyCitation(FX, { rpc: rpcFor(state) });
  assert.equal(r.verdict, "valid");
  assert.equal(r.valid, true);
  assert.equal(r.terminal, true);
  for (const n of ["genesis", "header_by_hash", "canonical", "finalized"]) assert.ok(r.checks.find((c) => c.name === n)?.ok, n);
  assert.ok(state.methods.includes("chain_getHeader"));
  assert.ok(!state.methods.includes("state_getReadProof"), "verify never re-reads state; the proof is the evidence");
});

test("verify online: a node that has not finalized that height yet -> not_finalized_on_node (retry, not valid)", async () => {
  const state = { mode: "finalized", finalizedHash: "0x" + "33".repeat(32), finalizedNumber: FX_NUMBER - 5 };
  const r = await verifyCitation(FX, { rpc: rpcFor(state) });
  assert.equal(r.verdict, "not_finalized_on_node");
  assert.equal(r.valid, false);
  assert.equal(r.terminal, false);
});

test("verify online: a different block at that height (fork / reorged) -> invalid", async () => {
  const r = await verifyCitation(FX, { rpc: rpcFor({ mode: "finalized", canonical: "0x" + "44".repeat(32) }) });
  assert.equal(r.verdict, "invalid");
  assert.equal(failed(r), "canonical");
});

test("verify online: another chain's genesis -> invalid", async () => {
  const r = await verifyCitation(FX, { rpc: rpcFor({ mode: "finalized", genesis: "0x" + "55".repeat(32) }) });
  assert.equal(r.verdict, "invalid");
  assert.equal(failed(r), "genesis");
});

test("verify online: a node with no block at that height is a retry, not a verdict", async () => {
  const r = await verifyCitation(FX, { rpc: rpcFor({ mode: "finalized", canonical: null, finalizedHash: "0x" + "66".repeat(32), finalizedNumber: FX_NUMBER + 10 }) });
  assert.equal(r.verdict, "proof_valid_finality_unchecked");
  assert.equal(r.terminal, false);
});

test("verify online: a node serving a different header for the cited hash -> invalid", async () => {
  const lying = await verifyCitation(FX, { rpc: rpcFor({ mode: "bad-header", finalizedHash: "0x" + "66".repeat(32), finalizedNumber: FX_NUMBER + 10 }) });
  assert.equal(lying.verdict, "invalid");
  assert.equal(failed(lying), "header_by_hash");
});

test("verify online: RPC 429 keeps the proof result and leaves finality unchecked (retry later)", async () => {
  const r = await verifyCitation(FX, { rpc: rpcFor({ mode: "down" }) });
  assert.equal(r.verdict, "proof_valid_finality_unchecked");
  assert.match(r.error, /429/);
});

test("verify never contacts the RPC for a citation that already failed offline", async () => {
  const state = { mode: "finalized" };
  const c = clone(FX); c.block.state_root = "0x" + "11".repeat(32);
  const r = await verifyCitation(c, { rpc: rpcFor(state) });
  assert.equal(r.verdict, "invalid");
  assert.equal(state.calls, 0);
});

test("verify uses the RPC you give it, not one named inside the citation", async () => {
  const c = clone(FX); c.chain.rpc = "https://evil.example";
  const state = { mode: "finalized" };
  const r = await verifyCitation(c, { rpc: rpcFor(state) });
  assert.equal(r.verdict, "valid");
  assert.equal(r.verified_against, RPC);
});

/* --------------------------------- cite ---------------------------------- */
test("citeAccounts builds a citation from the finalized head and it verifies", async () => {
  const st = syntheticState({ systemAccount: true, free: 42n });
  const { rpc } = syntheticRpc(st);
  const c = await citeAccounts([ALICE, FX_ABSENT], { rpc, now: () => Date.parse("2026-12-01T18:05:00Z") });
  assert.equal(c.schema, CITATION_SCHEMA);
  assert.deepEqual(c.finality, { ...FINALITY });
  assert.equal(c.finality.reorg_depth_assumed, 0);
  assert.equal(c.block.hash, st.hash);
  assert.equal(c.items[1].decoded.free, "42");
  assert.equal(c.items[2].value, null);
  assert.equal(c.code.storage_layout, "verified_by_execution");
  assert.ok(c.code.executing_hash);
  assert.equal(c.code.runtime.code_hash, c.code.executing_hash);
  assert.equal(c.code.runtime.metadata_source, "local_execution");
  assert.equal(c.chain.spec_version, 1014042);
  assert.equal(c.chain_spec.code_substitutes, 0);
  assert.equal((await verifyCitation(c, { rpc })).verdict, "valid");
  // A pre-0.12 citation with no code field still verifies.
  const { code, ...old } = c;
  assert.equal((await verifyCitation(old, { offline: true })).verdict, "proof_valid_finality_unchecked");
});

test("citeAccounts refuses without a finalized head (no best-head fallback)", async () => {
  await assert.rejects(citeAccounts([FX_PRESENT], { rpc: rpcFor({ mode: "no-finalized" }) }), /chain_getFinalizedHead/);
});

test("citeAccounts refuses a header that does not hash to the finalized hash", async () => {
  await assert.rejects(citeAccounts([FX_PRESENT], { rpc: rpcFor({ mode: "bad-header" }) }), /hashes to/);
});

test("citeAccounts refuses a proof that does not cover the asked keys", async () => {
  await assert.rejects(citeAccounts([FX_PRESENT], { rpc: rpcFor({ mode: "finalized", proof: FX.proof.slice(0, 3) }) }), /not in the proof/);
});

test("citeAccounts rejects bad input before any network call", async () => {
  const state = { mode: "finalized" };
  await assert.rejects(citeAccounts(["nope"], { rpc: rpcFor(state) }), /SS58/);
  await assert.rejects(citeAccounts([], { rpc: rpcFor(state) }), /at least one/);
  assert.equal(state.calls, 0);
});

test("every off-chain source is labelled unproven with a reason", () => {
  for (const [name, spec] of Object.entries(SOURCE_SPECS)) {
    if (spec.kind === "chain") continue;
    assert.ok(UNPROVEN_SOURCES[name], `${name} has an unproven reason`);
  }
  assert.match(UNPROVEN_SOURCES.vouchers, /indexer's copy of Assets::Account/);
  assert.match(UNPROVEN_SOURCES.vouchers, /prove_vouchers/);
});

/* ---------------------------------- CLI ---------------------------------- */
function runCli(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, ["src/cli.mjs", ...args], { cwd: root, timeout: 20_000, env: { ...process.env, FLOP_RPC_URL: "http://127.0.0.1:9" } }, (e, stdout) => resolve({ code: e?.code ?? 0, out: JSON.parse(stdout) }));
  });
}

test("CLI verify: exit 3 offline for a good citation, exit 1 for a tampered one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fvt-cite-"));
  const good = join(dir, "good.json");
  writeFileSync(good, JSON.stringify(FX));
  const bad = join(dir, "bad.json");
  const t = clone(FX); t.items[1].decoded.free = "1" + t.items[1].decoded.free; writeFileSync(bad, JSON.stringify(t));
  const a = await runCli(["verify", good, "--offline"]);
  assert.equal(a.code, 3);
  assert.equal(a.out.verdict, "proof_valid_finality_unchecked");
  const b = await runCli(["verify", bad, "--offline"]);
  assert.equal(b.code, 1);
  assert.equal(b.out.verdict, "invalid");
});

/* --------------------------------- HTTP ---------------------------------- */
test("GET /api/prove returns a citation that verifies; bad input is a 400 with proof: null", async () => {
  const { createApp, defaultConfig } = await import("../server/app.mjs");
  const dir = mkdtempSync(join(tmpdir(), "fvt-prove-http-"));
  const st = syntheticState({ systemAccount: true, free: 42n });
  const syn = syntheticRpc(st);
  const app = createApp({ ...defaultConfig({}), port: 0, host: "127.0.0.1", pollMs: 0, alertPollMs: 0, dataDir: join(dir, "data"), rpcUrl: syn.url }, { fetchImpl: syn.fetchImpl });
  const { port } = await app.start();
  try {
    const ok = await fetch(`http://127.0.0.1:${port}/api/prove?address=${ALICE}`);
    assert.equal(ok.status, 200);
    const c = await ok.json();
    assert.equal(c.block.hash, st.hash);
    assert.ok(c.code.executing_hash);
    assert.equal((await verifyCitation(c, { offline: true })).verdict, "proof_valid_finality_unchecked");
    const bad = await fetch(`http://127.0.0.1:${port}/api/prove?address=nope`);
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).proof, null);
    const post = await fetch(`http://127.0.0.1:${port}/api/prove`, { method: "POST" });
    assert.equal(post.status, 405, "still GET-only");
  } finally { await app.stop(); }
});
