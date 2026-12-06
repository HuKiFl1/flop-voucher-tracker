// Tiny hand-assembled wasm "runtimes" for the 0.13.0 executor tests. Each one
// imports env.memory and ext_allocator_malloc_version_1 like a Substrate
// runtime, exports __heap_base, Core_version and Metadata_metadata, and returns
// fixed SCALE bytes (a RuntimeVersion and an OpaqueMetadata) copied out of a
// data segment into memory it allocated through the host. Test only.
//
//   runtimeWasm({ version, metadata, label, mode })  -> wasm bytes
//   syntheticCode(label, opts)                        -> :code blob (zstd-wrapped unless opts.raw)
//   encodeRuntimeVersion({ spec_name, spec_version, transaction_version, ... })
//
// mode (per call, or one string for both): "ok" | "missing_host" (calls an
// import the executor does not provide) | "loop" | "trap" | "huge_alloc".
import { Buffer } from "node:buffer";
import zlib from "node:zlib";
import { encodeCompact } from "../../src/trie.mjs";
import { ZSTD_PREFIX } from "../../src/runtime-exec.mjs";
import { blake2_256, toHex } from "../../src/hashing.mjs";
import { syntheticMetadata } from "./synthetic-metadata.mjs";

const uleb = (n) => { const o = []; let v = n >>> 0; do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; o.push(b); } while (v); return Buffer.from(o); };
const sleb32 = (n) => { const o = []; let v = n | 0; for (;;) { const b = v & 0x7f; v >>= 7; if ((v === 0 && !(b & 0x40)) || (v === -1 && (b & 0x40))) { o.push(b); break; } o.push(b | 0x80); } return Buffer.from(o); };
const sleb64 = (n) => { const o = []; let v = BigInt(n); for (;;) { const b = Number(v & 0x7fn); v >>= 7n; if ((v === 0n && !(b & 0x40)) || (v === -1n && (b & 0x40))) { o.push(b); break; } o.push(b | 0x80); } return Buffer.from(o); };
const name = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([uleb(b.length), b]); };
const vec = (items) => Buffer.concat([uleb(items.length), ...items]);
const section = (id, body) => Buffer.concat([Buffer.from([id]), uleb(body.length), body]);

const str = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([encodeCompact(b.length), b]); };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };

/** sp_version::RuntimeVersion bytes. */
export function encodeRuntimeVersion({ spec_name = "flop-testnet", impl_name = "flop-testnet", authoring_version = 1, spec_version = 1014042, impl_version = 1, apis = [], transaction_version = 2, system_version = 1 } = {}) {
  return Buffer.concat([str(spec_name), str(impl_name), u32(authoring_version), u32(spec_version), u32(impl_version),
    encodeCompact(apis.length), ...apis.map(([id, v]) => Buffer.concat([Buffer.from(id.replace(/^0x/, ""), "hex"), u32(v)])),
    ...(transaction_version == null ? [] : [u32(transaction_version)]), ...(system_version == null ? [] : [Buffer.from([system_version])])]);
}

