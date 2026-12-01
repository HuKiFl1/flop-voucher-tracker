// Voucher storage layout on FLOP Testnet, and the checks that turn a set of
// proven storage values into a voucher total for one account.
//
// What the runtime stores (metadata V14, spec 1014042, read 1 Dec 2026):
//   Ledger::Instruments(H256 id) -> Descriptor     one per earning leg
//   Ledger::CounterForInstruments -> u32           how many instruments exist
//   Assets::Asset(H256 id)        -> AssetDetails  supply and holder count, same id
//   Assets::Account(id, account)  -> AssetAccount  the account's voucher balance
//   Holder::BalancesOnHold(id, account) -> u128    vouchers on hold (escrow)
//   Ledger::Credits(H256 id)      -> Credit        a pending credit, keyed per receipt
//   Ledger::CounterForCredits     -> u32           how many pending credits exist
//
// The 0.7.0 note said voucher credits are stored only per receipt. That was
// incomplete: settled credits are minted into the Assets pallet under the
// instrument id, so Assets::Account(instrument, account) is the account's
// running voucher balance and one storage proof of it is the whole answer.
// Ledger::Credits holds pending per-receipt credits; at the blocks checked for
// this release it was empty (counter absent = 0).
//
// Pure functions only: no network, no keys. chain-proof.mjs registers these
// item kinds and calls voucherChecks() from its verifier.
import { Buffer } from "node:buffer";
import { blake2_128Concat, twox128, fromHex, toHex } from "./hashing.mjs";
import { ProofError } from "./trie.mjs";

export const VOUCHER_CITATION_SCHEMA = "flop-voucher-tracker/voucher-citation@1";
export const VOUCHER_DECIMALS = 18;
export const MAX_RECEIPTS = 64;
export const MAX_INSTRUMENTS = 8;

/** Earning legs, in the runtime's EarningSource order. */
export const LEGS = ["agent", "miner_block_reward", "miner_inference_fee"];
const LEG_RUNTIME = ["Agent", "MinerBlockReward", "MinerInferenceFee"];

const H256_RE = /^0x[0-9a-f]{64}$/;
const cat = (...b) => Buffer.concat(b.map((x) => Buffer.from(x)));
const P = {
  ledgerInstruments: cat(twox128("Ledger"), twox128("Instruments")),
  ledgerInstrumentCount: cat(twox128("Ledger"), twox128("CounterForInstruments")),
  ledgerCredits: cat(twox128("Ledger"), twox128("Credits")),
  ledgerCreditCount: cat(twox128("Ledger"), twox128("CounterForCredits")),
  assetsAsset: cat(twox128("Assets"), twox128("Asset")),
  assetsAccount: cat(twox128("Assets"), twox128("Account")),
  holderOnHold: cat(twox128("Holder"), twox128("BalancesOnHold")),
};
export const PREFIXES = Object.fromEntries(Object.entries(P).map(([k, v]) => [k, toHex(v)]));

function h256(x, what) {
  const s = String(x ?? "").toLowerCase();
  if (!H256_RE.test(s)) throw new TypeError(`${what} must be a 0x 32-byte hash`);
  return fromHex(s);
}
const b2c = (b) => blake2_128Concat(b);

export const keys = {
  instrumentCount: () => PREFIXES.ledgerInstrumentCount,
  creditCount: () => PREFIXES.ledgerCreditCount,
  instrument: (id) => toHex(cat(P.ledgerInstruments, b2c(h256(id, "instrument")))),
  asset: (id) => toHex(cat(P.assetsAsset, b2c(h256(id, "instrument")))),
  account: (id, acct) => toHex(cat(P.assetsAccount, b2c(h256(id, "instrument")), b2c(h256(acct, "account_id")))),
  onHold: (id, acct) => toHex(cat(P.holderOnHold, b2c(h256(id, "instrument")), b2c(h256(acct, "account_id")))),
  credit: (id) => toHex(cat(P.ledgerCredits, b2c(h256(id, "credit_id")))),
};

