// A synthetic multi-block FLOP chain for claim-basis tests: made-up genesis, the
// public dev keys Alice and Bob, one voucher state per block (Alice's balance and
// hold can differ block to block), block bodies with signed remark extrinsics,
// and a fake JSON-RPC that answers like a node. Nothing here is a real account,
// block or transaction.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { toHex } from "../../src/hashing.mjs";
import { headerHash, TIMESTAMP_NOW_KEY, createRpc } from "../../src/chain-proof.mjs";
import { keys, encode, LEGS } from "../../src/voucher-proof.mjs";
import { encodeCompact } from "../../src/trie.mjs";
import { orderedTrie } from "../../src/ordered-trie.mjs";
import { encodeClaimRemark, encodeRemarkCall } from "../../src/claim-remark.mjs";
import { buildTrie } from "./synthetic-trie.mjs";
import { CODE_KEY } from "../../src/events-proof.mjs";
import { runtimeInfo } from "./synthetic-vouchers.mjs";
import { ALICE, ALICE_ID, BOB, BOB_ID, INSTR, SYN_GENESIS, PALLET } from "./synthetic-vouchers.mjs";

export { ALICE, ALICE_ID, BOB, BOB_ID, SYN_GENESIS };
const h = (s) => "0x" + createHash("sha256").update(s).digest("hex");
const E = 10n ** 18n;
export const EVM_A = "0x" + "aa".repeat(20);
export const EVM_B = "0x" + "bb".repeat(20);
export const CONTRACT = "0x" + "cc".repeat(20);

/** A signed v4 extrinsic from `signerId` (fake signature) ending in a remark call. */
export function signedRemark({ signerId = ALICE_ID, payload, callIndex = 7, nonce = 0, scheme = 1 }) {
  const call = encodeRemarkCall(payload, callIndex);
  const sigLen = scheme === 2 ? 65 : 64;
  const body = Buffer.concat([
    Buffer.from([0x84, 0x00]), Buffer.from(signerId.slice(2), "hex"), Buffer.from([scheme]), Buffer.alloc(sigLen, 7),
    Buffer.from([0x00]), encodeCompact(nonce), encodeCompact(0), Buffer.from([0x00]), call,
  ]);
  return Buffer.concat([encodeCompact(body.length), body]);
}
/** An unsigned timestamp-style inherent. */
export function inherent(ms) {
  const body = Buffer.concat([Buffer.from([0x04, 0x03, 0x00]), encodeCompact(ms)]);
  return Buffer.concat([encodeCompact(body.length), body]);
}
export const bindPayload = (o = {}) => encodeClaimRemark({ action: "bind", genesis: SYN_GENESIS, evmChainId: 998, contract: CONTRACT, evmAddress: EVM_A, nonce: 1, ...o });
export const pledgePayload = (o = {}) => encodeClaimRemark({ action: "pledge", genesis: SYN_GENESIS, evmChainId: 998, contract: CONTRACT, evmAddress: EVM_A, nonce: 2, noteId: h("note-1"), ...o });

/**
 * spec: { heights: [..], balance: {height: units}, hold: {height: units}, specVersion: {height: n},
 *         time: {height: ms}, body: {height: [Buffer,...]}, layout: 0|1, genesis,
 *         code: {height: label} (carries forward; default "code-spec-<specVersion at that height>",
 *               a synthetic wasm runtime running that spec), codeOpts: {label: syntheticCode opts},
 *         envUpdated: {height: true}, wideAccount: {height: true}, noCode: {height: true} }
 */
export function makeChain(spec = {}) {
  const genesis = spec.genesis ?? SYN_GENESIS;
  const heights = [...spec.heights].sort((a, b) => a - b);
  const layout = spec.layout ?? 0;
  const blocks = new Map();
  let parent = h("parent-of-first");
  for (const n of heights) {
    const ms = spec.time?.[n] ?? 1_764_600_000_000 + n * 1000;
    const entries = [[TIMESTAMP_NOW_KEY, (() => { const t = Buffer.alloc(8); t.writeBigUInt64LE(BigInt(ms)); return t; })()],
      [keys.instrumentCount(), encode.u32(3)], [keys.creditCount(), encode.u32(0)]];
    for (const l of LEGS) {
      entries.push([keys.instrument(INSTR[l]), encode.descriptor({ genesis, leg: l })]);
      entries.push([keys.asset(INSTR[l]), encode.assetDetails({ owner: PALLET, supply: l === "agent" ? 1000n * E : 0n, accounts: l === "agent" ? 2 : 0 })]);
    }
    const bal = spec.balance?.[n] ?? 10n * E;
    entries.push([keys.account(INSTR.agent, ALICE_ID), encode.assetAccount({ balance: bal })]);
    entries.push([keys.account(INSTR.agent, BOB_ID), encode.assetAccount({ balance: 5n * E })]);
    if (spec.hold?.[n]) entries.push([keys.onHold(INSTR.agent, ALICE_ID), encode.u128(spec.hold[n])]);
    const latest = (m, dflt) => { const ks = Object.keys(m ?? {}).map(Number).filter((k) => k <= n).sort((a, b) => a - b); return ks.length ? m[ks[ks.length - 1]] : dflt; };
    let runtime = null;
    if (!spec.noCode?.[n]) {
      const label = latest(spec.code, null) ?? `code-spec-${spec.specVersion?.[n] ?? 1014042}`;
      runtime = runtimeInfo(label, spec.codeOpts?.[label]);
      entries.push([CODE_KEY, runtime.blob]);
    }
    if (spec.wideAccount?.[n]) {
      const i = entries.findIndex(([k]) => k === keys.account(INSTR.agent, ALICE_ID));
      if (i >= 0) entries[i][1] = Buffer.concat([entries[i][1], Buffer.from([0xff])]);
    }
    const st = buildTrie(entries);
    const body = spec.body?.[n] ?? [inherent(ms)];
    const t = orderedTrie(body, layout);
    const block = { number: n, parent_hash: parent, state_root: st.root, extrinsics_root: t.root, digest_logs: [...(spec.envUpdated?.[n] ? ["0x08"] : [])] };
    const hash = headerHash(block);
    blocks.set(n, { block, hash, nodes: st.nodes, body, trie: t, specVersion: spec.specVersion?.[n] ?? 1014042, runtime, entries });
    parent = hash;
  }
  const byHash = new Map([...blocks.values()].map((b) => [b.hash, b]));
  return { genesis, heights, blocks, byHash, head: blocks.get(heights[heights.length - 1]), layout };
}

