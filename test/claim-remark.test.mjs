// FLOPCLAIM remarks (0.9.0): payload encoding, reading a signed extrinsic from
// its bytes, block-dated ordering, liens and the binding in force.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { toHex } from "../src/hashing.mjs";
import {
  encodeClaimRemark, parseClaimRemark, encodeRemarkCall, readClaimExtrinsic, orderRemarks, lienOrder, bindingAt,
  REMARK_LEN, REMARK_TAG,
} from "../src/claim-remark.mjs";
import { signedRemark, inherent, bindPayload, pledgePayload, ALICE_ID, BOB_ID, SYN_GENESIS, EVM_A, EVM_B, CONTRACT } from "./helpers/synthetic-chain.mjs";

const LIVE = JSON.parse(readFileSync(new URL("./fixtures/block-body-live.json", import.meta.url), "utf8"));
const note = (n) => "0x" + String(n).padStart(64, "0");
const rm = (action, block, index, extra = {}, hash = "0x" + String(block).padStart(64, "a")) => ({
  remark: { action, evm_address: EVM_A, contract: CONTRACT, evm_chain_id: "998", nonce: "1", genesis: SYN_GENESIS, ...(action === "pledge" ? { note_id: note(extra.note ?? index) } : {}), ...extra.remark },
  block_number: block, block_hash: hash, index,
});

test("payload sizes and round trip: bind is 99 bytes, pledge 131", () => {
  assert.equal(bindPayload().length, REMARK_LEN.bind);
  assert.equal(pledgePayload().length, REMARK_LEN.pledge);
  const b = parseClaimRemark(bindPayload());
  assert.deepEqual(b.remark, { action: "bind", genesis: SYN_GENESIS, evm_chain_id: "998", contract: CONTRACT, evm_address: EVM_A, nonce: "1" });
  const p = parseClaimRemark(pledgePayload());
  assert.equal(p.remark.note_id, "0x" + createHash("sha256").update("note-1").digest("hex"));
  assert.equal(p.remark.action, "pledge");
});
test("encode refuses malformed input; parse never throws and rejects tag, version, action and length errors", () => {
  assert.throws(() => encodeClaimRemark({ action: "sell", genesis: SYN_GENESIS, evmChainId: 1, evmAddress: EVM_A, nonce: 0 }), /action/);
  assert.throws(() => encodeClaimRemark({ action: "pledge", genesis: SYN_GENESIS, evmChainId: 1, evmAddress: EVM_A, nonce: 0 }), /note_id/);
  assert.throws(() => encodeClaimRemark({ action: "bind", genesis: SYN_GENESIS, evmChainId: 1, evmAddress: EVM_A, nonce: 0, noteId: note(1) }), /no note_id/);
  assert.throws(() => encodeClaimRemark({ action: "bind", genesis: "0x12", evmChainId: 1, evmAddress: EVM_A, nonce: 0 }), /genesis/);
  assert.throws(() => encodeClaimRemark({ action: "bind", genesis: SYN_GENESIS, evmChainId: 1, evmAddress: "0xAA", nonce: 0 }), /evm_address/);
  assert.throws(() => encodeClaimRemark({ action: "bind", genesis: SYN_GENESIS, evmChainId: -1, evmAddress: EVM_A, nonce: 0 }), /64 bits/);
  assert.throws(() => encodeClaimRemark({ action: "bind", genesis: SYN_GENESIS, evmChainId: 1, evmAddress: EVM_A, nonce: 2n ** 64n }), /64 bits/);
  const good = bindPayload();
  assert.equal(parseClaimRemark(Buffer.from("hello")).ok, false);
  assert.match(parseClaimRemark(Buffer.concat([Buffer.from("FLOPCLAIN"), good.subarray(9)])).error, /not a FLOPCLAIM/);
  const v2 = Buffer.from(good); v2[9] = 2; assert.match(parseClaimRemark(v2).error, /version/);
  const a9 = Buffer.from(good); a9[10] = 9; assert.match(parseClaimRemark(a9).error, /action/);
  assert.match(parseClaimRemark(good.subarray(0, 98)).error, /99 bytes/);
  assert.match(parseClaimRemark(Buffer.concat([good, Buffer.from([0])])).error, /99 bytes/);
  assert.equal(parseClaimRemark(undefined).ok, false);
  assert.equal(good.subarray(0, 9).toString(), REMARK_TAG);
});

