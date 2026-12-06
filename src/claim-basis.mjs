// Claim basis (0.9.0): a read-only, keyless verifier that answers "how much can
// this FLOP account safely stand behind, and which EVM address speaks for it?"
// for anything that wants to size a claim on the account's future voucher
// proceeds (a claim market, a lender, an agent). It does NOT create, lock or
// move anything: FLOP has no contracts, so nothing on FLOP can lock a voucher.
//
// A claim-basis citation holds, for one account:
//   samples   K voucher citations (0.8.0 `prove_vouchers`) at K distinct
//             FINALIZED blocks, newest = the finalized head, spaced `spacing`
//             blocks apart. Each is checked on its own (header hash, trie proof).
//   basis     recomputed from the samples only: per leg the latest, minimum and
//             maximum balance, and a sizing figure = the MINIMUM agent balance
//             over the window (vouchers on hold are never added). A balance seen
//             in one block alone can be borrowed for one block if vouchers ever
//             become transferable; the window minimum is not that easy to fake.
//   remarks   optional finalized `system.remark` extrinsics from the account that
//             carry a FLOPCLAIM payload (see claim-remark.mjs): a bind (an EVM
//             address speaks for this account) or a pledge (note id). Each is
//             proven by an extrinsics_root inclusion proof, a signed extrinsic
//             from the account itself.
//   binding   the bind history and the binding in force at the newest sample.
//   liens     pledges in block-dated order: (block number, extrinsic index).
//
// Rules this module follows (standing on-chain rules):
//   * Finalized only (AlephBFT, reorg depth assumed 0); never the best head.
//   * Every read pinned to a block hash and its state/extrinsics root.
//   * Block-dated: every fact carries its height; evidence is ordered by
//     (height, index), never by arrival.
//   * Order independent: samples and remarks are folded as SETS. Shuffling the
//     arrays gives the same basis, bindings and liens.
//   * Terminal verdicts never downgrade: `valid` and `invalid` are final;
//     only the retry verdicts can change, and only towards a terminal one.
//   * Two independent RPCs when you give them (distinct hosts): a block counts as
//     confirmed only if every source that answers agrees; `required_sources`
//     says how many must answer. Finality is taken from the node, not checked
//     as an AlephBFT justification.
//   * Fail closed: a runtime upgrade inside the window, a different instrument
//     set between samples, two blocks at one height, or anything that does not
//     recompute exactly is `invalid` or a refusal, never a best guess.
//
// Read-only and keyless: public JSON-RPC reads only.
import { Buffer } from "node:buffer";
import { toHex } from "./hashing.mjs";
import { decodeSs58 } from "./ss58.mjs";
import {
  createRpc, citeVouchers, verifyCitation, checkBlockOnNode, finalizedBlock, blockFromRpcHeader, headerHash,
  FINALITY, VOUCHER_CITATION_SCHEMA, DEFAULT_RPC_URL, pinCodeAt, codeStateOf, verifyCodeObject,
} from "./chain-proof.mjs";
import { pinRuntime, checkRuntimeRecord } from "./executed-runtime.mjs";
import { chainSpecFor } from "./chain-spec.mjs";
import { formatVouchers, LEGS } from "./voucher-proof.mjs";
import { bodyBuffers, findExtrinsicsLayout, verifyExtrinsicInclusion } from "./ordered-trie.mjs";
import { readClaimExtrinsic, orderRemarks, lienOrder, bindingAt, MAX_REMARKS } from "./claim-remark.mjs";

export const CLAIM_BASIS_SCHEMA = "flop-voucher-tracker/claim-basis@1";
export const MAX_SAMPLES = 8;
export const DEFAULT_SAMPLES = 5;
export const DEFAULT_SPACING = 600; // blocks; about 10 minutes at the observed ~1 s block time
export const MAX_SPACING = 1_000_000;
export const MAX_CROSS_RPCS = 3;

const HASH_RE = /^0x[0-9a-f]{64}$/;
const sameJson = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/* ------------------------------ URL guard -------------------------------- */
/**
 * Accepts only a public https URL for a user-supplied RPC: no http, no
 * credentials, no localhost or private/link-local/loopback IP literals. This
 * cannot stop DNS that resolves to a private address; a hosted server should
 * also firewall egress. Returns { ok: true, url } or { ok: false, error }.
 */