/** Wasm module bytes. version / metadata: raw output bytes for Core_version / Metadata_metadata (metadata is wrapped as Vec<u8> here). */
export function runtimeWasm({ version, metadata, label = "", mode = "ok", heapBaseExport = true, minPages: declaredMinPages = null } = {}) {
  const modes = typeof mode === "string" ? { Core_version: mode, Metadata_metadata: mode } : { Core_version: "ok", Metadata_metadata: "ok", ...mode };
  const outs = { Core_version: Buffer.from(version ?? encodeRuntimeVersion()), Metadata_metadata: Buffer.concat([encodeCompact(metadata.length), Buffer.from(metadata)]) };
  const DATA = 1024;
  const offs = { Core_version: DATA, Metadata_metadata: DATA + outs.Core_version.length };
  const data = Buffer.concat([outs.Core_version, outs.Metadata_metadata]);
  const heapBase = (DATA + data.length + 15) & ~7;
  const minPages = declaredMinPages ?? Math.ceil(heapBase / 65536) + 1;
  const types = vec([
    Buffer.from([0x60, 1, 0x7f, 1, 0x7f]), // 0: (i32) -> i32       malloc
    Buffer.from([0x60, 2, 0x7f, 0x7f, 1, 0x7e]), // 1: (i32,i32) -> i64 runtime API
    Buffer.from([0x60, 0, 0]), // 2: () -> ()                  missing host fn
  ]);
  const imports = vec([
    Buffer.concat([name("env"), name("memory"), Buffer.from([0x02, 0x00]), uleb(minPages)]),
    Buffer.concat([name("env"), name("ext_allocator_malloc_version_1"), Buffer.from([0x00]), uleb(0)]),
    Buffer.concat([name("env"), name("ext_test_not_provided_version_1"), Buffer.from([0x00]), uleb(2)]),
  ]);
  const fns = ["Core_version", "Metadata_metadata"];
  const funcs = vec(fns.map(() => uleb(1)));
  const globals = vec([Buffer.concat([Buffer.from([0x7f, 0x00, 0x41]), sleb32(heapBase), Buffer.from([0x0b])])]);
  const exports = vec([
    ...fns.map((f, i) => Buffer.concat([name(f), Buffer.from([0x00]), uleb(2 + i)])),
    ...(heapBaseExport ? [Buffer.concat([name("__heap_base"), Buffer.from([0x03]), uleb(0)])] : []),
  ]);
  const body = (fn) => {
    const len = outs[fn].length;
    const m = modes[fn];
    let code;
    if (m === "loop") code = Buffer.from([0x03, 0x40, 0x0c, 0x00, 0x0b, 0x42, 0x00]);
    else if (m === "trap") code = Buffer.from([0x00]);
    else if (m === "missing_host") code = Buffer.from([0x10, 0x01, 0x42, 0x00]);
    else if (m === "huge_alloc") code = Buffer.concat([Buffer.from([0x41]), sleb32(0x7ffffff0), Buffer.from([0x10, 0x00, 0x1a, 0x42, 0x00])]);
    else {
      code = Buffer.concat([
        Buffer.from([0x41]), sleb32(len), Buffer.from([0x10, 0x00, 0x21, 0x02]), // p = malloc(len)
        Buffer.from([0x20, 0x02, 0x41]), sleb32(offs[fn]), Buffer.from([0x41]), sleb32(len), Buffer.from([0xfc, 0x0a, 0x00, 0x00]), // memory.copy(p, off, len)
        Buffer.from([0x20, 0x02, 0xad, 0x42]), sleb64(BigInt(len) << 32n), Buffer.from([0x84]), // (u64)p | len << 32
      ]);
    }
    const b = Buffer.concat([Buffer.from([0x01, 0x01, 0x7f]), code, Buffer.from([0x0b])]); // one i32 local
    return Buffer.concat([uleb(b.length), b]);
  };
  const codeSec = vec(fns.map(body));
  const dataSec = vec([Buffer.concat([Buffer.from([0x00, 0x41]), sleb32(DATA), Buffer.from([0x0b]), uleb(data.length), data])]);
  const custom = Buffer.concat([name("label"), Buffer.from(label, "utf8")]);
  return Buffer.concat([
    Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
    section(1, types), section(2, imports), section(3, funcs), section(6, globals), section(7, exports), section(10, codeSec), section(11, dataSec), section(0, custom),
  ]);
}

/** zstd-wrap a wasm the way sp-maybe-compressed-blob does. */
export const compressCode = (wasm) => Buffer.concat([ZSTD_PREFIX, zlib.zstdCompressSync(wasm)]);

const BLOBS = new Map();
/**
 * The :code blob of a synthetic runtime. opts: { spec_version, spec_name,
 * transaction_version, metadata (bytes) | metaOpts (syntheticMetadata opts),
 * mode, raw }. The label goes into a custom section, so distinct labels give
 * distinct code hashes. Memoised.
 */
export function syntheticCode(label, opts = {}) {
  const key = JSON.stringify([label, { ...opts, metadata: opts.metadata ? toHex(blake2_256(opts.metadata)) : undefined }]);
  if (BLOBS.has(key)) return BLOBS.get(key);
  const metadata = opts.metadata ?? syntheticMetadata(opts.metaOpts ?? {});
  const version = opts.version ?? encodeRuntimeVersion({ spec_name: opts.spec_name ?? "flop-testnet", spec_version: opts.spec_version ?? 1014042, transaction_version: opts.transaction_version === undefined ? 2 : opts.transaction_version });
  const wasm = runtimeWasm({ version, metadata, label, mode: opts.mode ?? "ok", heapBaseExport: opts.heapBaseExport ?? true, minPages: opts.minPages ?? null });
  const blob = opts.raw ? wasm : compressCode(wasm);
  BLOBS.set(key, blob);
  return blob;
}
export const codeHashOf = (label, opts) => toHex(blake2_256(syntheticCode(label, opts)));

/** The spec a code label implies by the helpers' convention: "code-spec-<n>" runs spec n; anything else defaults to `fallback`. */
export const specOfLabel = (label, fallback = 1014042) => { const m = /^code-spec-(\d+)$/.exec(String(label)); return m ? Number(m[1]) : fallback; };