test("a signed remark_with_event and a plain remark are both read, with signer and scheme", () => {
  for (const callIndex of [7, 0]) {
    for (const scheme of [0, 1, 2]) {
      const r = readClaimExtrinsic(signedRemark({ payload: pledgePayload(), callIndex, scheme, nonce: 300 }));
      assert.equal(r.ok, true, r.error);
      assert.equal(r.signer, ALICE_ID);
      assert.equal(r.remark.action, "pledge");
      assert.equal(r.call, callIndex === 7 ? "system.remark_with_event" : "system.remark");
      assert.equal(r.signature_scheme, ["ed25519", "sr25519", "ecdsa"][scheme]);
    }
  }
});
test("a bind and a pledge are told apart by their own payload", () => {
  assert.equal(readClaimExtrinsic(signedRemark({ payload: bindPayload() })).remark.action, "bind");
  assert.equal(readClaimExtrinsic(signedRemark({ payload: pledgePayload() })).remark.action, "pledge");
});
test("adversarial: unsigned inherents, real signed extrinsics that are not remarks, wrong lengths and unknown signers are refused", () => {
  assert.match(readClaimExtrinsic(inherent(123)).error, /signed v4/);
  const real = LIVE.extrinsics.map((x) => readClaimExtrinsic(Buffer.from(x.slice(2), "hex")));
  assert.ok(real.every((r) => r.ok === false), "no real extrinsic in the sample block is a FLOPCLAIM remark");
  const good = signedRemark({ payload: bindPayload() });
  assert.match(readClaimExtrinsic(good.subarray(0, good.length - 1)).error, /length prefix/);
  assert.match(readClaimExtrinsic(Buffer.concat([good, Buffer.from([0])])).error, /length prefix/);
  const broken = Buffer.from(good); broken[encodeLen(good) + 1] = 0x01; // MultiAddress::Index
  assert.match(readClaimExtrinsic(broken).error, /MultiAddress::Id/);
  const badScheme = Buffer.from(good); badScheme[encodeLen(good) + 34] = 9;
  assert.match(readClaimExtrinsic(badScheme).error, /signature scheme/);
  assert.equal(readClaimExtrinsic(Buffer.alloc(0)).ok, false);
});
function encodeLen(buf) { return (buf[0] & 3) === 0 ? 1 : (buf[0] & 3) === 1 ? 2 : 4; }

test("adversarial: a remark call that is not the tail (a batch, or extra bytes after it) is not accepted", () => {
  const payload = bindPayload();
  const call = encodeRemarkCall(payload);
  // Same extrinsic with one extra trailing byte inside the SCALE length: the call is no longer the tail.
  const base = signedRemark({ payload });
  const body = Buffer.concat([base.subarray(2), Buffer.from([0x00])]); // strip 2-byte length prefix
  const prefixed = Buffer.concat([Buffer.from([(body.length << 2) | 1, body.length >> 6]), body]);
  assert.equal(readClaimExtrinsic(prefixed).ok, false);
  // A payload placed before the signature region (too early) is rejected.
  const tiny = Buffer.concat([Buffer.from([0x84, 0x00]), call]);
  assert.equal(readClaimExtrinsic(Buffer.concat([Buffer.from([tiny.length << 2]), tiny])).ok, false);
});
test("encodeRemarkCall: pallet 0 and the two remark calls only", () => {
  assert.deepEqual([...encodeRemarkCall(Buffer.alloc(3), 7).subarray(0, 3)], [0, 7, 12]);
  assert.deepEqual([...encodeRemarkCall(Buffer.alloc(3), 0).subarray(0, 3)], [0, 0, 12]);
  assert.throws(() => encodeRemarkCall(Buffer.alloc(3), 1), /callIndex/);
});

