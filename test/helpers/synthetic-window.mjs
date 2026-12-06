// A synthetic, fully linked FLOP-like chain for window-proof tests: made-up
// genesis, the public dev keys Alice and Bob, per-block voucher state, account
// nonce, runtime info and pending credits, block bodies with signed extrinsics,
// and a fake JSON-RPC that returns MINIMAL read proofs (only the nodes the
// requested keys touch), the way a real node does. Nothing here is a real
// account, block or transaction.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { toHex } from "../../src/hashing.mjs";
import { headerHash, createRpc } from "../../src/chain-proof.mjs";
import { keys, encode, LEGS, PREFIXES } from "../../src/voucher-proof.mjs";
import { encodeCompact } from "../../src/trie.mjs";
import { orderedTrie } from "../../src/ordered-trie.mjs";
import { systemAccountKey, SYSTEM_LAST_RUNTIME_UPGRADE_KEY, encodeLastRuntimeUpgrade } from "../../src/window-proof.mjs";
import { buildTrie } from "./synthetic-trie.mjs";
import { minimalProof } from "./minimal-proof.mjs";
import { ALICE, ALICE_ID, BOB, BOB_ID, INSTR, SYN_GENESIS, PALLET, runtimeInfo } from "./synthetic-vouchers.mjs";
import { specOfLabel } from "./synthetic-runtime.mjs";
import { signedRemark, inherent, bindPayload, pledgePayload } from "./synthetic-chain.mjs";
import { syntheticMetadata, encodeEvents } from "./synthetic-metadata.mjs";
import { SYSTEM_EVENTS_KEY, SYSTEM_EVENT_COUNT_KEY, CODE_KEY } from "../../src/events-proof.mjs";

export { ALICE, ALICE_ID, BOB, BOB_ID, SYN_GENESIS, INSTR, signedRemark, inherent, bindPayload, pledgePayload };
const h = (s) => "0x" + createHash("sha256").update(s).digest("hex");
const E = 10n ** 18n;

export function accountInfo({ nonce = 0, providers = 1, free = 0n } = {}) {
  const b = Buffer.alloc(80);
  b.writeUInt32LE(nonce, 0); b.writeUInt32LE(0, 4); b.writeUInt32LE(providers, 8); b.writeUInt32LE(0, 12);
  b.writeBigUInt64LE(BigInt(free) & ((1n << 64n) - 1n), 16);
  return b;
}
/** A signed v4 extrinsic from `signerId` that is not a remark (a made-up call). */
export function signedOther({ signerId = ALICE_ID, nonce = 0 } = {}) {
  const body = Buffer.concat([
    Buffer.from([0x84, 0x00]), Buffer.from(signerId.slice(2), "hex"), Buffer.from([1]), Buffer.alloc(64, 9),
    Buffer.from([0x00]), encodeCompact(nonce), encodeCompact(0), Buffer.from([0x00]), Buffer.from([0x05, 0x03, 0x01, 0x02, 0x03]),
  ]);
  return Buffer.concat([encodeCompact(body.length), body]);
}
export const credit = (name, o = {}) => ({ id: h(`wcredit-${name}`), v: { chain: SYN_GENESIS, block: h(`wblk-${name}`), receipt: h(`wreceipt-${name}`), index: 1, leg: "agent", instrument: INSTR.agent, beneficiary: ALICE_ID, units: 2n * E, ...o } });

