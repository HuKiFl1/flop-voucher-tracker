// Substrate hashing primitives with no dependencies:
//   blake2b(data, outLen)  — RFC 7693 BLAKE2b with any output length 1..64
//   blake2_256 / blake2_128 / blake2_128Concat
//   xxhash64(data, seed) / twox128 / twox64Concat
// Node's crypto only ships blake2b-512, and Substrate hashes with blake2b-256
// (block headers, trie nodes) and blake2b-128 (storage map keys), so they live here.
import { Buffer } from "node:buffer";

const IV = new Uint32Array([
  0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
  0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19,
]);
const SIGMA = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
  11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4,
  7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8,
  9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13,
  2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9,
  12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11,
  13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10,
  6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5,
  10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
  14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3,
].map((x) => x * 2);

function add64(v, a, b) { // v[a] += v[b]
  const lo = v[a] + v[b];
  let hi = v[a + 1] + v[b + 1];
  if (lo >= 0x100000000) hi++;
  v[a] = lo; v[a + 1] = hi;
}
function add64c(v, a, lo0, hi0) {
  const lo = v[a] + lo0;
  let hi = v[a + 1] + hi0;
  if (lo >= 0x100000000) hi++;
  v[a] = lo; v[a + 1] = hi;
}
function G(v, m, a, b, c, d, ix, iy) {
  add64(v, a, b); add64c(v, a, m[ix], m[ix + 1]);
  let xlo = v[d] ^ v[a], xhi = v[d + 1] ^ v[a + 1];
  v[d] = xhi; v[d + 1] = xlo; // rotr 32
  add64(v, c, d);
  xlo = v[b] ^ v[c]; xhi = v[b + 1] ^ v[c + 1];
  v[b] = (xlo >>> 24) ^ (xhi << 8); v[b + 1] = (xhi >>> 24) ^ (xlo << 8); // rotr 24
  add64(v, a, b); add64c(v, a, m[iy], m[iy + 1]);
  xlo = v[d] ^ v[a]; xhi = v[d + 1] ^ v[a + 1];
  v[d] = (xlo >>> 16) ^ (xhi << 16); v[d + 1] = (xhi >>> 16) ^ (xlo << 16); // rotr 16
  add64(v, c, d);
  xlo = v[b] ^ v[c]; xhi = v[b + 1] ^ v[c + 1];
  v[b] = (xhi >>> 31) ^ (xlo << 1); v[b + 1] = (xlo >>> 31) ^ (xhi << 1); // rotr 63
}

function compress(h, block, t, last) {
  const v = new Uint32Array(32);
  const m = new Uint32Array(32);
  for (let i = 0; i < 16; i++) { v[i] = h[i]; v[i + 16] = IV[i]; }
  v[24] ^= t >>> 0; v[25] ^= Math.floor(t / 0x100000000);
  if (last) { v[28] = ~v[28]; v[29] = ~v[29]; }
  for (let i = 0; i < 32; i++) m[i] = block[i * 4] | (block[i * 4 + 1] << 8) | (block[i * 4 + 2] << 16) | (block[i * 4 + 3] << 24);
  // Uint32Array stores wrap mod 2^32, and add64 reads the carry before the store.
  const w = v;
  const mm = m;
  for (let r = 0; r < 12; r++) {
    const s = SIGMA.slice(r * 16, r * 16 + 16);
    G(w, mm, 0, 8, 16, 24, s[0], s[1]);
    G(w, mm, 2, 10, 18, 26, s[2], s[3]);
    G(w, mm, 4, 12, 20, 28, s[4], s[5]);
    G(w, mm, 6, 14, 22, 30, s[6], s[7]);
    G(w, mm, 0, 10, 20, 30, s[8], s[9]);
    G(w, mm, 2, 12, 22, 24, s[10], s[11]);
    G(w, mm, 4, 14, 16, 26, s[12], s[13]);
    G(w, mm, 6, 8, 18, 28, s[14], s[15]);
  }
  for (let i = 0; i < 16; i++) h[i] = (h[i] ^ w[i] ^ w[i + 16]) >>> 0;
}