/** The 32-byte id at the end of a Blake2_128Concat(H256) map key, e.g. from state_getKeysPaged. */
export function idFromSingleMapKey(prefixHex, key) {
  const k = String(key).toLowerCase();
  if (!k.startsWith(prefixHex) || k.length !== prefixHex.length + 32 + 64) return null;
  return "0x" + k.slice(-64);
}

/* -------------------------------- decoders ------------------------------- */
const u128 = (b, o) => (b.readBigUInt64LE(o + 8) << 64n) | b.readBigUInt64LE(o);
const hx = (b, o, n = 32) => "0x" + b.subarray(o, o + n).toString("hex");
function exact(buf, n, what) {
  if (buf.length !== n) throw new ProofError(`${what} must be ${n} bytes, got ${buf.length}`, "bad_value");
}
export function formatVouchers(v) {
  const s = BigInt(v).toString().padStart(VOUCHER_DECIMALS + 1, "0");
  const int = s.slice(0, -VOUCHER_DECIMALS);
  const frac = s.slice(-VOUCHER_DECIMALS).replace(/0+$/, "");
  return frac ? `${int}.${frac}` : int;
}
function legAt(buf, o, what) {
  const i = buf[o];
  if (i >= LEGS.length) throw new ProofError(`${what}: unknown EarningSource ${i}`, "bad_value");
  return LEGS[i];
}

export function decodeU32(buf) { exact(buf, 4, "counter"); return { count: buf.readUInt32LE(0) }; }

/** Ledger Descriptor: 5 x H256, revision u32, source u8, conversion_mode u8, H256, u32, H256, u128, H256, u32 = 286 bytes. */
export function decodeDescriptor(buf) {
  exact(buf, 286, "Ledger Descriptor");
  const mode = buf[165];
  if (mode > 1) throw new ProofError(`Descriptor: unknown ConversionMode ${mode}`, "bad_value");
  return {
    genesis: hx(buf, 0), network: hx(buf, 32), environment: hx(buf, 64), campaign: hx(buf, 96), policy: hx(buf, 128),
    revision: buf.readUInt32LE(160), leg: legAt(buf, 164, "Descriptor"), source: LEG_RUNTIME[buf[164]],
    conversion_mode: mode === 0 ? "Fixed" : "Floating",
    atomic_unit: hx(buf, 202), minimum_balance: u128(buf, 234).toString(),
  };
}

/** pallet_assets AssetDetails<u128, AccountId32, u128>: 4 x AccountId, 3 x u128, bool, 3 x u32, status u8 = 190 bytes. */
export function decodeAssetDetails(buf) {
  exact(buf, 190, "AssetDetails");
  const status = ["Live", "Frozen", "Destroying"][buf[189]];
  if (!status) throw new ProofError(`AssetDetails: unknown status ${buf[189]}`, "bad_value");
  if (buf[176] > 1) throw new ProofError("AssetDetails: bad bool", "bad_value");
  const supply = u128(buf, 128);
  return {
    owner: hx(buf, 0), supply: supply.toString(), supply_vouchers: formatVouchers(supply),
    min_balance: u128(buf, 160).toString(), is_sufficient: buf[176] === 1,
    accounts: buf.readUInt32LE(177), sufficients: buf.readUInt32LE(181), approvals: buf.readUInt32LE(185), status,
  };
}

/** pallet_assets AssetAccount: balance u128, status u8, ExistenceReason enum, extra (). Exact length. */
export function decodeAssetAccount(buf) {
  if (buf.length < 18) throw new ProofError(`AssetAccount too short (${buf.length} bytes)`, "bad_value");
  const balance = u128(buf, 0);
  const status = ["Liquid", "Frozen", "Blocked"][buf[16]];
  if (!status) throw new ProofError(`AssetAccount: unknown status ${buf[16]}`, "bad_value");
  const r = buf[17];
  const reasons = { 0: ["Consumer", 18], 1: ["Sufficient", 18], 2: ["DepositHeld", 34], 3: ["DepositRefunded", 18], 4: ["DepositFrom", 66] };
  if (!reasons[r]) throw new ProofError(`AssetAccount: unknown ExistenceReason ${r}`, "bad_value");
  exact(buf, reasons[r][1], `AssetAccount (${reasons[r][0]})`);
  return { balance: balance.toString(), balance_vouchers: formatVouchers(balance), status, reason: reasons[r][0] };
}

