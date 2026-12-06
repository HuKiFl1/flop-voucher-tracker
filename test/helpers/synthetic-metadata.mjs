// A tiny made-up runtime metadata (V14) with System, Assets, Holder and Ledger
// events shaped like FLOP Testnet's, the storage items and extrinsic format the
// tracker's decoders assume (0.13.0: checked by runtime-schema.mjs against the
// metadata the runtime executes), plus an encoder for event records. Test only:
// lets the tests run with no network. Real metadata is exercised by the live
// fixture tests.
//
// opts.schema changes the storage / extrinsic shapes, to build runtimes whose
// layout no longer matches the decoders:
//   wideAccountInfo   AccountInfo gets an extra trailing field
//   accountHashers    hashers of Assets::Account (default Blake2_128Concat x2)
//   remarkIndex       call index of System::remark_with_event (default 7)
//   extrinsicVersion  (default 4)
//   drop              ["Pallet::Item", ...] storage items left out
import { Buffer } from "node:buffer";
import { encodeCompact } from "../../src/trie.mjs";

const str = (s) => { const b = Buffer.from(s, "utf8"); return Buffer.concat([encodeCompact(b.length), b]); };
const vec = (items) => Buffer.concat([encodeCompact(items.length), ...items]);
const opt = (x) => (x == null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), x]));
const u8 = (n) => Buffer.from([n]);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const field = (name, type, typeName = null) => Buffer.concat([opt(name == null ? null : str(name)), encodeCompact(type), opt(typeName == null ? null : str(typeName)), vec([])]);
const variant = (name, index, fields) => Buffer.concat([str(name), vec(fields.map(([n, t]) => field(n, t))), u8(index), vec([])]);

// Type ids.
export const T = { u8: 0, u32: 1, u64: 2, u128: 3, bool: 4, a32: 5, AccountId32: 6, H256: 7, Phase: 8, SystemEvent: 9, LedgerEvent: 10, Terminal: 11, AssetsEvent: 12, HoldReason: 13, HolderEvent: 14, RuntimeEvent: 15, VecH256: 16, EventRecord: 17, VecEventRecord: 18, BitSeq: 19,
  str: 20, CompactU32: 21, Cow: 22, LRUInfo: 23, ExtraFlags: 24, AccountData: 25, AccountInfo: 26, AssetStatus: 27, AssetDetails: 28,
  AccountStatus: 29, ExistenceReason: 30, Unit: 31, AssetAccount: 32, PairH256Acc: 33, EarningSource: 34, ConversionMode: 35, Descriptor: 36,
  EarningEvent: 37, Earning: 38, Credit: 39, VecU8: 40, CompactUnit: 41, a20: 42, MultiAddress: 43, a64: 44, a65: 45, MultiSignature: 46,
  SystemCall: 47, RuntimeCall: 48, Extra: 49, UncheckedExtrinsic: 50 };

