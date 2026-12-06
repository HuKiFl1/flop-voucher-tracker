// Synthetic FLOP voucher state for tests: a made-up chain (genesis from test/helpers/synthetic-chain-spec.mjs),
// the well-known public Substrate dev keys Alice and Bob, three instruments,
// their Assets entries and a few pending Ledger::Credits. Nothing here is a
// real account, receipt or transaction.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { toHex } from "../../src/hashing.mjs";
import { headerHash, TIMESTAMP_NOW_KEY, createRpc, systemAccountKey } from "../../src/chain-proof.mjs";
import { keys, encode, LEGS } from "../../src/voucher-proof.mjs";
import { accountId32ToSs58 } from "../../src/ss58.mjs";
import { buildTrie } from "./synthetic-trie.mjs";
import { CODE_KEY } from "../../src/events-proof.mjs";
import { blake2_256 } from "../../src/hashing.mjs";
import { syntheticCode, specOfLabel } from "./synthetic-runtime.mjs";
import { syntheticMetadata } from "./synthetic-metadata.mjs";

const h = (s) => "0x" + createHash("sha256").update(s).digest("hex");
import { SYN_SPEC_GENESIS } from "./synthetic-chain-spec.mjs";
/** Genesis of the synthetic chain spec (recomputed from its storage, registered for the codeSubstitutes check). */
export const SYN_GENESIS = SYN_SPEC_GENESIS;
// Public dev keys (sr25519 //Alice, //Bob), used by every Substrate dev chain.
export const ALICE_ID = "0xd43593c715fdd31c61141abd04a99fd6822c8558854ccde39a5684e7a56da27d";
export const BOB_ID = "0x8eaf04151687736326c9fea17e25fc5287613693c912909cb226aa4794f26a48";
export const ALICE = accountId32ToSs58(ALICE_ID).address;
export const BOB = accountId32ToSs58(BOB_ID).address;
export const INSTR = Object.fromEntries(LEGS.map((l) => [l, h(`instrument-${l}`)]));
export const PALLET = "0x" + Buffer.from("modlflpvchrt").toString("hex").padEnd(64, "0");
const E = 10n ** 18n;

/** Pending credits by name. c3 is Bob's; c4 re-uses c1's receipt and event under a new credit id; c6 has a leg/instrument mismatch. */
export function credits(genesis = SYN_GENESIS) {
  const base = { chain: genesis, block: h("blk-7"), leg: "agent", instrument: INSTR.agent };
  return {
    c1: { id: h("credit-1"), v: { ...base, receipt: h("receipt-1"), index: 1, beneficiary: ALICE_ID, units: 2n * E } },
    c2: { id: h("credit-2"), v: { ...base, receipt: h("receipt-2"), index: 2, beneficiary: ALICE_ID, units: 3n * E } },
    c3: { id: h("credit-3"), v: { ...base, receipt: h("receipt-3"), index: 3, beneficiary: BOB_ID, units: 7n * E } },
    c4: { id: h("credit-4"), v: { ...base, receipt: h("receipt-1"), index: 1, beneficiary: ALICE_ID, units: 2n * E } },
    c5: { id: h("credit-5"), v: { ...base, receipt: h("receipt-5"), index: 5, beneficiary: ALICE_ID, units: 1n * E, leg: "miner_inference_fee", instrument: INSTR.miner_inference_fee } },
    // c6 claims the block-reward leg but names the agent instrument.
    c6: { id: h("credit-6"), v: { ...base, receipt: h("receipt-6"), index: 6, beneficiary: ALICE_ID, units: 9n * E, leg: "miner_block_reward" } },
  };
}

/**
 * Builds the synthetic state and header. opts:
 *   instrumentGenesis  genesis written into the descriptors (default the chain's)
 *   creditNames        which credits exist in state (default all six)
 *   instrumentCount    value stored in CounterForInstruments (default 3)
 *   onHold             Alice's agent hold in units (default 0, i.e. absent)
 *   code               label of the :code in this state (default "code-spec-1014042"); a real
 *                      synthetic wasm runtime (synthetic-runtime.mjs) running spec <n> for "code-spec-<n>"
 *   codeOpts           extra syntheticCode options (metaOpts, mode, spec_version, ...)
 *   rawCode            exact bytes stored at :code instead (e.g. a corrupted blob)
 *   noCode             omit the :code key
 *   wideAccount        store Assets::Account with trailing bytes (layout change)
 *   systemAccount      include System::Account for Alice (80-byte AccountInfo)
 */