export function decodeOnHold(buf) {
  exact(buf, 16, "BalancesOnHold");
  const v = u128(buf, 0);
  return { on_hold: v.toString(), on_hold_vouchers: formatVouchers(v) };
}

/** Ledger Credit: receipt H256, earning { event { chain, block, index u32 }, leg u8, instrument, beneficiary, units u128 } = 181 bytes. */
export function decodeCredit(buf) {
  exact(buf, 181, "Ledger Credit");
  const units = u128(buf, 165);
  return {
    receipt: hx(buf, 0),
    event: { chain: hx(buf, 32), block: hx(buf, 64), index: buf.readUInt32LE(96) },
    leg: legAt(buf, 100, "Credit"),
    instrument: hx(buf, 101), beneficiary: hx(buf, 133),
    units: units.toString(), units_vouchers: formatVouchers(units),
  };
}

/* ---------------------------- encoders (tests) --------------------------- */
// Used by the synthetic test chain; kept here so encoder and decoder sit side by side.
const le32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const le128 = (v) => { const b = Buffer.alloc(16); const x = BigInt(v); b.writeBigUInt64LE(x & ((1n << 64n) - 1n)); b.writeBigUInt64LE(x >> 64n, 8); return b; };
export const encode = {
  u32: (n) => le32(n),
  u128: (v) => le128(v),
  descriptor: ({ genesis, leg, revision = 1, mode = 1, fill = "11" }) => cat(
    fromHex(genesis), Buffer.alloc(128, Number.parseInt(fill, 16)), le32(revision), Buffer.from([LEGS.indexOf(leg), mode]),
    Buffer.alloc(32, 2), le32(1), Buffer.alloc(32, 3), le128(0), Buffer.alloc(32, 4), le32(1)),
  assetDetails: ({ owner, supply, accounts }) => cat(
    fromHex(owner), fromHex(owner), fromHex(owner), fromHex(owner), le128(supply), le128(0), le128(1),
    Buffer.from([1]), le32(accounts), le32(accounts), le32(0), Buffer.from([0])),
  assetAccount: ({ balance, status = 0, reason = 1 }) => cat(le128(balance), Buffer.from([status, reason])),
  credit: ({ receipt, chain, block, index, leg, instrument, beneficiary, units }) => cat(
    fromHex(receipt), fromHex(chain), fromHex(block), le32(index), Buffer.from([LEGS.indexOf(leg)]),
    fromHex(instrument), fromHex(beneficiary), le128(units)),
};

/* --------------------------------- kinds --------------------------------- */
// Each kind derives its key from item fields; the verifier never trusts a key from the citation.
export const VOUCHER_KINDS = {
  ledger_instrument_count: { key: () => keys.instrumentCount(), decode: decodeU32, storage: "Ledger::CounterForInstruments" },
  ledger_instrument: { key: (it) => keys.instrument(it.instrument), decode: decodeDescriptor, storage: "Ledger::Instruments" },
  assets_asset: { key: (it) => keys.asset(it.instrument), decode: decodeAssetDetails, storage: "Assets::Asset" },
  assets_account: { key: (it) => keys.account(it.instrument, it.account_id), decode: decodeAssetAccount, storage: "Assets::Account" },
  holder_on_hold: { key: (it) => keys.onHold(it.instrument, it.account_id), decode: decodeOnHold, storage: "Holder::BalancesOnHold" },
  ledger_credit_count: { key: () => keys.creditCount(), decode: decodeU32, storage: "Ledger::CounterForCredits" },
  ledger_credit: { key: (it) => keys.credit(it.credit_id), decode: decodeCredit, storage: "Ledger::Credits" },
};

