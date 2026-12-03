// 0.11.0 decoder: real FLOP Testnet metadata (V14, spec 1014042) and a real
// block's System::Events read proof, plus fail-closed cases on a synthetic
// runtime. Offline: both live artefacts are fixtures (public chain data).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { parseMetadata, decodeEvents, decodeExact, metadataHash, palletEvents, ScaleError } from "../src/scale-metadata.mjs";
import { eventsProofAt, blockEvents, eventSchemaError, KNOWN_METADATA, EVENT_PROOF_KEYS } from "../src/events-proof.mjs";
import { blockFromRpcHeader, headerHash } from "../src/chain-proof.mjs";
import { syntheticMetadata, encodeEvents, T } from "./helpers/synthetic-metadata.mjs";
import { encodeCompact } from "../src/trie.mjs";

const fx = (f) => new URL(`./fixtures/${f}`, import.meta.url);
const LIVE_MD = gunzipSync(readFileSync(fx("metadata-flop-testnet-1014042.scale.gz")));
const LIVE_BLOCK = JSON.parse(readFileSync(fx("events-block-live.json"), "utf8"));
const liveMd = parseMetadata(LIVE_MD);

test("live metadata: V14 parses exactly, hashes to the release pin, and has the voucher events the classifier needs", () => {
  assert.equal(liveMd.version, 14);
  assert.equal(liveMd.hash, KNOWN_METADATA["flop-testnet/1014042"]);
  assert.equal(metadataHash(LIVE_MD), liveMd.hash);
  assert.equal(eventSchemaError(liveMd), null);
  const ledger = palletEvents(liveMd, "Ledger").map((e) => e.name);
  assert.deepEqual(ledger, ["Defined", "Credited", "Transferred", "Reserved", "Increased", "Exited", "Issued"]);
  assert.deepEqual(palletEvents(liveMd, "Holder").map((e) => e.name), ["Held", "Released", "Burned"]);
  assert.ok(palletEvents(liveMd, "Assets").some((e) => e.name === "Issued"));
  assert.equal(liveMd.pallets.find((p) => p.name === "Ledger").index, 152);
});

test("live block: header hashes, the events proof verifies against its state_root, every event decodes and EventCount matches", () => {
  const b = { hash: LIVE_BLOCK.hash, ...blockFromRpcHeader(LIVE_BLOCK.header) };
  assert.equal(headerHash(b), LIVE_BLOCK.hash);
  const raw = eventsProofAt(b, LIVE_BLOCK.proof);
  assert.deepEqual(raw.runtime, { spec_version: 1014042, spec_name: "flop-testnet" });
  const evs = decodeEvents(liveMd, raw.events_bytes);
  assert.equal(evs.length, raw.event_count);
  assert.ok(evs.length > 50);
  const issued = evs.filter((e) => e.pallet === "Ledger" && e.event === "Issued");
  assert.ok(issued.length >= 2, "this block settled sessions");
  // Each Ledger.Issued is paired with an Assets.Issued of the same amount to the same account in the same extrinsic.
  for (const i of issued) {
    assert.ok(evs.some((e) => e.pallet === "Assets" && e.event === "Issued" && e.fields.owner === i.fields.beneficiary && e.fields.amount === i.fields.units && sameExt(e, i)));
  }
  // Classifying for one beneficiary finds the credit and the asset movement; the balance delta adds up.
  const who = issued[0].fields.beneficiary;
  const out = blockEvents(raw, new Map([["flop-testnet/1014042", liveMd]]), who, { [issued[0].fields.instrument]: "agent" });
  assert.equal(out.ok, true);
  const kinds = out.found.map((f) => f.kind);
  assert.ok(kinds.includes("credit_issued") && kinds.includes("asset_issued"));
  assert.equal(out.found.find((f) => f.kind === "asset_issued").delta, issued[0].fields.units);
  // An account that is nowhere in the block: nothing found, the block still counts as proven.
  const none = blockEvents(raw, new Map([["flop-testnet/1014042", liveMd]]), "0x" + "00".repeat(31) + "01", {});
  assert.equal(none.ok, true); assert.equal(none.found.length, 0);
});
const sameExt = (a, b) => JSON.stringify(a.phase) === JSON.stringify(b.phase);