export function publicHttpsUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return { ok: false, error: "not a valid URL" }; }
  if (u.protocol !== "https:") return { ok: false, error: "must be an https URL" };
  if (u.username || u.password) return { ok: false, error: "must not contain credentials" };
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return { ok: false, error: "host must be a public name" };
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    if (a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224) return { ok: false, error: "host must not be a private, loopback or reserved address" };
  }
  if (host.includes(":")) return { ok: false, error: "IP literal hosts are not accepted" };
  if (u.port && u.port !== "443") return { ok: false, error: "only port 443 is accepted" };
  u.hash = "";
  return { ok: true, url: u.toString().replace(/\/$/, "") };
}
const hostOf = (url) => { try { return new URL(url).host.toLowerCase(); } catch { return String(url); } };

/* -------------------------------- folding -------------------------------- */
export class BasisError extends Error {
  constructor(message, check) { super(message); this.name = "BasisError"; this.check = check; }
}

/**
 * Folds verified samples into the basis. `samples`: [{ number, hash, time,
 * spec_version, legs: { leg: { instrument, balance (BigInt), on_hold (BigInt) } } }].
 * Pure and order independent: the samples are a set (sorted by (number, hash),
 * the same block listed twice counts once). Throws BasisError when the set
 * cannot be folded (two hashes at one height; instrument set or runtime
 * version changing across the window).
 */
export function foldBasis(samples) {
  const byBlock = new Map();
  const byHeight = new Map();
  for (const s of samples) {
    const known = byHeight.get(s.number);
    if (known !== undefined && known !== s.hash) throw new BasisError(`two different blocks at height ${s.number}; at most one can be finalized`, "conflicting_blocks");
    byHeight.set(s.number, s.hash);
    byBlock.set(`${s.number}/${s.hash}`, s);
  }
  const list = [...byBlock.values()].sort((a, b) => a.number - b.number || (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0));
  if (list.length === 0) throw new BasisError("no samples", "samples");
  const first = list[0], last = list[list.length - 1];
  for (const s of list) {
    if (s.spec_version !== first.spec_version) throw new BasisError(`runtime version changed inside the window (${first.spec_version} at #${first.number}, ${s.spec_version} at #${s.number}); storage layout may differ, so no basis is given`, "spec_version_uniform");
    const a = Object.keys(s.legs).sort(), b = Object.keys(first.legs).sort();
    if (!sameJson(a, b) || a.some((l) => s.legs[l].instrument !== first.legs[l].instrument)) throw new BasisError("the voucher instrument set differs between samples", "instruments_uniform");
  }
  const withCode = list.filter((s) => s.executing_hash);
  if (withCode.length && withCode.length !== list.length) throw new BasisError("some samples have a proven :code hash and others do not; cannot fold a mixed set", "code");
  const codeSwaps = [];
  if (withCode.length) {
    for (let i = 1; i < list.length; i++) {
      const p = list[i - 1], q = list[i];
      if (p.executing_hash !== q.executing_hash) {
        codeSwaps.push({
          between: [p.number, q.number],
          kind: "silent_code_swap",
          old_code_hash: p.executing_hash,
          new_code_hash: q.executing_hash,
          spec_version: p.spec_version,
        });
      }
    }
  }
  const code = withCode.length ? {
    proven: true,
    executing_hashes: [...new Set(list.map((s) => s.executing_hash))].sort(),
    storage_layout: list.every((s) => s.storage_layout === "verified_by_execution") ? "verified_by_execution"
      : list.every((s) => s.storage_layout === "known_release") ? "known_release" : "unverified",
    swaps: codeSwaps,
  } : null;

  for (let i = 1; i < list.length; i++) {
    const [p, q] = [list[i - 1].time, list[i].time];
    if (p != null && q != null && !(Date.parse(q) > Date.parse(p))) throw new BasisError(`block time does not increase from #${list[i - 1].number} to #${list[i].number}`, "time_increases");
  }

  const legs = {};
  for (const leg of Object.keys(first.legs).sort()) {
    const bal = list.map((s) => s.legs[leg].balance), hold = list.map((s) => s.legs[leg].on_hold);
    const min = bal.reduce((x, y) => (y < x ? y : x)), max = bal.reduce((x, y) => (y > x ? y : x));
    const holdMax = hold.reduce((x, y) => (y > x ? y : x));
    legs[leg] = {
      instrument: first.legs[leg].instrument,
      latest_units: bal[bal.length - 1].toString(), latest_vouchers: formatVouchers(bal[bal.length - 1]),
      min_units: min.toString(), min_vouchers: formatVouchers(min),
      max_units: max.toString(), max_vouchers: formatVouchers(max),
      non_decreasing: bal.every((v, i) => i === 0 || v >= bal[i - 1]),
      on_hold_latest_units: hold[hold.length - 1].toString(), on_hold_max_units: holdMax.toString(),
    };
  }
  const gaps = list.slice(1).map((s, i) => s.number - list[i].number);
  const agent = legs.agent ?? null;
  return {
    window: {
      samples: list.length,
      first_block: { number: first.number, hash: first.hash, time: first.time ?? null },
      last_block: { number: last.number, hash: last.hash, time: last.time ?? null },
      span_blocks: last.number - first.number,
      min_spacing_blocks: gaps.length ? Math.min(...gaps) : null,
      max_spacing_blocks: gaps.length ? Math.max(...gaps) : null,
      spec_version: first.spec_version,
    },
    legs,
    ...(code ? { code } : {}),
    sizing: {
      leg: "agent",
      basis_units: agent ? agent.min_units : null,
      basis_vouchers: agent ? agent.min_vouchers : null,
      rule: "minimum Agent voucher balance over the sampled finalized blocks; vouchers on hold are not added",
      confidence: list.length >= 2 ? "windowed" : "single_block",
      note: list.length >= 2
        ? "A proxy for what the account can stand behind, not a promise: the airdrop may be scored on something other than vouchers, and nothing on FLOP locks a voucher."
        : "One block only: a balance seen in a single block says little about what the account holds over time. Use at least 2 samples.",
    },
  };
}