/* ----------------------------- items and sums ---------------------------- */
/** The items a voucher citation proves, in a fixed order. */
export function voucherItems({ accountId, address, instruments, receipts = [] }) {
  const acct = toHex(h256(accountId, "account_id"));
  const ins = instruments.map((i) => toHex(h256(i, "instrument")));
  const items = [{ kind: "ledger_instrument_count" }];
  for (const instrument of ins) items.push({ kind: "ledger_instrument", instrument });
  for (const instrument of ins) items.push({ kind: "assets_asset", instrument });
  for (const instrument of ins) items.push({ kind: "assets_account", instrument, address, account_id: acct });
  for (const instrument of ins) items.push({ kind: "holder_on_hold", instrument, address, account_id: acct });
  items.push({ kind: "ledger_credit_count" });
  for (const credit_id of receipts) items.push({ kind: "ledger_credit", credit_id: toHex(h256(credit_id, "credit_id")) });
  return items.map((it) => ({ ...it, storage: VOUCHER_KINDS[it.kind].storage, key: VOUCHER_KINDS[it.kind].key(it) }));
}

/**
 * Recomputes the voucher answer from PROVEN items ({kind, found, decoded, ...}).
 * Returns { ok: true, vouchers } or { ok: false, check, error }. Deterministic,
 * so the prover and the verifier get byte-identical summaries.
 */