/* --------------------------- ordering and liens --------------------------- */
const perm = (xs) => xs.length <= 1 ? [xs] : xs.flatMap((x, i) => perm([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));

test("order independent: every permutation of the remarks gives the same order, liens and binding", () => {
  const set = [rm("bind", 100, 2), rm("pledge", 120, 1, { note: 1 }), rm("pledge", 120, 0, { note: 2 }), rm("pledge", 110, 5, { note: 3 }), rm("bind", 130, 0, { remark: { evm_address: EVM_B } })];
  const ref = JSON.stringify(orderRemarks(set).ordered);
  const refLiens = JSON.stringify(lienOrder(orderRemarks(set).ordered));
  for (const p of perm(set)) {
    const o = orderRemarks(p);
    assert.equal(JSON.stringify(o.ordered), ref);
    assert.equal(JSON.stringify(lienOrder(o.ordered)), refLiens);
  }
  const { liens } = lienOrder(orderRemarks(set).ordered);
  assert.deepEqual(liens.map((l) => [l.priority, l.block_number, l.index]), [[1, 110, 5], [2, 120, 0], [3, 120, 1]]);
});
test("block-dated: priority is the FINALIZED position, not arrival; the same extrinsic twice counts once", () => {
  const a = rm("pledge", 200, 3, { note: 7 }), dup = { ...a };
  assert.equal(orderRemarks([a, dup, a]).ordered.length, 1);
  const early = rm("pledge", 150, 9, { note: 8 });
  assert.equal(lienOrder(orderRemarks([a, early]).ordered).liens[0].note_id, note(8));
});
test("a note id pledged twice keeps its earliest pledge; the later one is listed as a duplicate", () => {
  const first = rm("pledge", 100, 1, { note: 5 }), again = rm("pledge", 110, 0, { note: 5 });
  const r = lienOrder(orderRemarks([again, first]).ordered);
  assert.equal(r.liens.length, 1);
  assert.equal(r.liens[0].block_number, 100);
  assert.deepEqual(r.duplicates, [note(5)]);
});
test("adversarial: two different blocks at one height are a conflict, never an ordering", () => {
  const x = rm("pledge", 100, 1, { note: 1 }, "0x" + "11".repeat(32)), y = rm("pledge", 100, 2, { note: 2 }, "0x" + "22".repeat(32));
  const r = orderRemarks([x, y]);
  assert.equal(r.ok, false);
  assert.match(r.error, /height 100/);
});
test("binding in force is block-dated: a later bind never rewrites the binding a note was pledged under", () => {
  const ord = orderRemarks([rm("bind", 100, 0), rm("bind", 200, 0, { remark: { evm_address: EVM_B } })]).ordered;
  assert.equal(bindingAt(ord, 99), null);
  assert.equal(bindingAt(ord, 100).evm_address, EVM_A);
  assert.equal(bindingAt(ord, 199).evm_address, EVM_A);
  assert.equal(bindingAt(ord, 200).evm_address, EVM_B);
  assert.equal(bindingAt(ord, 9_999).evm_address, EVM_B);
  assert.equal(bindingAt([], 5), null);
});

test("adversarial: a remark-shaped tail that overlaps the signature region is not read as a call", () => {
  const tail = encodeRemarkCall(bindPayload(), 7); // 00 07 <len> payload
  const body = Buffer.alloc(150, 0x11);
  Buffer.from([0x84, 0x00]).copy(body, 0);
  Buffer.from(ALICE_ID.slice(2), "hex").copy(body, 2);
  body[34] = 1; // sr25519, so the signature is bytes 35..98 and the call may start at 103 at the earliest
  tail.copy(body, body.length - tail.length);
  assert.ok(body.length - tail.length < 35 + 64 + 4);
  const len = Buffer.from([(150 << 2 | 1) & 0xff, (150 << 2 | 1) >> 8]);
  const r = readClaimExtrinsic(Buffer.concat([len, body]));
  assert.equal(r.ok, false);
});
