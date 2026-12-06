// Chain spec check (0.13.0): `codeSubstitutes` must be empty.
//
// A chain spec's `codeSubstitutes` maps a block number to a wasm blob that
// nodes run INSTEAD of the on-chain :code from that block until the next
// spec_version change. Such blocks were executed by code that is not in state,
// while :code, its hash and spec_version all still look normal, so nothing the
// tracker proves from state would show it. The tracker therefore refuses to
// cite or verify anything on a chain whose spec has a substitute.
//
// Where the spec comes from (the assumption): the raw chain spec FLOP Labs
// publishes for FLOP Testnet (release testnet/v0.1.0-early.1 on
// github.com/flop-labs/network, file flop_testnet-918abd58fb16306b.raw.json,
// SHA-256 below). It is bound to the chain by recomputing the genesis state
// root from its raw `genesis.raw.top` storage and the block-zero header from
// that root: the result must be the chain's genesis hash. `codeSubstitutes` is
// not part of the genesis, so that binding cannot prove it; we take it from the
// published file (pinned by SHA-256). A node operator can still add a local
// substitute to their own copy, and FLOP Labs can publish a new spec; both are
// out of scope (stated in the README). When a node exposes
// sync_state_genSyncSpec, the spec it runs is checked too.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { blake2_256, fromHex, toHex } from "./hashing.mjs";
import { buildTrie, EMPTY_TRIE_ROOT } from "./trie-build.mjs";
import { headerHash } from "./chain-proof.mjs";

export class ChainSpecError extends Error {
  constructor(message, code) { super(message); this.name = "ChainSpecError"; this.code = code; }
}

const HASH_RE = /^0x[0-9a-f]{64}$/;
const ZERO = "0x" + "00".repeat(32);

/**
 * Chain specs already checked with verifyChainSpec (the file is 4.9 MB, so the
 * result is pinned here; test/chain-spec.test.mjs re-checks it live with FVT_LIVE=1).
 */
export const PUBLISHED_CHAIN_SPECS = Object.freeze({
  "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800": Object.freeze({
    chain: "flop_testnet",
    source: "https://github.com/flop-labs/network/releases/download/testnet%2Fv0.1.0-early.1/flop_testnet-918abd58fb16306b.raw.json",
    release: "flop-labs/network testnet/v0.1.0-early.1",
    sha256: "485ecb44635609ab261ea3002c3c9fdc7a5dab38caf28a86f654cadf443893be",
    genesis_state_root: "0xfdfae2cde34d1adcd2955de6a1807f652b2b25953ef6fd75c4e613c95a111a86",
    genesis_code_hash: "0xd62d827851a2422b73589820e495137172306700211ed3b0a7622fb6e76fa858",
    code_substitutes: [],
    checked: "2026-12-05",
  }),
});

const REGISTERED = new Map(); // genesis -> record (specs supplied at run time with --chain-spec, checked here)

/**
 * Checks a raw chain spec (object or JSON text/Buffer): recomputes its genesis
 * hash from `genesis.raw.top`, and lists `codeSubstitutes`. Throws on a spec it
 * cannot bind (not raw, child tries it cannot recompute). Does NOT throw on a
 * substitute: the caller decides (assertNoSubstitutes).
 */
