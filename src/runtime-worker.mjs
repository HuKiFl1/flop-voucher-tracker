// Worker body for runtime-exec.mjs: instantiates a runtime wasm with a minimal
// Substrate host and calls one runtime API export. Runs in a worker thread so a
// hostile or broken runtime (an endless loop, a huge allocation) can be killed
// by a timeout without touching the caller.
//
// Host functions provided (everything else fails closed when called):
//   ext_allocator_malloc_version_1 / ext_allocator_free_version_1
//     a faithful copy of Substrate's FreeingBumpHeapAllocator (sc-allocator):
//     8-byte headers, power-of-two size classes from 8 bytes, per-class free
//     lists, a bump pointer from __heap_base, 32 MiB largest allocation, no
//     memory growth. The FLOP runtime's output depends on this behaviour (a
//     plain bump allocator makes Metadata_metadata panic or return different
//     bytes), so it is reproduced exactly rather than approximated.
//   ext_logging_max_level_version_1  returns 0 (logging off)
//   ext_logging_log_version_1        ignored (a panic message is kept for the error)
import { parentPort, workerData } from "node:worker_threads";

const N_ORDERS = 23;
const EMPTY = 0xffffffff;
const MAX_ALLOC = 32 * 1024 * 1024;

class HostError extends Error {
  constructor(message, code) { super(message); this.code = code; }
}

function makeAllocator(mem, heapBase) {
  const free = new Array(N_ORDERS).fill(EMPTY);
  let bumper = Math.ceil(heapBase / 8) * 8;
  const dv = () => new DataView(mem.buffer);
  const orderOf = (size) => { const c = Math.max(size, 8); let p = 8, o = 0; while (p < c) { p *= 2; o++; } return o; };
  return {
    malloc(size) {
      size >>>= 0;
      if (size > MAX_ALLOC) throw new HostError(`allocation of ${size} bytes is over the 32 MiB limit`, "allocator");
      const o = orderOf(size);
      let h;
      if (free[o] !== EMPTY) {
        h = free[o];
        const v = dv().getBigUint64(h, true);
        if (v >> 32n) throw new HostError("allocator free list is corrupted", "allocator");
        free[o] = Number(v & 0xffffffffn);
      } else {
        const need = (8 << o) + 8;
        if (bumper + need > mem.buffer.byteLength) throw new HostError("allocator out of space (static heap exhausted)", "allocator");
        h = bumper; bumper += need;
      }
      dv().setBigUint64(h, BigInt(o) | (1n << 32n), true);
      return h + 8;
    },
    free(ptr) {
      ptr >>>= 0;
      const h = ptr - 8;
      if (h < 0 || h + 8 > mem.buffer.byteLength) throw new HostError("free of a pointer outside memory", "allocator");
      const v = dv().getBigUint64(h, true);
      if (!(v >> 32n)) throw new HostError("double free", "allocator");
      const o = Number(v & 0xffffffffn);
      if (o >= N_ORDERS) throw new HostError("free of a pointer with a bad header", "allocator");
      dv().setBigUint64(h, BigInt(free[o]), true);
      free[o] = h;
    },
  };
}

function memoryImport(module) {
  const imp = WebAssembly.Module.imports(module).filter((i) => i.kind === "memory");
  if (imp.length !== 1 || imp[0].module !== "env" || imp[0].name !== "memory") throw new HostError("the runtime must import exactly one memory, env.memory", "bad_runtime");
}

async function call(module, fn, input, { extraPages, minPages }) {
  let mem, alloc, panic = null;
  const env = {};
  for (const i of WebAssembly.Module.imports(module)) {
    if (i.kind !== "function") continue;
    if (i.module !== "env") throw new HostError(`unsupported import module ${i.module}`, "bad_runtime");
    env[i.name] = () => { throw new HostError(`missing host function ${i.name}`, "missing_host_function"); };
  }
  const read = (pl) => { const v = BigInt.asUintN(64, BigInt(pl)); const p = Number(v & 0xffffffffn), n = Number(v >> 32n); return Buffer.from(new Uint8Array(mem.buffer, p, n)); };
  if (env.ext_allocator_malloc_version_1) env.ext_allocator_malloc_version_1 = (s) => alloc.malloc(s);
  if (env.ext_allocator_free_version_1) env.ext_allocator_free_version_1 = (p) => alloc.free(p);
  if (env.ext_logging_max_level_version_1) env.ext_logging_max_level_version_1 = () => 0;
  if (env.ext_logging_log_version_1) env.ext_logging_log_version_1 = (_l, _t, msg) => { try { panic = read(msg).toString("utf8").slice(0, 300); } catch { /* ignore */ } };
  const pages = minPages + extraPages;
  // A module declaring a huge minimum memory is refused before allocating it (1 GiB of wasm pages).
  if (pages > MAX_PAGES) throw new HostError(`the runtime declares ${minPages} minimum memory pages; over the ${MAX_PAGES - extraPages} page limit`, "bad_runtime");
  mem = new WebAssembly.Memory({ initial: pages, maximum: pages });
  const inst = await WebAssembly.instantiate(module, { env: { ...env, memory: mem } });
  const hb = inst.exports.__heap_base;
  if (!(hb instanceof WebAssembly.Global)) throw new HostError("the runtime does not export __heap_base", "bad_runtime");
  const f = inst.exports[fn];
  if (typeof f !== "function") throw new HostError(`the runtime has no ${fn} export`, "missing_export");
  alloc = makeAllocator(mem, hb.value >>> 0);
  const ip = alloc.malloc(input.length);
  new Uint8Array(mem.buffer, ip, input.length).set(input);
  let r;
  try { r = f(ip, input.length); }
  catch (e) {
    if (e instanceof HostError) throw e;
    throw new HostError(`${fn} trapped (${e.message})${panic ? `: ${panic}` : ""}`, "trap");
  }
  const out = read(r);
  return Buffer.from(out); // copy out of wasm memory
}

const MAX_PAGES = 16384;

function minPagesOf(bytes) {
  // Read the declared minimum of the env.memory import (the import section, id 2).
  const b = bytes; let p = 8;
  const u = () => { let r = 0, s = 0, x; do { x = b[p++]; r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r; };
  while (p < b.length) {
    const id = b[p++]; const len = u(); const end = p + len;
    if (id === 2) {
      const n = u();
      for (let i = 0; i < n; i++) {
        const ml = u(); p += ml; const nl = u(); p += nl; const k = b[p++];
        if (k === 0) u();
        else if (k === 1) { p++; const f = u(); u(); if (f & 1) u(); }
        else if (k === 2) { const f = u(); const min = u(); if (f & 1) u(); return min; }
        else if (k === 3) { p += 2; }
        else throw new HostError(`unknown import kind ${k}`, "bad_runtime");
      }
    }
    p = end;
  }
  throw new HostError("the runtime declares no memory import", "bad_runtime");
}

(async () => {
  const { wasm, calls, extraPages } = workerData;
  try {
    const bytes = Buffer.from(wasm);
    const module = await WebAssembly.compile(bytes);
    memoryImport(module);
    const minPages = minPagesOf(bytes);
    const out = {};
    // A fresh instance per call, as the node does for each runtime API call.
    for (const c of calls) out[c.fn] = await call(module, c.fn, Buffer.from(c.input ?? []), { extraPages, minPages });
    parentPort.postMessage({ ok: true, out });
  } catch (e) {
    parentPort.postMessage({ ok: false, code: e.code ?? (e instanceof WebAssembly.CompileError ? "bad_runtime" : "trap"), message: String(e.message ?? e).slice(0, 400) });
  }
})();