/** Pulls the fold input out of a voucher citation's (already verified) summary. */
function sampleFrom(c) {
  const legs = {};
  for (const [leg, v] of Object.entries(c.vouchers.legs)) legs[leg] = { instrument: v.instrument, balance: BigInt(v.balance), on_hold: BigInt(v.on_hold) };
  const code = c.code ?? null;
  return {
    number: c.block.number, hash: c.block.hash, time: c.block.time ?? null, spec_version: c.chain.spec_version ?? null, legs,
    ...(code ? { executing_hash: code.executing_hash, storage_layout: code.storage_layout, set_code_block: !!code.set_code_block } : {}),
  };
}

/** Binding and lien view of a set of verified remarks (order independent). */
export function remarkView(remarks, anchorNumber) {
  const ord = orderRemarks(remarks);
  if (!ord.ok) throw new BasisError(ord.error, "conflicting_blocks");
  const binds = ord.ordered.filter((r) => r.remark.action === "bind");
  const { liens, duplicates } = lienOrder(ord.ordered);
  const cur = bindingAt(ord.ordered, anchorNumber);
  return {
    binding: {
      current: cur,
      history: binds.map((r) => ({ evm_address: r.remark.evm_address, contract: r.remark.contract, evm_chain_id: r.remark.evm_chain_id, nonce: r.remark.nonce, block_number: r.block_number, block_hash: r.block_hash, index: r.index })),
      rule: "the latest bind at or before the block being asked about; a later bind never rewrites a pledge made under an earlier one",
    },
    liens: { ordered: liens, duplicate_note_ids: duplicates, rule: "priority by (finalized block number, extrinsic index); a note id pledged twice keeps its earliest pledge" },
  };
}

/* -------------------------------- proving -------------------------------- */
function parseHint(h) {
  const m = /^(0x[0-9a-fA-F]{64}|\d+):(\d+)$/.exec(String(h?.block !== undefined ? `${h.block}:${h.index}` : h).trim());
  if (!m) throw new Error(`remark hint must be <block number or hash>:<extrinsic index>, got ${String(h).slice(0, 80)}`);
  return { block: m[1].startsWith("0x") ? m[1].toLowerCase() : Number(m[1]), index: Number(m[2]) };
}

