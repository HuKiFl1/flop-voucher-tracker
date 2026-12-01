// Minimal SS58 address check: base58 decode plus the blake2b-512 "SS58PRE" checksum.
// No dependencies; used to reject bad input before any network call.
import { createHash } from "node:crypto";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const MAP = new Map([...ALPHABET].map((c, i) => [c, i]));

export function base58Decode(text) {
  let n = 0n;
  for (const ch of text) {
    const v = MAP.get(ch);
    if (v === undefined) return null;
    n = n * 58n + BigInt(v);
  }
  const bytes = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const ch of text) { if (ch === "1") bytes.unshift(0); else break; }
  return Uint8Array.from(bytes);
}

/** Returns { ok, prefix, publicKey } for a 32-byte-account SS58 address, or { ok: false, reason }. */
export function decodeSs58(address) {
  if (typeof address !== "string" || address.length < 46 || address.length > 50) return { ok: false, reason: "length" };
  const raw = base58Decode(address);
  if (!raw) return { ok: false, reason: "alphabet" };
  // 1-byte prefix (0..63) or 2-byte prefix (64..16383), then 32-byte key, then 2-byte checksum.
  const prefixLen = raw[0] < 64 ? 1 : 2;
  if (raw.length !== prefixLen + 32 + 2) return { ok: false, reason: "length" };
  const body = raw.subarray(0, prefixLen + 32);
  const hash = createHash("blake2b512").update(Buffer.from("SS58PRE")).update(body).digest();
  if (hash[0] !== raw[prefixLen + 32] || hash[1] !== raw[prefixLen + 33]) return { ok: false, reason: "checksum" };
  const prefix = prefixLen === 1 ? raw[0] : (((raw[0] & 0x3f) << 2) | (raw[1] >> 6) | ((raw[1] & 0x3f) << 8));
  return { ok: true, prefix, publicKey: Buffer.from(raw.subarray(prefixLen, prefixLen + 32)).toString("hex") };
}

export const isSs58 = (a) => decodeSs58(a).ok;


export function base58Encode(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes);
  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  let n = 0n;
  for (const b of buf) n = (n << 8n) + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  return "1".repeat(zeros) + out;
}

function keyBytes(publicKey) {
  if (publicKey instanceof Uint8Array) return publicKey.length === 32 ? publicKey : null;
  if (Buffer.isBuffer(publicKey)) return publicKey.length === 32 ? new Uint8Array(publicKey) : null;
  const s = String(publicKey ?? "").trim();
  const hex = s.startsWith("0x") || s.startsWith("0X") ? s.slice(2) : s;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null;
  return Uint8Array.from(Buffer.from(hex, "hex"));
}

/** Prefix bytes for an SS58 address. Prefix 0..63 is one byte; 64..16383 is two bytes. */
function prefixBytes(prefix) {
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 16383) return null;
  if (prefix < 64) return Uint8Array.of(prefix);
  return Uint8Array.of(((prefix & 0b0000_0000_1111_1100) >> 2) | 0b0100_0000, (prefix >> 8) | ((prefix & 0b0000_0000_0000_0011) << 6));
}

/** Encodes a 32-byte public key as SS58. Default prefix 42 (Substrate / FLOP Testnet). */
export function encodeSs58(publicKey, prefix = 42) {
  const key = keyBytes(publicKey);
  if (!key) return { ok: false, error: "public key must be 32 bytes of hex" };
  const pre = prefixBytes(prefix);
  if (!pre) return { ok: false, error: "invalid SS58 prefix" };
  const body = Buffer.concat([Buffer.from(pre), Buffer.from(key)]);
  const hash = createHash("blake2b512").update(Buffer.from("SS58PRE")).update(body).digest();
  return { ok: true, address: base58Encode(Buffer.concat([body, hash.subarray(0, 2)])) };
}

/** Returns 0x + 64 hex for a valid SS58 address. */
export function ss58ToAccountId32(address) {
  const d = decodeSs58(address);
  if (!d.ok) return { ok: false, error: d.reason };
  return { ok: true, accountId32: `0x${d.publicKey}`, publicKey: d.publicKey, prefix: d.prefix };
}

/** Encodes an AccountId32 (0x + 64 hex, or 64 hex) as SS58 with prefix 42 by default. */
export function accountId32ToSs58(id, prefix = 42) {
  return encodeSs58(id, prefix);
}

/**
 * Accepts an SS58 address or an AccountId32 (0x + 64 hex).
 * Returns a canonical { ss58, accountId32, publicKey } or { ok: false, error }.
 */
export function parseAccount(value, { prefix = 42 } = {}) {
  const s = String(value ?? "").trim();
  if (!s) return { ok: false, error: "address is required" };
  if (isSs58(s)) {
    const d = decodeSs58(s);
    return { ok: true, ss58: s, accountId32: `0x${d.publicKey}`, publicKey: d.publicKey, prefix: d.prefix };
  }
  const encoded = encodeSs58(s, prefix);
  if (!encoded.ok) return { ok: false, error: "not a valid SS58 address or AccountId32" };
  const hex = (s.startsWith("0x") || s.startsWith("0X") ? s.slice(2) : s).toLowerCase();
  return { ok: true, ss58: encoded.address, accountId32: `0x${hex}`, publicKey: hex, prefix };
}

/** Splits a comma/space/newline list, trims, de-duplicates, validates. At most `max` valid addresses are kept. */
export function parseAddressList(input, { max = 50 } = {}) {
  const parts = String(input ?? "").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  const valid = [];
  const invalid = [];
  const seen = new Set();
  for (const p of parts) {
    if (seen.has(p)) continue;
    seen.add(p);
    const d = decodeSs58(p);
    if (!d.ok) invalid.push({ address: p, reason: d.reason });
    else if (valid.length < max) valid.push(p);
    else invalid.push({ address: p, reason: "over_limit" });
  }
  return { valid, invalid };
}