/** BLAKE2b (unkeyed) with an output length of 1..64 bytes. Returns a Buffer. */
export function blake2b(data, outLen = 32) {
  const input = toBytes(data);
  if (!(outLen >= 1 && outLen <= 64)) throw new RangeError("blake2b: outLen must be 1..64");
  const h = new Uint32Array(IV);
  h[0] ^= 0x01010000 ^ outLen;
  const block = new Uint8Array(128);
  let t = 0;
  let off = 0;
  // Every full block except the last is compressed with last=false.
  while (input.length - off > 128) {
    block.set(input.subarray(off, off + 128));
    t += 128; off += 128;
    compress(h, block, t, false);
  }
  block.fill(0);
  block.set(input.subarray(off));
  t += input.length - off;
  compress(h, block, t, true);
  const out = Buffer.alloc(outLen);
  for (let i = 0; i < outLen; i++) out[i] = h[i >> 2] >>> (8 * (i & 3));
  return out;
}

export const blake2_256 = (d) => blake2b(d, 32);
export const blake2_128 = (d) => blake2b(d, 16);
export const blake2_128Concat = (d) => Buffer.concat([blake2_128(d), toBytes(d)]);

/* ------------------------------- xxhash64 -------------------------------- */
const M64 = (1n << 64n) - 1n;
const P1 = 11400714785074694791n, P2 = 14029467366897019727n, P3 = 1609587929392839161n, P4 = 9650029242287828579n, P5 = 2870177450012600261n;
const rotl = (x, r) => ((x << BigInt(r)) | (x >> BigInt(64 - r))) & M64;
const rd64 = (b, i) => { let v = 0n; for (let k = 7; k >= 0; k--) v = (v << 8n) | BigInt(b[i + k]); return v; };
const rd32 = (b, i) => BigInt((b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0);
const round = (acc, lane) => (rotl((acc + lane * P2) & M64, 31) * P1) & M64;
const merge = (acc, v) => (((acc ^ round(0n, v)) * P1) + P4) & M64;

/** xxHash64 of `data` with a numeric seed, as a BigInt. */
export function xxhash64(data, seed = 0) {
  const b = toBytes(data);
  const s = BigInt(seed);
  const len = b.length;
  let i = 0;
  let h;
  if (len >= 32) {
    let v1 = (s + P1 + P2) & M64, v2 = (s + P2) & M64, v3 = s, v4 = (s - P1) & M64;
    while (i <= len - 32) {
      v1 = round(v1, rd64(b, i)); v2 = round(v2, rd64(b, i + 8)); v3 = round(v3, rd64(b, i + 16)); v4 = round(v4, rd64(b, i + 24));
      i += 32;
    }
    h = (rotl(v1, 1) + rotl(v2, 7) + rotl(v3, 12) + rotl(v4, 18)) & M64;
    h = merge(h, v1); h = merge(h, v2); h = merge(h, v3); h = merge(h, v4);
  } else {
    h = (s + P5) & M64;
  }
  h = (h + BigInt(len)) & M64;
  while (i + 8 <= len) { h = ((rotl(h ^ round(0n, rd64(b, i)), 27) * P1) + P4) & M64; i += 8; }
  if (i + 4 <= len) { h = ((rotl(h ^ ((rd32(b, i) * P1) & M64), 23) * P2) + P3) & M64; i += 4; }
  while (i < len) { h = (rotl(h ^ ((BigInt(b[i]) * P5) & M64), 11) * P1) & M64; i++; }
  h ^= h >> 33n; h = (h * P2) & M64; h ^= h >> 29n; h = (h * P3) & M64; h ^= h >> 32n;
  return h;
}

const le64 = (x) => { const o = Buffer.alloc(8); o.writeBigUInt64LE(x); return o; };
/** Substrate twox128: xxhash64 seeds 0 and 1, each little-endian, concatenated. */
export const twox128 = (d) => Buffer.concat([le64(xxhash64(d, 0)), le64(xxhash64(d, 1))]);
export const twox64Concat = (d) => Buffer.concat([le64(xxhash64(d, 0)), toBytes(d)]);

/* --------------------------------- bytes --------------------------------- */
const HEX_RE = /^(0x)?([0-9a-fA-F]{2})*$/;
export function toBytes(d) {
  if (d instanceof Uint8Array) return d;
  if (typeof d === "string") return Buffer.from(d, "utf8");
  throw new TypeError("expected bytes or a utf8 string");
}
/** Strict hex → Buffer. Throws on odd length or non-hex characters. */
export function fromHex(hex) {
  if (typeof hex !== "string" || !HEX_RE.test(hex)) throw new TypeError("not a hex string");
  return Buffer.from(hex.startsWith("0x") ? hex.slice(2) : hex, "hex");
}
export const toHex = (b) => "0x" + Buffer.from(b).toString("hex");
