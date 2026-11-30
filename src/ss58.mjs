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