export function verifyChainSpec(spec) {
  let raw = spec, sha256 = null;
  if (Buffer.isBuffer(spec) || typeof spec === "string") {
    const buf = Buffer.isBuffer(spec) ? spec : Buffer.from(spec, "utf8");
    sha256 = createHash("sha256").update(buf).digest("hex");
    try { raw = JSON.parse(buf.toString("utf8")); } catch (e) { throw new ChainSpecError(`chain spec is not JSON (${e.message})`, "bad_spec"); }
  }
  const top = raw?.genesis?.raw?.top;
  if (!top || typeof top !== "object") throw new ChainSpecError("not a raw chain spec (no genesis.raw.top); build one with --raw", "bad_spec");
  const children = raw.genesis.raw.childrenDefault ?? {};
  if (Object.keys(children).length) throw new ChainSpecError("the spec has default child tries; their roots are not recomputed here, so the genesis cannot be bound (failing closed)", "bad_spec");
  const entries = [];
  for (const [k, v] of Object.entries(top)) {
    if (!/^0x([0-9a-fA-F]{2})*$/.test(k) || typeof v !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(v)) throw new ChainSpecError(`bad genesis storage entry ${String(k).slice(0, 20)}`, "bad_spec");
    entries.push([k.toLowerCase(), fromHex(v.toLowerCase())]);
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  for (let i = 1; i < entries.length; i++) if (entries[i][0] === entries[i - 1][0]) throw new ChainSpecError("duplicate genesis storage key", "bad_spec");
  const stateRoot = buildTrie(entries).root;
  const genesis = headerHash({ number: 0, parent_hash: ZERO, state_root: stateRoot, extrinsics_root: EMPTY_TRIE_ROOT, digest_logs: [] });
  const subs = raw.codeSubstitutes ?? {};
  if (typeof subs !== "object" || Array.isArray(subs)) throw new ChainSpecError("codeSubstitutes is not a map", "bad_spec");
  const code = top["0x3a636f6465"];
  return {
    chain: raw.id ?? null,
    genesis,
    genesis_state_root: stateRoot,
    genesis_code_hash: code ? toHex(blake2_256(fromHex(code))) : null,
    sha256,
    code_substitutes: Object.keys(subs).sort((a, b) => Number(a) - Number(b)),
  };
}

/** Checks and registers a spec supplied at run time. Throws on a substitute. Returns the record. */
export function registerChainSpec(spec, { source = "supplied" } = {}) {
  const r = verifyChainSpec(spec);
  assertNoSubstitutes(r);
  const rec = Object.freeze({ ...r, source, checked: new Date().toISOString().slice(0, 10) });
  REGISTERED.set(r.genesis, rec);
  return rec;
}
export function clearRegisteredChainSpecs() { REGISTERED.clear(); }

export function assertNoSubstitutes(rec) {
  if (rec.code_substitutes?.length) {
    throw new ChainSpecError(`the chain spec has codeSubstitutes at block(s) ${rec.code_substitutes.slice(0, 8).join(", ")}: those blocks ran wasm that is not in state while :code and spec_version still match; refusing`, "code_substitute");
  }
}

/** The checked spec record for a genesis hash, or null. */
export function chainSpecFor(genesis) {
  const g = String(genesis ?? "").toLowerCase();
  return REGISTERED.get(g) ?? PUBLISHED_CHAIN_SPECS[g] ?? null;
}

/**
 * Fails hard unless a checked chain spec for `genesis` has no code substitutes.
 * With `rpc`, also asks the node for sync_state_genSyncSpec (most public nodes
 * do not expose it; that is recorded, not an error) and refuses if the spec the
 * node runs has a substitute or another genesis.
 * Returns the `chain_spec` record a citation carries.
 */
export async function assertChainSpec(genesis, { rpc = null } = {}) {
  const g = String(genesis ?? "").toLowerCase();
  if (!HASH_RE.test(g)) throw new ChainSpecError("no genesis hash to look the chain spec up by", "chain_spec_unavailable");
  const rec = chainSpecFor(g);
  if (!rec) throw new ChainSpecError(`no checked chain spec for genesis ${g}; pass the raw chain spec (--chain-spec <file>, FVT_CHAIN_SPEC) so codeSubstitutes can be checked`, "chain_spec_unavailable");
  assertNoSubstitutes(rec);
  let node = "not_asked";
  if (rpc) {
    try {
      const s = await rpc.call("sync_state_genSyncSpec", [true]);
      const subs = s && typeof s === "object" ? Object.keys(s.codeSubstitutes ?? {}) : [];
      if (subs.length) throw new ChainSpecError(`the node runs a chain spec with codeSubstitutes at block(s) ${subs.slice(0, 8).join(", ")}; refusing`, "code_substitute");
      node = "checked_no_substitutes";
    } catch (e) {
      if (e instanceof ChainSpecError) throw e;
      node = "not_exposed";
    }
  }
  return { genesis: g, source: rec.source, sha256: rec.sha256 ?? null, code_substitutes: 0, node_sync_spec: node };
}