/**
 * spec: { from, to, balance: {n: units}, hold: {n: units}, nonce: {n: k}, spec: {n: version},
 *         credits: {n: [credit,...]}, body: {n: [Buffer,...]}, aliceMissing: {n: true}, instrumentCount, layout,
 *         events: {n: [event,...]}, rawEvents: {n: Buffer}, eventCount: {n: k}, metaOpts: {version: opts},
 *         envUpdated: {n: true} (RuntimeEnvironmentUpdated digest 0x08 in N's header: a set_code block),
 *         lruMissing: {n: true} (no System::LastRuntimeUpgrade), specName: {n: name},
 *         code: {n: label} (the :code in block n's state, carried forward; default "code-spec-<spec executing n+1>"),
 *         metaByCode: {label: opts} (metadata the runtime with that :code serves; default metaOpts[spec]),
 *         noCode: {n: true} (no :code key in the state) }
 * Every block carries System::Events (default: one ExtrinsicSuccess) and System::EventCount.
 * Values carry forward: balance/nonce/hold/spec at n is the latest given at or below n.
 */
export function makeWindowChain(spec = {}) {
  const from = spec.from ?? 100, to = spec.to ?? 110;
  const latest = (m, n, dflt) => { const ks = Object.keys(m ?? {}).map(Number).filter((k) => k <= n).sort((a, b) => a - b); return ks.length ? m[ks[ks.length - 1]] : dflt; };
  const blocks = new Map();
  // :code in block n's state. Default: a code named after the spec that runs block n+1 (so an ordinary upgrade changes it).
  const codeLabelAt = (n) => { const ks = Object.keys(spec.code ?? {}).map(Number).filter((k) => k <= n).sort((a, b) => a - b); return ks.length ? spec.code[ks[ks.length - 1]] : `code-spec-${latest(spec.spec, n + 1, 1014042)}`; };
  // Each label is a real synthetic wasm runtime (synthetic-runtime.mjs): its Core_version is
  // the spec that first runs after it appears ("code-spec-<n>" runs n), its Metadata_metadata
  // is metaByCode[label] ?? metaOpts[that spec].
  const firstState = new Map();
  for (let n = from - 1; n <= to; n++) { const l = codeLabelAt(n); if (!firstState.has(l)) firstState.set(l, n); }
  const runtimes = new Map();
  const runtimeOf = (label) => {
    if (!runtimes.has(label)) {
      const first = firstState.get(label) ?? from;
      const sv = specOfLabel(label, latest(spec.spec, first + 1, 1014042));
      runtimes.set(label, runtimeInfo(label, { spec_version: sv, spec_name: latest(spec.specName, first + 1, "flop-testnet"), metaOpts: spec.metaByCode?.[label] ?? spec.metaOpts?.[sv] ?? {}, ...(spec.codeOpts?.[label] ?? {}) }));
    }
    return runtimes.get(label);
  };
  const codeBytes = (label) => runtimeOf(label).blob;
  let parent = h("parent-of-window");
  for (let n = from; n <= to; n++) {
    const entries = [[keys.instrumentCount(), encode.u32(spec.instrumentCount ?? 3)]];
    for (const l of LEGS) {
      entries.push([keys.instrument(INSTR[l]), encode.descriptor({ genesis: SYN_GENESIS, leg: l })]);
      entries.push([keys.asset(INSTR[l]), encode.assetDetails({ owner: PALLET, supply: 1000n * E, accounts: 2 })]);
    }
    entries.push([keys.account(INSTR.agent, ALICE_ID), encode.assetAccount({ balance: latest(spec.balance, n, 10n * E) })]);
    entries.push([keys.account(INSTR.agent, BOB_ID), encode.assetAccount({ balance: 5n * E })]);
    if (spec.wideAccount?.[n]) {
      const i = entries.findIndex(([k]) => k === keys.account(INSTR.agent, ALICE_ID));
      if (i >= 0) entries[i][1] = Buffer.concat([entries[i][1], Buffer.from([0xff])]);
    }
    const hold = latest(spec.hold, n, 0n);
    if (hold) entries.push([keys.onHold(INSTR.agent, ALICE_ID), encode.u128(hold)]);
    if (!spec.aliceMissing?.[n]) entries.push([systemAccountKey(ALICE_ID), accountInfo({ nonce: latest(spec.nonce, n, 3) })]);
    entries.push([systemAccountKey(BOB_ID), accountInfo({ nonce: 9 })]);
    if (!spec.lruMissing?.[n]) entries.push([SYSTEM_LAST_RUNTIME_UPGRADE_KEY, encodeLastRuntimeUpgrade({ spec_version: latest(spec.spec, n, 1014042), spec_name: latest(spec.specName, n, "flop-testnet") }, encodeCompact)]);
    const sv = latest(spec.spec, n, 1014042);
    const evList = spec.events?.[n] ?? [{ pallet: "System", event: "ExtrinsicSuccess", phase: 0 }];
    if (!spec.noCode?.[n]) entries.push([CODE_KEY, codeBytes(codeLabelAt(n))]);
    // Events of block n are encoded by the code in the PARENT's state (the code that executes n).
    const evBytes = spec.rawEvents?.[n] ?? encodeEvents(evList, spec.metaByCode?.[codeLabelAt(n - 1)] ?? spec.metaOpts?.[sv] ?? {});
    if (evBytes.length) entries.push([SYSTEM_EVENTS_KEY, evBytes]);
    const ec = spec.eventCount?.[n] ?? evList.length;
    if (ec) entries.push([SYSTEM_EVENT_COUNT_KEY, Buffer.from([ec & 255, (ec >> 8) & 255, 0, 0])]);
    const cs = spec.credits?.[n] ?? [];
    entries.push([keys.creditCount(), encode.u32(spec.creditCount?.[n] ?? cs.length)]);
    for (const c of cs) entries.push([keys.credit(c.id), encode.credit(c.v)]);
    const st = buildTrie(entries);
    const body = spec.body?.[n] ?? [inherent(1_764_600_000_000 + n * 1000)];
    const t = orderedTrie(body, spec.layout ?? 0);
    const block = { number: n, parent_hash: parent, state_root: st.root, extrinsics_root: t.root, digest_logs: [...(spec.envUpdated?.[n] ? ["0x08"] : [])] };
    const hash = headerHash(block);
    blocks.set(n, { block, hash, nodes: st.nodes, entries, body });
    parent = hash;
  }
  const byHash = new Map([...blocks.values()].map((b) => [b.hash, b]));
  const specAt = (n) => latest(spec.spec, n, 1014042);
  const mdCache = new Map();
  const metadataAt = (n) => { const v = specAt(n); if (!mdCache.has(v)) mdCache.set(v, toHex(syntheticMetadata(spec.metaOpts?.[v] ?? {}))); return mdCache.get(v); };
  // What Metadata_metadata returns when called at block n's hash: the runtime in n's state (it executes n+1).
  const metadataAtState = (n) => toHex(runtimeOf(codeLabelAt(n)).metadata);
  return { from, to, blocks, byHash, head: blocks.get(to), specAt, metadataAt, metadataAtState, codeLabelAt, codeBytes, runtimeOf };
}

