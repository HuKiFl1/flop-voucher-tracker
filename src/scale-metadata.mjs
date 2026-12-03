// Runtime metadata (V14) and a generic, fail-closed SCALE decoder, with no
// dependencies. 0.11.0 uses it to decode System::Events values that a storage
// proof has already bound to a state root.
//
//   parseMetadata(bytes)    -> { version, types, pallets, eventsType, hash }
//   decodeEvents(md, bytes) -> [{ index, phase, pallet, pallet_index, event, event_index, fields, accounts, topics }]
//
// Fail closed: an unknown type, variant index, primitive or BitSequence, a
// length that runs past the buffer, or a single trailing byte throws a
// ScaleError. A caller that cannot decode a block's events must treat that
// block as unproven, never as "no events".
//
// Only metadata V14 is accepted (what state_getMetadata returns on FLOP
// Testnet, spec 1014042). Any other version throws.
import { Buffer } from "node:buffer";
import { blake2_256, toHex } from "./hashing.mjs";

export class ScaleError extends Error {
  constructor(message, code = "undecodable") { super(message); this.name = "ScaleError"; this.code = code; }
}

export const SCALE_LIMITS = Object.freeze({ maxDepth: 64, maxSeq: 1 << 20, maxEvents: 1 << 16, maxMetadataBytes: 8 << 20 });
const PRIMS = ["bool", "char", "str", "u8", "u16", "u32", "u64", "u128", "u256", "i8", "i16", "i32", "i64", "i128", "i256"];
const INT_BITS = { u8: 8, u16: 16, u32: 32, u64: 64, u128: 128, u256: 256, i8: 8, i16: 16, i32: 32, i64: 64, i128: 128, i256: 256 };

/* -------------------------------- reader --------------------------------- */
class Reader {
  constructor(buf) { this.b = Buffer.from(buf); this.o = 0; }
  need(n) { if (n < 0 || this.o + n > this.b.length) throw new ScaleError(`ran past the end (need ${n} bytes at ${this.o} of ${this.b.length})`); }
  u8() { this.need(1); return this.b[this.o++]; }
  bytes(n) { this.need(n); const s = this.b.subarray(this.o, this.o + n); this.o += n; return s; }
  uint(bits) {
    const n = bits / 8; const s = this.bytes(n);
    let v = 0n; for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(s[i]);
    return v;
  }
  compact() {
    this.need(1);
    const m = this.b[this.o] & 3;
    if (m === 0) return BigInt(this.u8() >> 2);
    if (m === 1) { const s = this.bytes(2); return BigInt((s[0] | (s[1] << 8)) >>> 2); }
    if (m === 2) { const s = this.bytes(4); return BigInt(((s[0] | (s[1] << 8) | (s[2] << 16)) >>> 0) + s[3] * 0x1000000) >> 2n; }
    const n = (this.u8() >> 2) + 4;
    if (n > 67) throw new ScaleError("compact too long");
    const s = this.bytes(n);
    let v = 0n; for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(s[i]);
    if (s[n - 1] === 0) throw new ScaleError("non-canonical compact (zero top byte)");
    return v;
  }
  len(max = SCALE_LIMITS.maxSeq) {
    const v = this.compact();
    if (v > BigInt(max)) throw new ScaleError(`length ${v} over the limit ${max}`);
    return Number(v);
  }
  num() { const v = this.compact(); if (v > 0xffffffffn) throw new ScaleError("type id over u32"); return Number(v); }
  str() { const n = this.len(); this.need(n); return this.bytes(n).toString("utf8"); }
  opt(f) { const t = this.u8(); if (t === 0) return null; if (t === 1) return f(); throw new ScaleError(`bad Option tag ${t}`); }
  vec(f) { const n = this.len(); const out = []; for (let i = 0; i < n; i++) out.push(f()); return out; }
  get done() { return this.o === this.b.length; }
}