/** Event layouts: pallet -> { event: [index, [[field, type], ...]] }. Indices follow the live runtime where it matters. */
export function eventLayout({ ledgerIssuedIndex = 6, withBitSeq = false, drop = [] } = {}) {
  const L = {
    System: { index: 0, events: { ExtrinsicSuccess: [0, [["weight", T.u64]]], NewAccount: [3, [["account", T.AccountId32]]], Remarked: [5, [["sender", T.AccountId32], ["hash", T.H256]]], ...(withBitSeq ? { Odd: [9, [["bits", T.BitSeq]]] } : {}) } },
    Assets: { index: 150, events: {
      Issued: [1, [["asset_id", T.H256], ["owner", T.AccountId32], ["amount", T.u128]]],
      Transferred: [2, [["asset_id", T.H256], ["from", T.AccountId32], ["to", T.AccountId32], ["amount", T.u128]]],
      Burned: [3, [["asset_id", T.H256], ["owner", T.AccountId32], ["balance", T.u128]]],
      Touched: [22, [["asset_id", T.H256], ["who", T.AccountId32], ["depositor", T.AccountId32]]],
      Deposited: [24, [["asset_id", T.H256], ["who", T.AccountId32], ["amount", T.u128]]],
      Withdrawn: [25, [["asset_id", T.H256], ["who", T.AccountId32], ["amount", T.u128]]],
      Mystery: [40, [["asset_id", T.H256], ["who", T.AccountId32], ["amount", T.u128]]],
    } },
    Holder: { index: 151, events: {
      Held: [0, [["who", T.AccountId32], ["asset_id", T.H256], ["reason", T.HoldReason], ["amount", T.u128]]],
      Released: [1, [["who", T.AccountId32], ["asset_id", T.H256], ["reason", T.HoldReason], ["amount", T.u128]]],
      Burned: [2, [["who", T.AccountId32], ["asset_id", T.H256], ["reason", T.HoldReason], ["amount", T.u128]]],
    } },
    Ledger: { index: 152, events: {
      Defined: [0, [["instrument", T.H256]]],
      Credited: [1, [["instrument", T.H256], ["beneficiary", T.AccountId32], ["units", T.u128], ["replay_key", T.H256]]],
      Transferred: [2, [["instrument", T.H256], ["from", T.AccountId32], ["to", T.AccountId32], ["units", T.u128]]],
      Reserved: [3, [["hold", T.H256], ["units", T.u128]]],
      Increased: [4, [["hold", T.H256], ["additional", T.u128]]],
      Exited: [5, [["hold", T.H256], ["terminal", T.Terminal], ["units", T.u128]]],
      Issued: [ledgerIssuedIndex, [["instrument", T.H256], ["beneficiary", T.AccountId32], ["units", T.u128]]],
    } },
  };
  for (const d of drop) { const [p, e] = d.split("."); delete L[p].events[e]; }
  return L;
}