const rpcHeader = (b) => ({ parentHash: b.parent_hash, number: "0x" + b.number.toString(16), stateRoot: b.state_root, extrinsicsRoot: b.extrinsics_root, digest: { logs: b.digest_logs } });

/**
 * Fake node over a chain. ctl (mutable): url, finalizedHeight, canonical {height: hash}, genesis,
 * down (HTTP 429), calls (counter), noState (heights whose state is "discarded"),
 * metadata / runtimeVersion (override the node's state_getMetadata / state_getRuntimeVersion
 * answers: a value, or a function of the block), syncSpec (sync_state_genSyncSpec answer),
 * noCodeBlob (state_getStorage(:code) answers null).
 */
export function chainRpc(chain, ctl = {}) {
  const url = ctl.url ?? "https://rpc-a.synthetic.example";
  ctl.calls = ctl.calls ?? {};
  const finHash = () => (ctl.finalizedHeight != null ? chain.blocks.get(ctl.finalizedHeight)?.hash : chain.head.hash);
  const reply = ({ id, method, params }) => {
    ctl.calls[method] = (ctl.calls[method] ?? 0) + 1;
    const ok = (result) => ({ jsonrpc: "2.0", id, result });
    const fail = (message = "Method not found") => ({ jsonrpc: "2.0", id, error: { code: -32601, message } });
    switch (method) {
      case "chain_getFinalizedHead": return ok(finHash());
      case "chain_getHeader": { const b = chain.byHash.get(params?.[0]); return ok(b ? rpcHeader(b.block) : null); }
      case "chain_getBlockHash": {
        if (params?.[0] === 0) return ok(ctl.genesis ?? chain.genesis);
        const n = params?.[0];
        return ok(ctl.canonical?.[n] ?? chain.blocks.get(n)?.hash ?? null);
      }
      case "chain_getBlock": {
        const b = chain.byHash.get(params?.[0]);
        return ok(b ? { block: { header: rpcHeader(b.block), extrinsics: b.body.map((x) => toHex(x)) } } : null);
      }
      case "state_getReadProof": {
        const b = chain.byHash.get(params?.[1]);
        if (!b || ctl.noState?.includes(b.block.number)) return fail("State already discarded");
        if (ctl.prunedCode?.includes(b.block.number) && (params[0] ?? []).includes(CODE_KEY)) return fail("State already discarded for block");
        return ok({ at: params[1], proof: b.nodes });
      }
      case "state_getStorage": {
        const b = chain.byHash.get(params?.[1]);
        if (!b || ctl.noState?.includes(b.block.number)) return fail("State already discarded");
        if (params?.[0] === CODE_KEY && ctl.noCodeBlob) return ok(null);
        const e = b.entries.find(([k]) => k === params?.[0]);
        return ok(e ? toHex(e[1]) : null);
      }
      case "state_getMetadata": {
        const b = chain.byHash.get(params?.[0]);
        const o = typeof ctl.metadata === "function" ? ctl.metadata(b) : ctl.metadata;
        return ok(o ?? (b?.runtime ? toHex(b.runtime.metadata) : null));
      }
      case "state_getRuntimeVersion": {
        const b = chain.byHash.get(params?.[0]);
        const o = typeof ctl.runtimeVersion === "function" ? ctl.runtimeVersion(b) : ctl.runtimeVersion;
        return ok(o ?? b?.runtime?.version ?? null);
      }
      case "sync_state_genSyncSpec": return ctl.syncSpec ? ok(ctl.syncSpec) : fail();
      case "state_getKeysPaged": return ok(LEGS.map((l) => keys.instrument(INSTR[l])));
      default: return fail();
    }
  };
  const fetchImpl = async (u, init = {}) => {
    if (ctl.down) return { ok: false, status: 429, text: async () => "Too many connections" };
    const body = JSON.parse(init.body);
    const out = Array.isArray(body) ? body.map(reply) : reply(body);
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  return { rpc: createRpc({ rpcUrl: url, fetchImpl }), fetchImpl, url, ctl };
}