const rpcHeader = (b) => ({ parentHash: b.parent_hash, number: "0x" + b.number.toString(16), stateRoot: b.state_root, extrinsicsRoot: b.extrinsics_root, digest: { logs: b.digest_logs } });

/**
 * Fake node. ctl: url, finalizedHeight, canonical {n: hash}, genesis, keysPaged(prefix, n) override, fullProofs, dropFromProof {n: count},
 * metadata (hex or n => hex: what state_getMetadata answers instead of the state's runtime), runtimeVersion (spec number or n => number),
 * codeBlob (hex served for :code), noCodeBlob, prunedCodeBlob {n: true} (state_getStorage(:code) fails there), syncSpec (sync_state_genSyncSpec answer).
 */
export function windowRpc(chain, ctl = {}) {
  const url = ctl.url ?? "https://rpc-w.synthetic.example";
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
        if (params?.[0] === 0) return ok(ctl.genesis ?? SYN_GENESIS);
        const n = params?.[0];
        return ok(ctl.canonical?.[n] ?? chain.blocks.get(n)?.hash ?? null);
      }
      case "chain_getBlock": { const b = chain.byHash.get(params?.[0]); return ok(b ? { block: { header: rpcHeader(b.block), extrinsics: b.body.map((x) => toHex(x)) } } : null); }
      case "state_getReadProof": {
        const b = chain.byHash.get(params?.[1]);
        if (!b) return fail("Unknown block");
        if (ctl.failEvents?.[b.block.number] && params[0].includes(SYSTEM_EVENTS_KEY)) return fail("Request timeout");
        if (params[0].includes(CODE_KEY)) {
          ctl.codeReads = (ctl.codeReads ?? 0) + 1;
          if (ctl.pruned?.[b.block.number]) return fail("State already discarded for block");
          // A real node sends the hashed :code value too; the fake does the same (the citer drops it).
        }
        if (ctl.dropEventNodes?.[b.block.number] && params[0].includes(SYSTEM_EVENTS_KEY)) return ok({ at: params[1], proof: minimalProof(b.block.state_root, params[0], b.nodes).slice(ctl.dropEventNodes[b.block.number]) });
        let proof = ctl.fullProofs ? b.nodes : minimalProof(b.block.state_root, params[0], b.nodes);
        if (ctl.dropFromProof?.[b.block.number]) proof = proof.slice(ctl.dropFromProof[b.block.number]);
        return ok({ at: params[1], proof });
      }
      case "state_getKeysPaged": {
        const [prefix, count, startKey, at] = params;
        const b = chain.byHash.get(at);
        if (ctl.keysPaged) { const o = ctl.keysPaged(prefix, b?.block.number); if (o) return ok(o); }
        const ks = (b?.entries ?? []).map(([k]) => k).filter((k) => k.startsWith(prefix) && (!startKey || k > startKey)).sort();
        return ok(ks.slice(0, count));
      }
      case "state_getRuntimeVersion": {
        const b = params?.[0] ? chain.byHash.get(params[0]) : chain.head;
        // The runtime that runs block N+1 is the one in N's state: the synthetic upgrade lands at the block where spec changes.
        const n = b ? b.block.number : chain.to;
        const v = chain.runtimeOf(chain.codeLabelAt(n)).version;
        const sv = typeof ctl.runtimeVersion === "function" ? ctl.runtimeVersion(n) : ctl.runtimeVersion;
        return ok({ ...v, specVersion: sv ?? v.specVersion });
      }
      case "state_getStorage": {
        const b = params?.[1] ? chain.byHash.get(params[1]) : chain.head;
        if (!b) return fail("Unknown block");
        if (params?.[0] === CODE_KEY) {
          ctl.codeBlobReads = (ctl.codeBlobReads ?? 0) + 1;
          if (ctl.pruned?.[b.block.number] || ctl.prunedCodeBlob?.[b.block.number] || ctl.noCodeBlob) return fail("State already discarded for block");
          if (ctl.codeBlob !== undefined) return ok(ctl.codeBlob);
        }
        const e = b.entries.find(([k]) => k === params?.[0]);
        return ok(e ? toHex(e[1]) : null);
      }
      case "sync_state_genSyncSpec": return ctl.syncSpec ? ok(ctl.syncSpec) : fail();
      case "state_getMetadata": {
        ctl.metadataCalls = (ctl.metadataCalls ?? 0) + 1;
        if (ctl.noMetadata) return fail("metadata unavailable");
        const b = params?.[0] ? chain.byHash.get(params[0]) : chain.head;
        if (!b) return fail("Unknown block");
        if (ctl.metadata) return ok(typeof ctl.metadata === "function" ? ctl.metadata(b.block.number) : ctl.metadata);
        const n = b.block.number;
        if (ctl.prunedMetadata?.[n]) return fail("State already discarded");
        return ok(chain.metadataAtState(n));
      }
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
export { PREFIXES };