/** V14 metadata bytes for the layout. */
export function syntheticMetadata(opts = {}) {
  const L = eventLayout(opts);
  const sc = opts.schema ?? {};
  const ty = (id, path, def) => Buffer.concat([encodeCompact(id), vec(path.map(str)), vec([]), def, vec([])]);
  const tyP = (id, path, params, def) => Buffer.concat([encodeCompact(id), vec(path.map(str)), vec(params.map(([n, t]) => Buffer.concat([str(n), opt(encodeCompact(t))]))), def, vec([])]);
  const prim = (p) => Buffer.from([5, p]);
  const comp = (fields) => Buffer.concat([u8(0), vec(fields.map(([n, t]) => field(n, t)))]);
  const vari = (vs) => Buffer.concat([u8(1), vec(vs.map(([n, i, f]) => variant(n, i, f)))]);
  const evVariants = (p) => Object.entries(L[p].events).map(([n, [i, f]]) => [n, i, f]);
  const types = [
    ty(T.u8, [], prim(3)), ty(T.u32, [], prim(5)), ty(T.u64, [], prim(6)), ty(T.u128, [], prim(7)), ty(T.bool, [], prim(0)),
    ty(T.a32, [], Buffer.concat([u8(3), u32(32), encodeCompact(T.u8)])),
    ty(T.AccountId32, ["sp_core", "crypto", "AccountId32"], comp([[null, T.a32]])),
    ty(T.H256, ["primitive_types", "H256"], comp([[null, T.a32]])),
    ty(T.Phase, ["frame_system", "Phase"], vari([["ApplyExtrinsic", 0, [[null, T.u32]]], ["Finalization", 1, []], ["Initialization", 2, []]])),
    ty(T.SystemEvent, ["frame_system", "pallet", "Event"], vari(evVariants("System"))),
    ty(T.LedgerEvent, ["pallet_ledger", "pallet", "Event"], vari(evVariants("Ledger"))),
    ty(T.Terminal, ["pallet_ledger", "Terminal"], vari([["Open", 0, []], ["Paid", 1, []], ["Refunded", 2, []]])),
    ty(T.AssetsEvent, ["pallet_assets", "pallet", "Event"], vari(evVariants("Assets"))),
    ty(T.HoldReason, ["RuntimeHoldReason"], vari([["Escrow", 0, []]])),
    ty(T.HolderEvent, ["pallet_assets_holder", "pallet", "Event"], vari(evVariants("Holder"))),
    ty(T.RuntimeEvent, ["runtime", "RuntimeEvent"], vari(Object.entries(L).map(([p, v]) => [p, v.index, [[null, { System: T.SystemEvent, Assets: T.AssetsEvent, Holder: T.HolderEvent, Ledger: T.LedgerEvent }[p]]]]))),
    ty(T.VecH256, [], Buffer.concat([u8(2), encodeCompact(T.H256)])),
    ty(T.EventRecord, ["frame_system", "EventRecord"], comp([["phase", T.Phase], ["event", T.RuntimeEvent], ["topics", T.VecH256]])),
    ty(T.VecEventRecord, [], Buffer.concat([u8(2), encodeCompact(T.EventRecord)])),
    ty(T.BitSeq, [], Buffer.concat([u8(7), encodeCompact(T.u8), encodeCompact(T.u8)])),
    ty(T.str, [], prim(2)),
    ty(T.CompactU32, [], Buffer.concat([u8(6), encodeCompact(T.u32)])),
    ty(T.Cow, ["Cow"], comp([[null, T.str]])),
    ty(T.LRUInfo, ["frame_system", "LastRuntimeUpgradeInfo"], comp([["spec_version", T.CompactU32], ["spec_name", T.Cow]])),
    ty(T.ExtraFlags, ["pallet_balances", "ExtraFlags"], comp([[null, T.u128]])),
    ty(T.AccountData, ["pallet_balances", "AccountData"], comp([["free", T.u128], ["reserved", T.u128], ["frozen", T.u128], ["flags", T.ExtraFlags]])),
    ty(T.AccountInfo, ["frame_system", "AccountInfo"], comp([["nonce", T.u32], ["consumers", T.u32], ["providers", T.u32], ["sufficients", T.u32], ["data", T.AccountData], ...(sc.wideAccountInfo ? [["extra", T.u32]] : [])])),
    ty(T.AssetStatus, ["pallet_assets", "AssetStatus"], vari([["Live", 0, []], ["Frozen", 1, []], ["Destroying", 2, []]])),
    ty(T.AssetDetails, ["pallet_assets", "AssetDetails"], comp([["owner", T.AccountId32], ["issuer", T.AccountId32], ["admin", T.AccountId32], ["freezer", T.AccountId32], ["supply", T.u128], ["deposit", T.u128], ["min_balance", T.u128], ["is_sufficient", T.bool], ["accounts", T.u32], ["sufficients", T.u32], ["approvals", T.u32], ["status", T.AssetStatus]])),
    ty(T.AccountStatus, ["pallet_assets", "AccountStatus"], vari([["Liquid", 0, []], ["Frozen", 1, []], ["Blocked", 2, []]])),
    ty(T.ExistenceReason, ["pallet_assets", "ExistenceReason"], vari([["Consumer", 0, []], ["Sufficient", 1, []], ["DepositHeld", 2, [[null, T.u128]]], ["DepositRefunded", 3, []], ["DepositFrom", 4, [[null, T.AccountId32], [null, T.u128]]]])),
    ty(T.Unit, [], Buffer.concat([u8(4), vec([])])),
    ty(T.AssetAccount, ["pallet_assets", "AssetAccount"], comp([["balance", T.u128], ["status", T.AccountStatus], ["reason", T.ExistenceReason], ["extra", T.Unit]])),
    ty(T.PairH256Acc, [], Buffer.concat([u8(4), vec([encodeCompact(T.H256), encodeCompact(T.AccountId32)])])),
    ty(T.EarningSource, ["EarningSource"], vari([["Agent", 0, []], ["MinerBlockReward", 1, []], ["MinerInferenceFee", 2, []]])),
    ty(T.ConversionMode, ["ConversionMode"], vari([["Fixed", 0, []], ["Floating", 1, []]])),
    ty(T.Descriptor, ["pallet_ledger", "Descriptor"], comp([["genesis", T.H256], ["network", T.H256], ["environment", T.H256], ["campaign", T.H256], ["policy", T.H256], ["revision", T.u32], ["source", T.EarningSource], ["conversion_mode", T.ConversionMode], ["conversion_rule", T.H256], ["conversion_version", T.u32], ["atomic_unit", T.H256], ["minimum_balance", T.u128], ["unlock_terms", T.H256], ["unlock_version", T.u32]])),
    ty(T.EarningEvent, ["EarningEvent"], comp([["chain", T.H256], ["block", T.H256], ["index", T.u32]])),
    ty(T.Earning, ["Earning"], comp([["event", T.EarningEvent], ["leg", T.EarningSource], ["instrument", T.H256], ["beneficiary", T.AccountId32], ["units", T.u128]])),
    ty(T.Credit, ["pallet_ledger", "Credit"], comp([["receipt", T.H256], ["earning", T.Earning]])),
    ty(T.VecU8, [], Buffer.concat([u8(2), encodeCompact(T.u8)])),
    ty(T.CompactUnit, [], Buffer.concat([u8(6), encodeCompact(T.Unit)])),
    ty(T.a20, [], Buffer.concat([u8(3), u32(20), encodeCompact(T.u8)])),
    ty(T.MultiAddress, ["sp_runtime", "multiaddress", "MultiAddress"], vari([["Id", 0, [[null, T.AccountId32]]], ["Index", 1, [[null, T.CompactUnit]]], ["Raw", 2, [[null, T.VecU8]]], ["Address32", 3, [[null, T.a32]]], ["Address20", 4, [[null, T.a20]]]])),
    ty(T.a64, [], Buffer.concat([u8(3), u32(64), encodeCompact(T.u8)])),
    ty(T.a65, [], Buffer.concat([u8(3), u32(65), encodeCompact(T.u8)])),
    ty(T.MultiSignature, ["sp_runtime", "MultiSignature"], vari([["Ed25519", 0, [[null, T.a64]]], ["Sr25519", 1, [[null, T.a64]]], ["Ecdsa", 2, [[null, T.a65]]]])),
    ty(T.SystemCall, ["frame_system", "pallet", "Call"], vari([["remark", 0, [["remark", T.VecU8]]], ["remark_with_event", sc.remarkIndex ?? 7, [["remark", T.VecU8]]]])),
    ty(T.RuntimeCall, ["runtime", "RuntimeCall"], vari([["System", 0, [[null, T.SystemCall]]]])),
    ty(T.Extra, [], Buffer.concat([u8(4), vec([])])),
    tyP(T.UncheckedExtrinsic, ["sp_runtime", "generic", "unchecked_extrinsic", "UncheckedExtrinsic"], [["Address", T.MultiAddress], ["Call", T.RuntimeCall], ["Signature", T.MultiSignature], ["Extra", T.Extra]], comp([[null, T.VecU8]])),
  ];
  const pallet = (name, index, storage, eventType, callType = null) => Buffer.concat([
    str(name),
    opt(storage),
    opt(callType == null ? null : encodeCompact(callType)),
    opt(eventType == null ? null : encodeCompact(eventType)),
    vec([]), // constants
    opt(null), // error
    u8(index),
  ]);
  const H = { Blake2_128Concat: 2, Twox64Concat: 5, Identity: 6, Blake2_256: 1 };
  const drop = new Set(sc.drop ?? []);
  const plain = (name, t) => Buffer.concat([str(name), u8(0), u8(0), encodeCompact(t), vec([]), vec([])]);
  const map = (name, hashers, k, v) => Buffer.concat([str(name), u8(0), u8(1), vec(hashers.map((h) => u8(H[h]))), encodeCompact(k), encodeCompact(v), vec([]), vec([])]);
  const storage = (prefix, items) => Buffer.concat([str(prefix), vec(items.filter(([n]) => !drop.has(`${prefix}::${n}`)).map(([, b]) => b))]);
  const systemStorage = storage("System", [
    ["Account", map("Account", ["Blake2_128Concat"], T.AccountId32, T.AccountInfo)],
    ["Events", Buffer.concat([str("Events"), u8(1), u8(0), encodeCompact(T.VecEventRecord), vec([]), vec([])])],
    ["EventCount", plain("EventCount", T.u32)],
    ["LastRuntimeUpgrade", Buffer.concat([str("LastRuntimeUpgrade"), u8(0), u8(0), encodeCompact(T.LRUInfo), vec([]), vec([])])],
  ]);
  const pallets = [
    pallet("System", 0, systemStorage, T.SystemEvent, T.SystemCall),
    pallet("Timestamp", 3, storage("Timestamp", [["Now", plain("Now", T.u64)]]), null),
    pallet("Assets", 150, storage("Assets", [
      ["Asset", map("Asset", ["Blake2_128Concat"], T.H256, T.AssetDetails)],
      ["Account", map("Account", sc.accountHashers ?? ["Blake2_128Concat", "Blake2_128Concat"], T.PairH256Acc, T.AssetAccount)],
    ]), T.AssetsEvent),
    pallet("Holder", 151, storage("Holder", [["BalancesOnHold", map("BalancesOnHold", ["Blake2_128Concat", "Blake2_128Concat"], T.PairH256Acc, T.u128)]]), T.HolderEvent),
    pallet("Ledger", 152, storage("Ledger", [
      ["Instruments", map("Instruments", ["Blake2_128Concat"], T.H256, T.Descriptor)],
      ["CounterForInstruments", plain("CounterForInstruments", T.u32)],
      ["Credits", map("Credits", ["Blake2_128Concat"], T.H256, T.Credit)],
      ["CounterForCredits", plain("CounterForCredits", T.u32)],
    ]), T.LedgerEvent),
  ];
  return Buffer.concat([Buffer.from("meta", "latin1"), u8(14), vec(types), vec(pallets), encodeCompact(T.UncheckedExtrinsic), u8(sc.extrinsicVersion ?? 4), vec([]), encodeCompact(0)]);
}

