// A tiny made-up runtime metadata (V14) with System, Assets, Holder and Ledger
// events shaped like FLOP Testnet's, plus an encoder for event records. Test
// only: lets the events-mode tests run with no network. Real metadata is
// exercised by the live fixture test.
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
export const T = { u8: 0, u32: 1, u64: 2, u128: 3, bool: 4, a32: 5, AccountId32: 6, H256: 7, Phase: 8, SystemEvent: 9, LedgerEvent: 10, Terminal: 11, AssetsEvent: 12, HoldReason: 13, HolderEvent: 14, RuntimeEvent: 15, VecH256: 16, EventRecord: 17, VecEventRecord: 18, BitSeq: 19 };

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
  const ty = (id, path, def) => Buffer.concat([encodeCompact(id), vec(path.map(str)), vec([]), def, vec([])]);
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
  ];
  const pallet = (name, index, storage, eventType) => Buffer.concat([
    str(name),
    opt(storage),
    opt(null), // calls
    opt(eventType == null ? null : encodeCompact(eventType)),
    vec([]), // constants
    opt(null), // error
    u8(index),
  ]);
  const systemStorage = Buffer.concat([str("System"), vec([Buffer.concat([str("Events"), u8(1), u8(0), encodeCompact(T.VecEventRecord), vec([]), vec([])])])]);
  const pallets = [
    pallet("System", 0, systemStorage, T.SystemEvent),
    pallet("Assets", 150, null, T.AssetsEvent),
    pallet("Holder", 151, null, T.HolderEvent),
    pallet("Ledger", 152, null, T.LedgerEvent),
  ];
  return Buffer.concat([Buffer.from("meta", "latin1"), u8(14), vec(types), vec(pallets), encodeCompact(0), u8(4), vec([]), encodeCompact(0)]);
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