/**
 * Builds a claim-basis citation. `rpc` is the primary node; `crossRpcs` are
 * extra nodes asked to confirm every cited block (a node that is behind or
 * cannot answer is recorded, a node that contradicts is a refusal).
 * `remarks` are "<block>:<index>" hints; they are never trusted, each is proven
 * or listed in remark_hints_rejected.
 */
export async function citeClaimBasis(address, {
  rpc = createRpc(), crossRpcs = [], now = () => Date.now(), samples = DEFAULT_SAMPLES, spacing = DEFAULT_SPACING, remarks = [],
} = {}) {
  const addr = String(address ?? "").trim();
  const d = decodeSs58(addr);
  if (!d.ok) throw new Error(`not a valid SS58 address (${d.reason})`);
  const accountId = "0x" + d.publicKey;
  const K = Number(samples), M = Number(spacing);
  if (!Number.isInteger(K) || K < 1 || K > MAX_SAMPLES) throw new Error(`samples must be an integer from 1 to ${MAX_SAMPLES}`);
  if (!Number.isInteger(M) || M < 1 || M > MAX_SPACING) throw new Error(`spacing must be an integer from 1 to ${MAX_SPACING} blocks`);
  const hints = [...new Map((remarks ?? []).map(parseHint).map((h) => [`${h.block}:${h.index}`, h])).values()];
  if (hints.length > MAX_REMARKS) throw new Error(`at most ${MAX_REMARKS} remark hints`);
  const others = [...new Map(crossRpcs.filter((r) => r && hostOf(r.rpcUrl) !== hostOf(rpc.rpcUrl)).map((r) => [hostOf(r.rpcUrl), r])).values()].slice(0, MAX_CROSS_RPCS);

  // The anchor is the finalized head; every other block is an ancestor of it.
  const finHash = String(await rpc.call("chain_getFinalizedHead")).toLowerCase();
  if (!HASH_RE.test(finHash)) throw new Error("chain_getFinalizedHead: not a block hash (no finalized head, refusing to cite the best head)");
  const anchor = blockFromRpcHeader(await rpc.call("chain_getHeader", [finHash]));
  if (headerHash(anchor) !== finHash) throw new Error("the finalized header does not hash to the finalized head; refusing");
  const numbers = Array.from({ length: K }, (_, i) => anchor.number - i * M);
  if (numbers[numbers.length - 1] < 1) throw new Error(`the finalized head is #${anchor.number}; ${K} samples ${M} blocks apart would go below block 1`);
  const hashes = (await rpc.batch(numbers.map((n) => ["chain_getBlockHash", [n]]))).map((h) => String(h ?? "").toLowerCase());
  if (hashes.some((h) => !HASH_RE.test(h))) throw new Error("the node has no block hash for one of the sample heights (pruned?); try a smaller window");
  if (hashes[0] !== finHash) throw new Error("the canonical block at the finalized height is not the finalized head; refusing");

  const cites = [];
  for (const hash of hashes) cites.push(await citeVouchers(addr, { rpc, now, at: hash }));
  cites.sort((a, b) => a.block.number - b.block.number);
  const genesis = cites[0].chain.genesis_hash;
  if (cites.some((c) => c.chain.genesis_hash !== genesis)) throw new Error("samples disagree on the genesis hash; refusing");
  const basis = foldBasis(cites.map(sampleFrom)); // throws on a runtime upgrade / instrument change / conflicting blocks

  // Remarks.
  const proven = [], rejected = [];
  for (const h of hints) {
    try {
      let hash = h.block;
      if (typeof hash === "number") {
        if (hash > anchor.number) throw new Error(`block #${hash} is above the finalized head #${anchor.number}`);
        hash = String(await rpc.call("chain_getBlockHash", [hash])).toLowerCase();
      }
      await finalizedBlock(rpc, hash);
      const blk = await rpc.call("chain_getBlock", [hash]);
      const block = blockFromRpcHeader(blk?.block?.header);
      if (headerHash(block) !== hash) throw new Error("the block header does not hash to the cited hash");
      const exHex = (blk.block.extrinsics ?? []).map((x) => String(x).toLowerCase());
      if (h.index >= exHex.length) throw new Error(`block #${block.number} has ${exHex.length} extrinsics; no index ${h.index}`);
      const layout = findExtrinsicsLayout(bodyBuffers(exHex), block.extrinsics_root);
      if (!layout) throw new Error("the block body does not reproduce the header's extrinsics_root");
      const read = readClaimExtrinsic(Buffer.from(exHex[h.index].slice(2), "hex"));
      if (!read.ok) throw new Error(read.error);
      if (read.signer !== accountId) throw new Error("the extrinsic was signed by a different account");
      if (read.remark.genesis !== genesis) throw new Error("the remark names a different chain");
      // 0.13.0: the extrinsic format readClaimExtrinsic assumes (v4, MultiAddress::Id,
      // MultiSignature, System::remark = 0 / remark_with_event = 7) is checked against
      // the metadata of the runtime that executed this block, run from its proven :code.
      const code = await pinCodeAt(rpc, { hash, ...block });
      const { record } = await pinRuntime({ rpc, at: codeStateOf(code, hash), codeHash: code.executing_hash, uses: "remark" });
      code.runtime = record;
      code.storage_layout = "verified_by_execution";
      proven.push({
        block: { hash, ...block }, index: h.index, extrinsic: exHex[h.index], proof: layout.trie.path(h.index),
        call: read.call, payload: read.payload, remark: read.remark, code,
      });
    } catch (e) { rejected.push({ hint: `${h.block}:${h.index}`, reason: String(e.message ?? e).slice(0, 240) }); }
  }
  const verified = proven.map((p) => ({ remark: p.remark, block_number: p.block.number, block_hash: p.block.hash, index: p.index }));
  const view = remarkView(verified, anchor.number);

  // Cross-check every cited block on the other nodes.
  const sources = [{ rpc: rpc.rpcUrl ?? null, role: "primary", verdict: "valid" }];
  const blocks = [...cites.map((c) => c.block), ...proven.map((p) => p.block)];
  for (const other of others) {
    let verdict = "valid", detail = null;
    for (const b of blocks) {
      const r = await checkBlockOnNode(other, b, genesis);
      if (r.verdict === "invalid") throw new Error(`${hostOf(other.rpcUrl)} disagrees about block #${b.number}: ${r.checks.find((c) => !c.ok)?.detail ?? "invalid"}; refusing to cite it`);
      if (r.verdict !== "valid") { verdict = r.verdict; detail = r.checks.find((c) => !c.ok)?.detail ?? r.error ?? null; break; }
    }
    sources.push({ rpc: other.rpcUrl ?? null, role: "cross-check", verdict, ...(detail ? { detail } : {}) });
  }

  return {
    schema: CLAIM_BASIS_SCHEMA,
    claim: `Claim basis of ${addr}: ${cites.length} finalized voucher samples from #${cites[0].block.number} to #${cites[cites.length - 1].block.number} (anchor ${finHash}).`,
    chain: { genesis_hash: genesis, spec_name: cites[0].chain.spec_name, spec_version: cites[0].chain.spec_version, state_version: cites[0].chain.state_version },
    finality: { ...FINALITY },
    account: { address: addr, account_id: accountId },
    window: { requested: { samples: K, spacing_blocks: M } },
    samples: cites,
    basis,
    remarks: proven.map(({ remark, ...p }) => p),
    remark_hints_rejected: rejected,
    ...view,
    sources,
    read_at: new Date(now()).toISOString(),
  };
}