export function syntheticState(opts = {}) {
  const g = opts.instrumentGenesis ?? SYN_GENESIS;
  const cs = credits(g);
  const names = opts.creditNames ?? Object.keys(cs);
  const entries = [
    [TIMESTAMP_NOW_KEY, encode.u128(0).subarray(0, 8).fill(0)],
    [keys.instrumentCount(), encode.u32(opts.instrumentCount ?? 3)],
    [keys.creditCount(), encode.u32(names.length)],
  ];
  const ts = Buffer.alloc(8); ts.writeBigUInt64LE(1_764_600_000_000n); entries[0][1] = ts;
  for (const l of LEGS) {
    entries.push([keys.instrument(INSTR[l]), encode.descriptor({ genesis: g, leg: l })]);
    entries.push([keys.asset(INSTR[l]), encode.assetDetails({ owner: PALLET, supply: l === "agent" ? 1000n * E : 0n, accounts: l === "agent" ? 2 : 0 })]);
  }
  entries.push([keys.account(INSTR.agent, ALICE_ID), encode.assetAccount({ balance: 12n * E + 345n })]);
  entries.push([keys.account(INSTR.agent, BOB_ID), encode.assetAccount({ balance: 988n * E - 345n })]);
  if (opts.onHold) entries.push([keys.onHold(INSTR.agent, ALICE_ID), encode.u128(opts.onHold)]);
  for (const n of names) entries.push([keys.credit(cs[n].id), encode.credit(cs[n].v)]);
  let runtime = null;
  if (!opts.noCode) {
    const label = opts.code ?? "code-spec-1014042";
    runtime = runtimeInfo(label, opts.codeOpts);
    if (opts.rawCode) runtime = { ...runtime, blob: Buffer.from(opts.rawCode), hash: toHex(blake2_256(Buffer.from(opts.rawCode))) };
    entries.push([CODE_KEY, runtime.blob]);
  }
  if (opts.wideAccount) {
    const i = entries.findIndex(([k]) => k === keys.account(INSTR.agent, ALICE_ID));
    if (i >= 0) entries[i][1] = Buffer.concat([entries[i][1], Buffer.from([0xff])]);
  }
  if (opts.systemAccount) {
    const b = Buffer.alloc(80);
    b.writeUInt32LE(opts.nonce ?? 3, 0); b.writeUInt32LE(1, 8);
    const free = BigInt(opts.free ?? 0);
    b.writeBigUInt64LE(free & ((1n << 64n) - 1n), 16);
    entries.push([systemAccountKey(ALICE_ID), b]);
  }
  const { root, nodes } = buildTrie(entries);
  const block = { number: 1000, parent_hash: h("parent"), state_root: root, extrinsics_root: h("extrinsics"), digest_logs: [] };
  return { block, hash: headerHash(block), nodes, credits: cs, entries, runtime };
}

/** A synthetic runtime for a code label: its blob, and what an honest node answers for it. */
export function runtimeInfo(label, codeOpts = {}) {
  const o = { spec_version: specOfLabel(label), ...(codeOpts ?? {}) };
  const blob = syntheticCode(label, o);
  return {
    label, blob, hash: toHex(blake2_256(blob)),
    metadata: o.metadata ?? syntheticMetadata(o.metaOpts ?? {}),
    version: { specName: o.spec_name ?? "flop-testnet", specVersion: o.spec_version, transactionVersion: o.transaction_version === undefined ? 2 : o.transaction_version, stateVersion: 1 },
  };
}

const rpcHeader = (b) => ({ parentHash: b.parent_hash, number: "0x" + b.number.toString(16), stateRoot: b.state_root, extrinsicsRoot: b.extrinsics_root, digest: { logs: b.digest_logs } });

/**
 * Fake JSON-RPC over a synthetic state. ctl (mutable) may set:
 *   mode: "finalized" | "no-finalized" | "down"
 *   finalizedNumber  the node's finalized height (default: the block's)
 *   canonical        hash the node reports at the block's height
 *   genesis          genesis the node reports
 *   keysPaged        override for state_getKeysPaged
 *   metadata         hex the node answers to state_getMetadata (default: what the state's runtime executes to)
 *   runtimeVersion   what the node answers to state_getRuntimeVersion (default: the state's runtime's)
 *   syncSpec         answer to sync_state_genSyncSpec (default: Method not found)
 *   codeBlob         hex the node serves for state_getStorage(:code) (default: the state's :code)
 */
export function syntheticRpc(st, ctl = {}) {
  const url = "https://rpc.synthetic";
  const finHash = h("later-finalized");
  const reply = ({ id, method, params }) => {
    const ok = (result) => ({ jsonrpc: "2.0", id, result });
    const fail = { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
    switch (method) {
      case "chain_getFinalizedHead":
        if (ctl.mode === "no-finalized") return fail;
        return ok(ctl.finalizedNumber != null && ctl.finalizedNumber !== st.block.number ? finHash : st.hash);
      case "chain_getHeader":
        if (params?.[0] === st.hash) return ok(rpcHeader(st.block));
        if (params?.[0] === finHash) return ok({ ...rpcHeader(st.block), number: "0x" + ctl.finalizedNumber.toString(16) });
        return ok(null);
      case "chain_getBlockHash":
        return ok(params?.[0] === 0 ? (ctl.genesis ?? SYN_GENESIS) : (ctl.canonical ?? st.hash));
      case "state_getReadProof": {
        if (ctl.prunedCode && (params?.[0] ?? []).includes(CODE_KEY)) return fail;
        return ok({ at: params?.[1], proof: st.nodes });
      }
      case "state_getStorage": {
        if (params?.[0] === CODE_KEY && ctl.codeBlob !== undefined) return ok(ctl.codeBlob);
        const e = st.entries.find(([k]) => k === params?.[0]);
        return ok(e ? toHex(e[1]) : null);
      }
      case "state_getMetadata": return ok(ctl.metadata ?? (st.runtime ? toHex(st.runtime.metadata) : null));
      case "state_getRuntimeVersion": return ok(ctl.runtimeVersion ?? st.runtime?.version ?? null);
      case "sync_state_genSyncSpec": return ctl.syncSpec ? ok(ctl.syncSpec) : fail;
      case "state_getKeysPaged":
        return ok(ctl.keysPaged ?? LEGS.map((l) => keys.instrument(INSTR[l])));
      default: return fail;
    }
  };
  const fetchImpl = async (u, init = {}) => {
    if (ctl.mode === "down") return { ok: false, status: 429, text: async () => "Too many connections" };
    const body = JSON.parse(init.body);
    const out = Array.isArray(body) ? body.map(reply) : reply(body);
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  return { rpc: createRpc({ rpcUrl: url, fetchImpl }), fetchImpl, url };
}