/* ------------------------------- metadata -------------------------------- */
function readField(r) {
  return { name: r.opt(() => r.str()), type: r.num(), type_name: r.opt(() => r.str()), docs: r.vec(() => r.str()) };
}
function readTypeDef(r) {
  const t = r.u8();
  switch (t) {
    case 0: return { kind: "composite", fields: r.vec(() => readField(r)) };
    case 1: return { kind: "variant", variants: r.vec(() => ({ name: r.str(), fields: r.vec(() => readField(r)), index: r.u8(), docs: r.vec(() => r.str()) })) };
    case 2: return { kind: "sequence", type: r.num() };
    case 3: { const len = Number(r.uint(32)); return { kind: "array", len, type: r.num() }; }
    case 4: return { kind: "tuple", types: r.vec(() => r.num()) };
    case 5: { const p = r.u8(); if (p >= PRIMS.length) throw new ScaleError(`unknown primitive ${p}`); return { kind: "primitive", prim: PRIMS[p] }; }
    case 6: return { kind: "compact", type: r.num() };
    case 7: return { kind: "bitsequence", store: r.num(), order: r.num() };
    default: throw new ScaleError(`unknown TypeDef tag ${t}`);
  }
}

/** Parses RuntimeMetadataPrefixed V14. `bytes`: Buffer or 0x hex. */
export function parseMetadata(bytes) {
  const buf = typeof bytes === "string" ? Buffer.from(bytes.replace(/^0x/i, ""), "hex") : Buffer.from(bytes);
  if (buf.length > SCALE_LIMITS.maxMetadataBytes) throw new ScaleError("metadata too large", "metadata");
  const r = new Reader(buf);
  if (r.bytes(4).toString("latin1") !== "meta") throw new ScaleError("not runtime metadata (no 'meta' magic)", "metadata");
  const version = r.u8();
  if (version !== 14) throw new ScaleError(`metadata V${version} is not supported (V14 only); failing closed`, "metadata");
  const types = new Map();
  const n = r.len();
  for (let i = 0; i < n; i++) {
    const id = r.num();
    const path = r.vec(() => r.str());
    const params = r.vec(() => ({ name: r.str(), type: r.opt(() => r.num()) }));
    const def = readTypeDef(r);
    r.vec(() => r.str()); // docs
    if (types.has(id)) throw new ScaleError(`duplicate type id ${id}`, "metadata");
    types.set(id, { id, path, params, def });
  }
  const pallets = r.vec(() => {
    const name = r.str();
    const storage = r.opt(() => ({
      prefix: r.str(),
      entries: r.vec(() => {
        const ename = r.str(); const modifier = r.u8(); const k = r.u8();
        let ty;
        if (k === 0) ty = { kind: "plain", value: r.num() };
        else if (k === 1) ty = { kind: "map", hashers: r.vec(() => r.u8()), key: r.num(), value: r.num() };
        else throw new ScaleError(`unknown storage entry type ${k}`, "metadata");
        const dflt = r.bytes(r.len()); r.vec(() => r.str());
        return { name: ename, modifier, type: ty, default: toHex(dflt) };
      }),
    }));
    const calls = r.opt(() => r.num());
    const event = r.opt(() => r.num());
    const constants = r.vec(() => ({ name: r.str(), type: r.num(), value: toHex(r.bytes(r.len())), docs: r.vec(() => r.str()) }));
    const error = r.opt(() => r.num());
    const index = r.u8();
    return { name, index, storage, calls, event, constants: constants.length, error };
  });
  const extrinsic = { type: r.num(), version: r.u8(), signed_extensions: r.vec(() => ({ identifier: r.str(), type: r.num(), additional_signed: r.num() })) };
  const runtimeType = r.num();
  if (!r.done) throw new ScaleError(`${buf.length - r.o} trailing bytes after the metadata`, "metadata");
  for (const t of types.values()) for (const ref of typeRefs(t.def)) if (!types.has(ref)) throw new ScaleError(`type ${t.id} refers to missing type ${ref}`, "metadata");
  const system = pallets.find((p) => p.name === "System");
  const ev = system?.storage?.entries.find((e) => e.name === "Events");
  if (!ev || ev.type.kind !== "plain") throw new ScaleError("metadata has no plain System::Events storage entry", "metadata");
  return { version, types, pallets, extrinsic, runtimeType, eventsType: ev.type.value, hash: toHex(blake2_256(buf)), bytes: buf.length };
}

function typeRefs(def) {
  switch (def.kind) {
    case "composite": return def.fields.map((f) => f.type);
    case "variant": return def.variants.flatMap((v) => v.fields.map((f) => f.type));
    case "sequence": case "array": case "compact": return [def.type];
    case "tuple": return def.types;
    case "bitsequence": return [def.store, def.order];
    default: return [];
  }
}