/* -------------------------------- verifying ------------------------------ */
function shapeError(c) {
  if (!c || typeof c !== "object") return "citation is not an object";
  if (c.schema !== CLAIM_BASIS_SCHEMA) return `schema must be ${CLAIM_BASIS_SCHEMA}`;
  if (!c.chain || !HASH_RE.test(String(c.chain.genesis_hash))) return "chain.genesis_hash must be a lowercase 0x hash";
  if (c.finality?.head !== "finalized") return "only finalized-head citations are accepted";
  const d = decodeSs58(String(c.account?.address ?? ""));
  if (!d.ok || "0x" + d.publicKey !== String(c.account?.account_id ?? "").toLowerCase()) return "account.address must decode to account.account_id";
  if (!Array.isArray(c.samples) || c.samples.length < 1 || c.samples.length > MAX_SAMPLES) return `samples must hold 1 to ${MAX_SAMPLES} voucher citations`;
  if (c.remarks !== undefined && (!Array.isArray(c.remarks) || c.remarks.length > MAX_REMARKS)) return `remarks must be an array of at most ${MAX_REMARKS}`;
  if (!c.basis || typeof c.basis !== "object") return "missing basis";
  return null;
}

/**
 * Checks a claim-basis citation. Offline checks always run:
 *   shape · every sample verifies on its own · all samples are this account, this
 *   chain · no two blocks at one height · runtime version and instrument set
 *   uniform · basis recomputed from the samples matches exactly · every remark's
 *   header hashes to its block hash, its extrinsic is proven under extrinsics_root,
 *   is a signed extrinsic FROM this account ending in a remark call with a
 *   FLOPCLAIM payload for this chain · bindings and liens recomputed.
 * Online (unless offline): each node in `rpcs` is asked, for every cited block,
 * whether it is canonical and finalized (same check as verify_citation).
 *
 * verdict (same set as verifyCitation):
 *   "valid"                          offline checks pass and at least `requireSources` distinct hosts confirm every block (terminal)
 *   "invalid"                        any check failed, or a node contradicts a cited block (terminal; a later answer cannot flip it)
 *   "proof_valid_finality_unchecked" offline checks pass, not enough nodes answered: offline, RPC error, or fewer sources than required (retry)
 *   "not_finalized_on_node"          offline checks pass; no node has finalized every block yet (retry)
 *   "chain_spec_unavailable"         no checked chain spec for the genesis (retry with --chain-spec)
 *   "runtime_unavailable"            (0.13 citations) the node could not serve an executing :code to re-execute (retry, or --code)
 * About the cited blocks only; says nothing about the state now.
 */