test("live block: a missing proof node is incomplete (never 'no events'); a truncated or padded Events value is undecodable", () => {
  const b = { hash: LIVE_BLOCK.hash, ...blockFromRpcHeader(LIVE_BLOCK.header) };
  const full = eventsProofAt(b, LIVE_BLOCK.proof);
  // Drop the biggest node (the Events value).
  const sorted = [...LIVE_BLOCK.proof].sort((x, y) => y.length - x.length);
  assert.throws(() => eventsProofAt(b, sorted.slice(1)), (e) => e.code === "incomplete_proof");
  const md = new Map([["flop-testnet/1014042", liveMd]]);
  const cut = blockEvents({ ...full, events_bytes: full.events_bytes.subarray(0, full.events_bytes.length - 3) }, md, "0x" + "11".repeat(32), {});
  assert.equal(cut.ok, false); assert.match(cut.reason, /undecodable/);
  const pad = blockEvents({ ...full, events_bytes: Buffer.concat([full.events_bytes, Buffer.from([0])]) }, md, "0x" + "11".repeat(32), {});
  assert.equal(pad.ok, false); assert.match(pad.reason, /trailing/);
  const count = blockEvents({ ...full, event_count: full.event_count + 1 }, md, "0x" + "11".repeat(32), {});
  assert.equal(count.ok, false); assert.match(count.reason, /EventCount/);
  const other = blockEvents({ ...full, runtime: { spec_version: 1014043, spec_name: "flop-testnet" } }, md, "0x" + "11".repeat(32), {});
  assert.equal(other.ok, false); assert.match(other.reason, /no metadata pinned for spec flop-testnet\/1014043/);
  assert.equal(EVENT_PROOF_KEYS.length, 3);
});

test("decoder fails closed: unknown pallet or event index, BitSequence, bad bool, overlong vec, wrong metadata version, trailing metadata bytes", () => {
  const md = parseMetadata(syntheticMetadata({ withBitSeq: true }));
  const ok = encodeEvents([{ pallet: "System", event: "ExtrinsicSuccess", phase: 0 }]);
  assert.equal(decodeEvents(md, ok).length, 1);
  const badPallet = Buffer.from(ok); badPallet[1 + 5] = 77; // compact(1), phase (1 + 4 bytes), then pallet index
  assert.throws(() => decodeEvents(md, badPallet), (e) => e instanceof ScaleError && /no pallet with event index 77/.test(e.message));
  const badEvent = Buffer.from(ok); badEvent[1 + 6] = 99;
  assert.throws(() => decodeEvents(md, badEvent), /has no event index 99/);
  assert.throws(() => decodeEvents(md, encodeEvents([{ pallet: "System", event: "Odd", phase: 0 }], { withBitSeq: true })), /BitSequence/);
  assert.throws(() => decodeExact(md, T.bool, Buffer.from([2])), /bad bool/);
  assert.throws(() => decodeEvents(md, Buffer.concat([encodeCompact(1 << 20), Buffer.alloc(4)])), ScaleError);
  assert.throws(() => decodeEvents(md, Buffer.concat([ok, Buffer.from([1])])), /trailing/);
  const v15 = Buffer.from(syntheticMetadata()); v15[4] = 15;
  assert.throws(() => parseMetadata(v15), /V15 is not supported/);
  assert.throws(() => parseMetadata(Buffer.concat([syntheticMetadata(), Buffer.from([0])])), /trailing bytes after the metadata/);
  assert.throws(() => parseMetadata(Buffer.from("nope")), ScaleError);
});

test("decoder: integers wider than 32 bits are exact decimal strings; AccountId32 values are collected per event", () => {
  const md = parseMetadata(syntheticMetadata());
  const big = (1n << 127n) + 12345n;
  const a = "0x" + "ab".repeat(32), i = "0x" + "cd".repeat(32);
  const [e] = decodeEvents(md, encodeEvents([{ pallet: "Ledger", event: "Issued", phase: 7, fields: { instrument: i, beneficiary: a, units: big } }]));
  assert.equal(e.fields.units, big.toString());
  assert.deepEqual(e.accounts, [a]);
  assert.deepEqual(e.phase, { ApplyExtrinsic: 7 });
  assert.equal(eventSchemaError(md), null);
  // A runtime whose Ledger lacks Issued is refused for classification (fail closed), not misread.
  const md2 = parseMetadata(syntheticMetadata({ drop: ["Ledger.Issued"] }));
  assert.match(eventSchemaError(md2), /no Ledger.Issued event/);
});