/** blake2_256 of the metadata bytes: the pin a citation records per spec version. */
export const metadataHash = (bytes) => toHex(blake2_256(typeof bytes === "string" ? Buffer.from(bytes.replace(/^0x/i, ""), "hex") : Buffer.from(bytes)));

/* ------------------------------- decoding -------------------------------- */
const isU8 = (md, id) => { const t = md.types.get(id); return t?.def.kind === "primitive" && t.def.prim === "u8"; };
const isAccount = (t) => t.path.length > 0 && t.path[t.path.length - 1] === "AccountId32";

/**
 * Decodes one value of type `id`. Integers up to 32 bits are numbers, wider
 * ones decimal strings; u8 arrays and sequences are 0x hex; AccountId32 is 0x
 * hex and is also pushed to ctx.accounts. Composites with named fields are
 * objects, a single unnamed field is transparent, other tuples are arrays.
 * Variants are a name (no fields) or { name: value }.
 */
export function decodeValue(md, id, r, ctx = { accounts: [] }, depth = 0) {
  if (depth > SCALE_LIMITS.maxDepth) throw new ScaleError("type nesting too deep");
  const t = md.types.get(id);
  if (!t) throw new ScaleError(`unknown type id ${id}`);
  const d = t.def;
  switch (d.kind) {
    case "primitive": return prim(d.prim, r);
    case "compact": {
      const v = r.compact();
      return v <= 0xffffffffn ? Number(v) : v.toString();
    }
    case "array": {
      if (isU8(md, d.type)) { const hex = toHex(r.bytes(d.len)); if (isAccount(t)) ctx.accounts.push(hex); return hex; }
      const out = []; for (let i = 0; i < d.len; i++) out.push(decodeValue(md, d.type, r, ctx, depth + 1)); return out;
    }
    case "sequence": {
      if (isU8(md, d.type)) return toHex(r.bytes(r.len()));
      const n = r.len(Math.min(SCALE_LIMITS.maxSeq, r.b.length - r.o + 1024));
      const out = []; for (let i = 0; i < n; i++) out.push(decodeValue(md, d.type, r, ctx, depth + 1)); return out;
    }
    case "tuple": {
      if (d.types.length === 0) return null;
      return d.types.map((x) => decodeValue(md, x, r, ctx, depth + 1));
    }
    case "composite": {
      if (d.fields.length === 1 && !d.fields[0].name) {
        const before = ctx.accounts.length;
        const v = decodeValue(md, d.fields[0].type, r, ctx, depth + 1);
        if (isAccount(t) && ctx.accounts.length === before && typeof v === "string") ctx.accounts.push(v);
        return v;
      }
      if (d.fields.length && d.fields.every((f) => f.name)) {
        const o = {}; for (const f of d.fields) o[f.name] = decodeValue(md, f.type, r, ctx, depth + 1); return o;
      }
      if (isAccount(t)) throw new ScaleError("AccountId32 with an unexpected shape");
      return d.fields.map((f) => decodeValue(md, f.type, r, ctx, depth + 1));
    }
    case "variant": {
      const idx = r.u8();
      const v = d.variants.find((x) => x.index === idx);
      if (!v) throw new ScaleError(`type ${id} (${t.path.join("::") || "variant"}) has no variant index ${idx}`);
      if (v.fields.length === 0) return v.name;
      if (v.fields.every((f) => f.name)) { const o = {}; for (const f of v.fields) o[f.name] = decodeValue(md, f.type, r, ctx, depth + 1); return { [v.name]: o }; }
      if (v.fields.length === 1) return { [v.name]: decodeValue(md, v.fields[0].type, r, ctx, depth + 1) };
      return { [v.name]: v.fields.map((f) => decodeValue(md, f.type, r, ctx, depth + 1)) };
    }
    case "bitsequence": throw new ScaleError("BitSequence values are not decoded; failing closed");
    default: throw new ScaleError(`unknown type kind ${d.kind}`);
  }
}