export function summarizeVouchers(items, { genesis }) {
  const bad = (check, error) => ({ ok: false, check, error });
  const accts = items.filter((i) => i.kind === "assets_account" || i.kind === "holder_on_hold");
  const accountIds = new Set(accts.map((i) => String(i.account_id).toLowerCase()));
  if (accountIds.size !== 1) return bad("one_account", "a voucher citation covers exactly one account");
  const accountId = [...accountIds][0];
  const address = accts[0].address;
  if (!accts.every((i) => i.address === address)) return bad("one_account", "items name different addresses");

  // Instruments: every listed one must be present, distinct legs, the right chain, and all of them listed.
  const countItem = items.filter((i) => i.kind === "ledger_instrument_count");
  if (countItem.length !== 1) return bad("instrument_count", "exactly one Ledger::CounterForInstruments item is required");
  const instrumentCount = countItem[0].found ? countItem[0].decoded.count : 0;
  const instruments = new Map();
  for (const i of items.filter((x) => x.kind === "ledger_instrument")) {
    if (!i.found) return bad("instrument_present", `instrument ${i.instrument} is not in Ledger::Instruments`);
    if (i.decoded.genesis !== genesis) return bad("instrument_chain", `instrument ${i.instrument} belongs to genesis ${i.decoded.genesis}`);
    if ([...instruments.values()].some((d) => d.leg === i.decoded.leg)) return bad("instrument_leg_distinct", `two instruments claim leg ${i.decoded.leg}`);
    instruments.set(i.instrument, i.decoded);
  }
  if (instruments.size === 0) return bad("instrument_present", "no instruments listed");
  if (instruments.size !== instrumentCount) return bad("instruments_complete", `the chain has ${instrumentCount} instruments, the citation lists ${instruments.size}`);

  // Per leg: asset, account balance and hold, each exactly once per instrument.
  const legs = {};
  for (const [instrument, d] of instruments) {
    const pick = (kind) => items.filter((x) => x.kind === kind && x.instrument === instrument);
    const [asset, acct, hold] = [pick("assets_asset"), pick("assets_account"), pick("holder_on_hold")];
    if (asset.length !== 1 || acct.length !== 1 || hold.length !== 1) return bad("leg_items", `instrument ${instrument} needs exactly one Asset, Account and BalancesOnHold item`);
    const balance = acct[0].found ? BigInt(acct[0].decoded.balance) : 0n;
    const onHold = hold[0].found ? BigInt(hold[0].decoded.on_hold) : 0n;
    legs[d.leg] = {
      instrument,
      balance: balance.toString(), balance_vouchers: formatVouchers(balance),
      balance_proof: acct[0].found ? "present" : "proven_absent",
      account_status: acct[0].found ? acct[0].decoded.status : null,
      on_hold: onHold.toString(), on_hold_vouchers: formatVouchers(onHold),
      network_supply: asset[0].found ? asset[0].decoded.supply : "0",
      network_supply_vouchers: asset[0].found ? asset[0].decoded.supply_vouchers : "0",
      network_holders: asset[0].found ? asset[0].decoded.accounts : 0,
    };
  }
  const extra = items.filter((x) => ["assets_asset", "assets_account", "holder_on_hold", "ledger_instrument"].includes(x.kind) && !instruments.has(x.instrument));
  if (extra.length) return bad("leg_items", `item for unlisted instrument ${extra[0].instrument}`);

  // Receipts (optional hints): each one must be this account's, on a proven instrument, and counted once.
  const ccount = items.filter((i) => i.kind === "ledger_credit_count");
  if (ccount.length !== 1) return bad("credit_count", "exactly one Ledger::CounterForCredits item is required");
  const creditsInState = ccount[0].found ? ccount[0].decoded.count : 0;
  const seenReceipt = new Set(), seenEvent = new Set();
  const byLeg = Object.fromEntries(LEGS.map((l) => [l, 0n]));
  const listed = [], absent = [];
  for (const c of items.filter((i) => i.kind === "ledger_credit")) {
    if (!c.found) { absent.push(c.credit_id); continue; }
    const d = c.decoded;
    if (d.beneficiary !== accountId) return bad("receipt_owner", `credit ${c.credit_id} pays ${d.beneficiary}, not this account`);
    const ins = instruments.get(d.instrument);
    if (!ins) return bad("receipt_instrument", `credit ${c.credit_id} names unknown instrument ${d.instrument}`);
    if (ins.leg !== d.leg) return bad("receipt_leg", `credit ${c.credit_id} says leg ${d.leg} but its instrument is ${ins.leg}`);
    const ev = `${d.event.chain}/${d.event.block}/${d.event.index}`;
    if (seenReceipt.has(d.receipt)) return bad("receipt_distinct", `receipt ${d.receipt} appears under two credit ids (would be counted twice)`);
    if (seenEvent.has(ev)) return bad("receipt_distinct", `earning event ${ev} appears twice (would be counted twice)`);
    seenReceipt.add(d.receipt); seenEvent.add(ev);
    byLeg[d.leg] += BigInt(d.units);
    listed.push({ credit_id: c.credit_id, receipt: d.receipt, leg: d.leg, units: d.units });
  }
  const pendingByLeg = Object.fromEntries(Object.entries(byLeg).filter(([l]) => legs[l]).map(([l, v]) => [l, { units: v.toString(), vouchers: formatVouchers(v) }]));
  const unlisted = Math.max(0, creditsInState - listed.length);
  const receipts = {
    listed: listed.length + absent.length,
    proven_present: listed.length,
    proven_absent: absent,
    pending_by_leg: pendingByLeg,
    credits_in_state: creditsInState,
    unlisted_credits_in_state: unlisted,
    complete: unlisted === 0,
    note: unlisted === 0
      ? (creditsInState === 0
        ? "Ledger::CounterForCredits is proven 0: no pending per-receipt credits exist at this block, so none can be missing."
        : "Every pending credit in state is listed and proven (the counter equals the listed present count).")
      : `${unlisted} pending credit(s) in state are not listed. They may belong to other accounts; the counter is chain-wide, so this citation cannot say whose they are.`,
    items: listed,
  };

  const agent = legs.agent ?? null;
  return {
    ok: true,
    vouchers: {
      address, account_id: accountId,
      agent_vouchers: agent ? agent.balance_vouchers : null,
      legs,
      instruments: { count: instrumentCount, listed: instruments.size, complete: true },
      receipts,
      completeness: {
        balance: "complete",
        balance_reason: "Assets::Account(instrument, account) is the runtime's own per-account voucher balance; it is proven (or proven absent, meaning 0) at the cited block, and the instrument set is proven complete against Ledger::CounterForInstruments.",
        receipts: receipts.complete ? "complete" : "partial",
        receipts_reason: receipts.note,
        not_covered: "Balances are a snapshot at one finalized block. Vouchers earned and then transferred away, and credits already folded into the balance, are not itemised: Ledger::Credits only holds pending credits.",
      },
    },
  };
}
