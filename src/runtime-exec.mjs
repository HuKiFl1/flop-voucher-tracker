// Local runtime execution (0.13.0). The metadata used to decode events and to
// check storage keys and layouts is computed here, by running the runtime's own
// `Metadata_metadata` (and `Core_version`) on the :code blob whose blake2_256
// is already proven against a state root. The node's state_getMetadata and
// state_getRuntimeVersion are kept only as cross-checks: a disagreement is a
// failure, never a fallback.
//
//   decompressCode(blob)                  -> wasm bytes (zstd with the 8-byte Substrate prefix, bomb-limited)
//   runtimeFromBlob(blob, { codeHash })   -> { code_hash, wasm_hash, version, metadata, md }  (cached by code hash)
//   resolveRuntime({ rpcs, at, codeHash, blobs }) -> the same, fetching :code from the first source whose bytes hash to codeHash
//
// Every failure throws RuntimeError with a code:
//   code_hash_mismatch  the blob does not hash to the proven :code hash
//   bad_blob            not a wasm module and not a zstd-wrapped one, or the zstd frame is corrupt
//   code_bomb           decompressed size over CODE_BOMB_LIMIT
//   bad_runtime         does not compile, wrong imports or exports
//   missing_host_function  the runtime called a host function this executor does not provide
//   trap / allocator / timeout  the call itself failed
//   bad_output          the output does not decode (RuntimeVersion, OpaqueMetadata)
//   code_unavailable    no source served bytes for the hash (pruned state, offline without --code)
import { Buffer } from "node:buffer";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import { blake2_256, toHex } from "./hashing.mjs";
import { parseMetadata } from "./scale-metadata.mjs";

export class RuntimeError extends Error {
  constructor(message, code) { super(message); this.name = "RuntimeError"; this.code = code; }
}

/** sp-maybe-compressed-blob's prefix for a zstd-compressed wasm blob. */
export const ZSTD_PREFIX = Buffer.from([0x52, 0xbc, 0x53, 0x76, 0x46, 0xdb, 0x8e, 0x05]);
export const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
/** Same bound Substrate's executor puts on a decompressed :code (50 MiB). */
export const CODE_BOMB_LIMIT = 50 * 1024 * 1024;
/** Largest :code blob accepted before decompression. */
export const MAX_CODE_BLOB = 16 * 1024 * 1024;
/** Extra wasm pages on top of the module's declared minimum (Substrate's default static heap, 2048 pages). */
export const DEFAULT_HEAP_PAGES = 2048;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const CODE_KEY_HEX = "0x3a636f6465";

const HASH_RE = /^0x[0-9a-f]{64}$/;

export function decompressCode(blob, { limit = CODE_BOMB_LIMIT } = {}) {
  const b = Buffer.from(blob);
  if (b.length > MAX_CODE_BLOB) throw new RuntimeError(`:code is ${b.length} bytes, over the ${MAX_CODE_BLOB} byte limit`, "bad_blob");
  if (b.subarray(0, 8).equals(WASM_MAGIC)) return b;
  if (!b.subarray(0, 8).equals(ZSTD_PREFIX)) throw new RuntimeError("the :code blob is neither a wasm module nor a zstd-wrapped one (unknown 8-byte prefix)", "bad_blob");
  if (typeof zlib.zstdDecompressSync !== "function") throw new RuntimeError("this Node.js has no zstd (needs Node 22.15+ or 23.8+); cannot decompress :code, failing closed", "bad_runtime");
  let w;
  try { w = zlib.zstdDecompressSync(b.subarray(8), { maxOutputLength: limit + 1 }); }
  catch (e) {
    if (e?.code === "ERR_BUFFER_TOO_LARGE" || /too large|maxOutputLength|buffer/i.test(String(e?.message))) throw new RuntimeError(`the :code decompresses past ${limit} bytes; refusing (decompression bomb)`, "code_bomb");
    throw new RuntimeError(`the :code zstd frame is corrupt (${e.message})`, "bad_blob");
  }
  if (w.length > limit) throw new RuntimeError(`the :code decompresses past ${limit} bytes; refusing (decompression bomb)`, "code_bomb");
  if (!w.subarray(0, 8).equals(WASM_MAGIC)) throw new RuntimeError("the decompressed :code is not a wasm v1 module", "bad_blob");
  return w;
}