const u128le = (v) => { const b = Buffer.alloc(16); let x = BigInt(v); for (let i = 0; i < 16; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
function encodeField(t, v) {
  switch (t) {
    case T.u32: return u32(v);
    case T.u64: { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; }
    case T.u128: return u128le(v);
    case T.AccountId32: case T.H256: return Buffer.from(String(v).slice(2), "hex");
    case T.Terminal: return u8({ Open: 0, Paid: 1, Refunded: 2 }[v]);
    case T.HoldReason: return u8(0);
    case T.BitSeq: return Buffer.from([0]);
    default: throw new Error(`no encoder for type ${t}`);
  }
}

/**
 * Encodes Vec<EventRecord>. Each event: { pallet, event, fields: {name: value}, phase?: number | "Finalization" | "Initialization" }.
 */
export function encodeEvents(list, opts = {}) {
  const L = eventLayout(opts);
  return Buffer.concat([encodeCompact(list.length), ...list.map((e) => {
    const p = L[e.pallet]; const [idx, fields] = p.events[e.event];
    const phase = typeof e.phase === "string" ? u8({ Finalization: 1, Initialization: 2 }[e.phase]) : Buffer.concat([u8(0), u32(e.phase ?? 0)]);
    return Buffer.concat([phase, u8(p.index), u8(idx), ...fields.map(([n, t]) => encodeField(t, e.fields?.[n] ?? (t === T.u64 ? 0 : t === T.Terminal ? "Paid" : null))), encodeCompact(0)]);
  })]);
}