function prim(p, r) {
  switch (p) {
    case "bool": { const b = r.u8(); if (b > 1) throw new ScaleError(`bad bool byte ${b}`); return b === 1; }
    case "char": { const c = Number(r.uint(32)); if (c > 0x10ffff || (c >= 0xd800 && c <= 0xdfff)) throw new ScaleError("bad char"); return String.fromCodePoint(c); }
    case "str": { const n = r.len(); const s = r.bytes(n); return new TextDecoder("utf-8", { fatal: true }).decode(s); }
    default: {
      const bits = INT_BITS[p];
      let v = r.uint(bits);
      if (p[0] === "i" && v >= 1n << BigInt(bits - 1)) v -= 1n << BigInt(bits);
      return bits <= 32 ? Number(v) : v.toString();
    }
  }
}

/** Decodes a whole value of type `id`; every byte must be consumed. */
export function decodeExact(md, id, bytes) {
  const r = new Reader(bytes);
  const ctx = { accounts: [] };
  const v = decodeValue(md, id, r, ctx);
  if (!r.done) throw new ScaleError(`${r.b.length - r.o} trailing bytes after the value`);
  return { value: v, accounts: ctx.accounts };
}

/**
 * Decodes a System::Events value (Vec<EventRecord>) with this metadata. Each
 * record: { index, phase, pallet, pallet_index, event, event_index, fields,
 * accounts (every AccountId32 inside the event, in order), topics }.
 * Throws ScaleError on anything it cannot decode exactly.
 */
export function decodeEvents(md, bytes) {
  const buf = Buffer.from(bytes ?? []);
  if (buf.length === 0) return [];
  const vecT = md.types.get(md.eventsType);
  if (vecT?.def.kind !== "sequence") throw new ScaleError("System::Events is not a Vec in this metadata");
  const recT = md.types.get(vecT.def.type);
  if (recT?.def.kind !== "composite") throw new ScaleError("EventRecord is not a struct in this metadata");
  const fieldType = (name) => { const f = recT.def.fields.find((x) => x.name === name); if (!f) throw new ScaleError(`EventRecord has no ${name}`); return f.type; };
  const phaseT = fieldType("phase"), eventT = fieldType("event"), topicsT = fieldType("topics");
  const outerT = md.types.get(eventT);
  if (outerT?.def.kind !== "variant") throw new ScaleError("RuntimeEvent is not an enum in this metadata");
  if (recT.def.fields.map((f) => f.name).join(",") !== "phase,event,topics") throw new ScaleError("EventRecord fields are not phase, event, topics");

  const r = new Reader(buf);
  const n = r.len(SCALE_LIMITS.maxEvents);
  const out = [];
  for (let i = 0; i < n; i++) {
    const phase = decodeValue(md, phaseT, r);
    const pIdx = r.u8();
    const pv = outerT.def.variants.find((x) => x.index === pIdx);
    if (!pv || pv.fields.length !== 1) throw new ScaleError(`event #${i}: no pallet with event index ${pIdx}`);
    const innerT = md.types.get(pv.fields[0].type);
    if (innerT?.def.kind !== "variant") throw new ScaleError(`event #${i}: ${pv.name} events are not an enum`);
    const eIdx = r.u8();
    const ev = innerT.def.variants.find((x) => x.index === eIdx);
    if (!ev) throw new ScaleError(`event #${i}: ${pv.name} has no event index ${eIdx}`);
    const ctx = { accounts: [] };
    let fields;
    if (ev.fields.every((f) => f.name)) { fields = {}; for (const f of ev.fields) fields[f.name] = decodeValue(md, f.type, r, ctx, 1); }
    else fields = ev.fields.map((f) => decodeValue(md, f.type, r, ctx, 1));
    const topics = decodeValue(md, topicsT, r);
    out.push({ index: i, phase, pallet: pv.name, pallet_index: pIdx, event: ev.name, event_index: eIdx, fields, accounts: ctx.accounts, topics });
  }
  if (!r.done) throw new ScaleError(`${r.b.length - r.o} trailing bytes after ${n} events`);
  return out;
}

/** Event names a pallet can emit, from metadata (for docs and the live check). */
export function palletEvents(md, palletName) {
  const p = md.pallets.find((x) => x.name === palletName);
  if (!p || p.event == null) return null;
  const t = md.types.get(p.event);
  if (t?.def.kind !== "variant") return null;
  return t.def.variants.map((v) => ({ name: v.name, index: v.index, fields: v.fields.map((f) => f.name ?? null) }));
}