/** Runs runtime API exports in a fresh worker. calls: [{ fn, input }] -> { [fn]: Buffer }. */
export function executeRuntimeCalls(wasm, calls, { timeoutMs = DEFAULT_TIMEOUT_MS, extraPages = DEFAULT_HEAP_PAGES } = {}) {
  return new Promise((resolve, reject) => {
    const w = new Worker(new URL("./runtime-worker.mjs", import.meta.url), {
      workerData: { wasm: Buffer.from(wasm), calls: calls.map((c) => ({ fn: c.fn, input: Buffer.from(c.input ?? []) })), extraPages },
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    let settled = false;
    const done = (fn, v) => { if (settled) return; settled = true; clearTimeout(t); w.terminate().catch(() => {}); fn(v); };
    const t = setTimeout(() => done(reject, new RuntimeError(`runtime call did not finish in ${timeoutMs} ms; refusing`, "timeout")), timeoutMs);
    w.once("message", (m) => {
      if (m?.ok) done(resolve, Object.fromEntries(Object.entries(m.out).map(([k, v]) => [k, Buffer.from(v)])));
      else done(reject, new RuntimeError(m?.message ?? "runtime call failed", m?.code ?? "trap"));
    });
    w.once("error", (e) => done(reject, new RuntimeError(`runtime worker failed (${e.message})`, /memory|heap/i.test(String(e.message)) ? "allocator" : "trap")));
    w.once("exit", (c) => done(reject, new RuntimeError(`runtime worker exited (${c})`, "trap")));
  });
}

/* ------------------------------ SCALE reads ------------------------------ */
function reader(buf) {
  let o = 0;
  const need = (n) => { if (o + n > buf.length) throw new RuntimeError("runtime output ran past its end", "bad_output"); };
  const r = {
    u8: () => { need(1); return buf[o++]; },
    u32: () => { need(4); const v = buf.readUInt32LE(o); o += 4; return v; },
    bytes: (n) => { need(n); const s = buf.subarray(o, o + n); o += n; return s; },
    compact: () => {
      need(1); const m = buf[o] & 3;
      if (m === 0) return buf[o++] >> 2;
      if (m === 1) { need(2); const v = buf.readUInt16LE(o) >> 2; o += 2; return v; }
      if (m === 2) { need(4); const v = buf.readUInt32LE(o) >>> 2; o += 4; return v; }
      throw new RuntimeError("compact length over 2^30 in runtime output", "bad_output");
    },
    str: () => r.bytes(r.compact()).toString("utf8"),
    get rest() { return buf.length - o; },
    get off() { return o; },
  };
  return r;
}

/** sp_version::RuntimeVersion as returned by Core_version. */
export function decodeRuntimeVersion(buf) {
  const r = reader(Buffer.from(buf));
  const v = { spec_name: r.str(), impl_name: r.str(), authoring_version: r.u32(), spec_version: r.u32(), impl_version: r.u32() };
  const n = r.compact();
  if (n > 256) throw new RuntimeError("RuntimeVersion lists too many APIs", "bad_output");
  v.apis = [];
  for (let i = 0; i < n; i++) v.apis.push([toHex(r.bytes(8)), r.u32()]);
  v.transaction_version = r.rest >= 4 ? r.u32() : null;
  v.system_version = r.rest >= 1 ? r.u8() : null;
  if (r.rest !== 0) throw new RuntimeError(`${r.rest} trailing bytes after RuntimeVersion`, "bad_output");
  return v;
}

/** OpaqueMetadata (a SCALE Vec<u8>) -> the metadata bytes. Exact length. */
export function decodeOpaqueMetadata(buf) {
  const b = Buffer.from(buf);
  const r = reader(b);
  const n = r.compact();
  if (r.off + n !== b.length) throw new RuntimeError("Metadata_metadata output length prefix does not match its size", "bad_output");
  return b.subarray(r.off);
}

/* -------------------------------- runtimes -------------------------------- */
const RT_CACHE = new Map(); // code hash -> runtime (content-addressed: a code hash names one wasm, one metadata)
export function clearRuntimeCache() { RT_CACHE.clear(); NODE_CHECK = new WeakMap(); }
export const cachedRuntime = (codeHash) => RT_CACHE.get(codeHash) ?? null;
/** An executed runtime whose metadata hashes to `metadataHash` (several codes may share one). */
export const cachedRuntimeByMetadata = (metadataHash) => [...RT_CACHE.values()].find((r) => r.metadata_hash === metadataHash) ?? null;

/**
 * Checks blake2_256(blob) against the proven :code hash, decompresses, runs
 * Core_version and Metadata_metadata, and parses the metadata. Cached by code hash.
 */
export async function runtimeFromBlob(blob, { codeHash, timeoutMs, extraPages } = {}) {
  const b = Buffer.from(blob);
  const h = toHex(blake2_256(b));
  if (!HASH_RE.test(String(codeHash))) throw new RuntimeError("a proven :code hash is required to execute a runtime", "code_hash_mismatch");
  if (h !== codeHash) throw new RuntimeError(`the :code blob hashes to ${h}, not the proven ${codeHash}`, "code_hash_mismatch");
  const hit = RT_CACHE.get(h);
  if (hit) return hit;
  const wasm = decompressCode(b);
  const out = await executeRuntimeCalls(wasm, [{ fn: "Core_version" }, { fn: "Metadata_metadata" }], { timeoutMs, extraPages });
  const version = decodeRuntimeVersion(out.Core_version);
  const metadata = decodeOpaqueMetadata(out.Metadata_metadata);
  let md;
  try { md = parseMetadata(metadata); }
  catch (e) { throw new RuntimeError(`the runtime's own metadata does not parse (${e.message})`, "bad_output"); }
  const rt = Object.freeze({ code_hash: h, wasm_hash: toHex(blake2_256(wasm)), version, metadata, metadata_hash: md.hash, md });
  RT_CACHE.set(h, rt);
  while (RT_CACHE.size > 32) RT_CACHE.delete(RT_CACHE.keys().next().value);
  return rt;
}

/**
 * Executes the runtime whose :code hash is `codeHash`, proven at block `at`.
 * Sources, in order: `blobs` (Buffers supplied by the caller, e.g. --code files),
 * then state_getStorage(:code, at) on each rpc. A source whose bytes do not hash
 * to codeHash is skipped and named; none matching is code_unavailable (or
 * code_hash_mismatch when every source served the wrong bytes).
 */
export async function resolveRuntime({ rpcs = [], at = null, codeHash, blobs = [], timeoutMs } = {}) {
  const hit = RT_CACHE.get(codeHash);
  if (hit) return { ...hit, source: "cache" };
  const tried = [];
  for (const blob of [].concat(blobs ?? [])) {
    const b = Buffer.isBuffer(blob) ? blob : Buffer.from(String(blob).replace(/^0x/i, ""), "hex");
    if (toHex(blake2_256(b)) !== codeHash) continue;
    return { ...(await runtimeFromBlob(b, { codeHash, timeoutMs })), source: "supplied" };
  }
  for (const rpc of rpcs.filter(Boolean)) {
    if (!at) break;
    let hex;
    try { hex = await rpc.call("state_getStorage", [CODE_KEY_HEX, at]); }
    catch (e) { tried.push(`${rpc.rpcUrl ?? "rpc"}: ${String(e?.message ?? e).slice(0, 80)}`); continue; }
    if (typeof hex !== "string" || !/^0x([0-9a-f]{2})*$/i.test(hex)) { tried.push(`${rpc.rpcUrl ?? "rpc"}: no :code at ${at}`); continue; }
    const b = Buffer.from(hex.slice(2), "hex");
    const h = toHex(blake2_256(b));
    if (h !== codeHash) { tried.push(`${rpc.rpcUrl ?? "rpc"}: served :code hashing to ${h}`); continue; }
    return { ...(await runtimeFromBlob(b, { codeHash, timeoutMs })), source: rpc.rpcUrl ?? "rpc" };
  }
  const allWrong = tried.length > 0 && tried.every((t) => /served :code hashing/.test(t));
  throw new RuntimeError(`no source served :code hashing to ${codeHash}${tried.length ? ` (${tried.join("; ")})` : ""}`, allWrong ? "code_hash_mismatch" : "code_unavailable");
}

let NODE_CHECK = new WeakMap(); // rpc client -> Set(code hash) once that node served the same metadata and version

/**
 * Cross-checks a node against an executed runtime at block `at` (a state that
 * holds that code): state_getMetadata must hash to the executed metadata, and
 * state_getRuntimeVersion must repeat spec_name, spec_version and
 * transaction_version. Returns { ok: true } or { ok: false, detail } (a
 * disagreement), and throws RuntimeError("code_unavailable") when the node
 * could not answer.
 */
export async function crossCheckNode(rpc, at, rt) {
  if (NODE_CHECK.get(rpc)?.has(rt.code_hash)) return { ok: true, cached: true };
  let hex, rv;
  try { [hex, rv] = await rpc.batch([["state_getMetadata", [at]], ["state_getRuntimeVersion", [at]]]); }
  catch (e) { throw new RuntimeError(`could not ask the node for its metadata (${String(e?.message ?? e).slice(0, 120)})`, "code_unavailable"); }
  const mh = typeof hex === "string" ? toHex(blake2_256(Buffer.from(hex.replace(/^0x/i, ""), "hex"))) : null;
  if (mh !== rt.metadata_hash) return { ok: false, detail: `node metadata at ${at} hashes to ${mh ?? "nothing"}, the runtime's own Metadata_metadata to ${rt.metadata_hash}` };
  const v = rt.version;
  if (!rv || rv.specName !== v.spec_name || rv.specVersion !== v.spec_version || (v.transaction_version != null && rv.transactionVersion !== v.transaction_version)) {
    return { ok: false, detail: `node runtime version at ${at} is ${rv?.specName}/${rv?.specVersion} tx ${rv?.transactionVersion}, the runtime's own Core_version says ${v.spec_name}/${v.spec_version} tx ${v.transaction_version}` };
  }
  if (!NODE_CHECK.has(rpc)) NODE_CHECK.set(rpc, new Set());
  NODE_CHECK.get(rpc).add(rt.code_hash);
  return { ok: true };
}

/** The citation record of an executed runtime (small; the blob and metadata are not embedded). */
export const runtimeRecord = (rt) => ({
  code_hash: rt.code_hash,
  wasm_hash: rt.wasm_hash,
  metadata_hash: rt.metadata_hash,
  spec_name: rt.version.spec_name,
  spec_version: rt.version.spec_version,
  transaction_version: rt.version.transaction_version,
  metadata_source: "local_execution",
});