export async function verifyClaimBasis(c, { rpcs = [], offline = false, requireSources = 1, code: codeBlobs = [] } = {}) {
  const checks = [];
  const extra = {};
  const check = (name, ok, detail = null) => { checks.push({ name, ok: !!ok, ...(detail ? { detail } : {}) }); return !!ok; };
  const done = (verdict, more = {}) => ({
    valid: verdict === "valid",
    verdict,
    terminal: verdict === "valid" || verdict === "invalid",
    as_of: c?.basis?.window ? { first_block: c.basis.window.first_block ?? null, last_block: c.basis.window.last_block ?? null } : null,
    checks,
    ...extra,
    note: "About the cited blocks only. It says nothing about the state now, and it is a sizing input: nothing on FLOP locks a voucher or stops the account pledging the same proceeds elsewhere.",
    ...more,
  });

  const shape = shapeError(c);
  if (!check("shape", !shape, shape)) return done("invalid");
  const genesis = c.chain.genesis_hash;
  const accountId = String(c.account.account_id).toLowerCase();
  const nodes = [...new Map(rpcs.filter(Boolean).map((r) => [hostOf(r.rpcUrl), r])).values()];
  const execNodes = offline ? [] : nodes.slice(0, 1);

  // 0. Chain spec (0.13.0): no codeSubstitutes for this genesis.
  const spec = chainSpecFor(genesis);
  // A missing spec is a retry, but only after every other check: an invalid citation stays invalid.
  const specMissing = !spec;
  if (!spec) check("chain_spec", false, `no checked chain spec for genesis ${genesis}; pass the raw chain spec (--chain-spec)`);
  else if (!check("chain_spec", !spec.code_substitutes?.length, spec.code_substitutes?.length ? `codeSubstitutes at block(s) ${spec.code_substitutes.join(", ")}` : `no codeSubstitutes (${spec.source})`)) return done("invalid");
  let runtimeUnavailable = null;

  // 1. Each sample is a valid, finalized-schema voucher citation for this account and chain.
  const sampleBlocks = [];
  const fold = [];
  for (const [i, s] of c.samples.entries()) {
    const label = `samples[${i}]`;
    if (!check(`${label}: schema`, s?.schema === VOUCHER_CITATION_SCHEMA, s?.schema === VOUCHER_CITATION_SCHEMA ? null : `must be ${VOUCHER_CITATION_SCHEMA}`)) return done("invalid");
    const r = await verifyCitation(s, { offline: true, code: codeBlobs });
    if (!check(`${label}: citation`, r.verdict !== "invalid", r.verdict === "invalid" ? `${r.checks.find((x) => !x.ok)?.name}: ${r.checks.find((x) => !x.ok)?.detail ?? "failed"}` : null)) return done("invalid");
    if (s.code?.runtime && execNodes.length) {
      // Online: re-execute the sample's executing :code on the verifying node.
      const pin = r.code;
      const rr = await checkRuntimeRecord(s.code.runtime, { rpcs: execNodes, at: pin.set_code_block ? s.code.parent?.block_hash : s.block.hash, blobs: codeBlobs, uses: "vouchers", expectCodeHash: pin.executing_hash });
      if (!check(`${label}: runtime`, rr.status !== "mismatch", rr.detail)) return done("invalid");
      if (rr.status === "unavailable") runtimeUnavailable = rr.detail;
    }
    if (!check(`${label}: chain`, s.chain.genesis_hash === genesis, s.chain.genesis_hash === genesis ? null : `sample is on genesis ${s.chain.genesis_hash}`)) return done("invalid");
    if (!check(`${label}: account`, String(s.vouchers?.account_id).toLowerCase() === accountId, "sample is for a different account")) return done("invalid");
    sampleBlocks.push(s.block);
    fold.push(sampleFrom(s));
  }

  // 2. Fold, and compare with what the citation says.
  let basis;
  try { basis = foldBasis(fold); } catch (e) {
    check(`basis: ${e.check ?? "fold"}`, false, e.message);
    return done("invalid");
  }
  const same = sameJson(basis, c.basis);
  if (!check("basis: recomputed", same, same ? `${basis.window.samples} sample(s); sizing ${basis.sizing.basis_vouchers ?? "n/a"} Agent vouchers (${basis.sizing.confidence})` : "the basis does not match what the proven samples add up to")) return done("invalid");
  extra.basis = basis;

  // 3. Remarks.
  const verified = [];
  const remarkBlocks = [];
  for (const [i, r] of (c.remarks ?? []).entries()) {
    const label = `remarks[${i}]`;
    const b = r?.block;
    if (!check(`${label}: block`, b && Number.isSafeInteger(b.number) && b.number >= 0 && [b.hash, b.parent_hash, b.state_root, b.extrinsics_root].every((x) => HASH_RE.test(String(x))) && Array.isArray(b.digest_logs), "malformed block header fields")) return done("invalid");
    let hh; try { hh = headerHash(b); } catch (e) { hh = `error: ${e.message}`; }
    if (!check(`${label}: header_hash`, hh === b.hash, hh === b.hash ? null : `header fields hash to ${hh}`)) return done("invalid");
    if (!check(`${label}: index`, Number.isInteger(r.index) && r.index >= 0, "bad extrinsic index")) return done("invalid");
    const inc = verifyExtrinsicInclusion({ extrinsicsRoot: b.extrinsics_root, index: r.index, extrinsicHex: String(r.extrinsic ?? "").toLowerCase(), proof: r.proof });
    if (!check(`${label}: inclusion`, inc.ok, inc.ok ? `extrinsic #${r.index} of block #${b.number}` : inc.error)) return done("invalid");
    const read = readClaimExtrinsic(Buffer.from(String(r.extrinsic).slice(2), "hex"));
    if (!check(`${label}: remark`, read.ok, read.ok ? `${read.remark.action} via ${read.call}` : read.error)) return done("invalid");
    if (r.code !== undefined) {
      // 0.13.0: the block's executing runtime, run from its proven :code, has the extrinsic format read above.
      const v = verifyCodeObject(b, r.code);
      if (!check(`${label}: ${v.ok ? "code" : v.check}`, v.ok, v.ok ? `executing :code ${v.pin.executing_hash}` : v.error)) return done("invalid");
      if (!check(`${label}: code storage_layout`, r.code.storage_layout === "verified_by_execution" && r.code.runtime !== undefined, "a remark's code must carry its executed runtime")) return done("invalid");
      const rr = await checkRuntimeRecord(r.code.runtime, { rpcs: execNodes, at: codeStateOf(v.pin, b.hash), blobs: codeBlobs, uses: "remark", offline: !execNodes.length, expectCodeHash: v.pin.executing_hash });
      if (!check(`${label}: runtime`, rr.status !== "mismatch", rr.detail)) return done("invalid");
      if (rr.status === "unavailable") runtimeUnavailable = rr.detail;
    }
    if (!check(`${label}: signer`, read.signer === accountId, "signed by a different account")) return done("invalid");
    if (!check(`${label}: chain`, read.remark.genesis === genesis, "the remark names a different chain")) return done("invalid");
    if (!check(`${label}: recorded`, r.payload === read.payload && r.call === read.call, "recorded call or payload differs from the proven extrinsic")) return done("invalid");
    verified.push({ remark: read.remark, block_number: b.number, block_hash: b.hash, index: r.index });
    remarkBlocks.push(b);
  }
  // One block per height across samples and remarks.
  const heights = new Map();
  for (const b of [...sampleBlocks, ...remarkBlocks]) {
    const k = heights.get(b.number);
    if (k !== undefined && k !== b.hash) { check("blocks: one per height", false, `two different blocks cited at height ${b.number}; at most one can be finalized`); return done("invalid"); }
    heights.set(b.number, b.hash);
  }
  check("blocks: one per height", true, `${heights.size} distinct block(s)`);
  let view;
  try { view = remarkView(verified, basis.window.last_block.number); } catch (e) { check("remarks: order", false, e.message); return done("invalid"); }
  if (!check("remarks: binding and liens", sameJson(view.binding, c.binding) && sameJson(view.liens, c.liens), "binding or liens do not match what the proven remarks give")) return done("invalid");
  extra.binding = view.binding;
  extra.liens = view.liens;

  // 4. Online.
  if (offline || nodes.length === 0) {
    if (specMissing) return done("chain_spec_unavailable");
    check("finality", false, offline ? "skipped (offline)" : "skipped (no RPC)");
    return done("proof_valid_finality_unchecked", { finality_sources: { required: requireSources, confirmed: 0, nodes: [] } });
  }
  const cited = [...new Map([...sampleBlocks, ...remarkBlocks].map((b) => [`${b.number}/${b.hash}`, b])).values()];
  const results = await Promise.all(nodes.map(async (node) => {
    let verdict = "valid", detail = null;
    for (const b of cited) {
      const r = await checkBlockOnNode(node, b, genesis);
      if (r.verdict !== "valid") { verdict = r.verdict; detail = `block #${b.number}: ${r.checks.find((x) => !x.ok)?.detail ?? r.error ?? r.verdict}`; if (r.verdict === "invalid") break; if (r.verdict === "not_finalized_on_node") continue; break; }
    }
    return { rpc: node.rpcUrl ?? null, host: hostOf(node.rpcUrl), verdict, ...(detail ? { detail } : {}) };
  }));
  const bad = results.find((r) => r.verdict === "invalid");
  const confirmed = results.filter((r) => r.verdict === "valid").length;
  const src = { required: requireSources, confirmed, nodes: results };
  if (bad) { check("finality", false, `${bad.host} contradicts a cited block: ${bad.detail}`); return done("invalid", { finality_sources: src }); }
  if (specMissing) return done("chain_spec_unavailable", { finality_sources: src });
  if (confirmed >= Math.max(1, requireSources) && runtimeUnavailable) { check("runtime", false, `the verifying node could not serve an executing :code to re-execute (${runtimeUnavailable}); retry, or pass --code`); return done("runtime_unavailable", { finality_sources: src }); }
  if (confirmed >= Math.max(1, requireSources)) { check("finality", true, `${confirmed} distinct node(s) confirm every cited block as canonical and finalized`); return done("valid", { finality_sources: src }); }
  check("finality", false, `${confirmed} of ${Math.max(1, requireSources)} required node(s) confirm every cited block`);
  return done(results.some((r) => r.verdict === "not_finalized_on_node") ? "not_finalized_on_node" : "proof_valid_finality_unchecked", { finality_sources: src });
}

export { DEFAULT_RPC_URL };
