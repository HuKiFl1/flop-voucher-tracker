// What the tracker's fixed decoders and storage keys assume about the runtime,
// checked against metadata the runtime itself produced (0.13.0; see
// runtime-exec.mjs). A storage citation is only made when the executing code's
// own metadata says:
//   - each storage item the tracker reads exists under the expected pallet
//     prefix and item name (so twox128(prefix) ++ twox128(item) is its key
//     prefix), with the expected hashers and key types (so the map keys the
//     tracker derives are the runtime's keys), and
//   - the value type has exactly the layout the fixed decoder reads
//     (field order, field names, widths, variant indexes), and
//   - the extrinsic format the claim-remark reader assumes (v4,
//     MultiAddress::Id at variant 0, MultiSignature variants, System at pallet
//     index 0 with remark = 0 and remark_with_event = 7 taking Vec<u8>).
//
// The fingerprint is structural: type paths (Rust names) are ignored, field
// names, primitive widths, array lengths and variant names and indexes are not.
import { Buffer } from "node:buffer";
import { twox128, toHex } from "./hashing.mjs";

export const HASHERS = ["Blake2_128", "Blake2_256", "Blake2_128Concat", "Twox128", "Twox256", "Twox64Concat", "Identity"];

/** Structural fingerprint of type `id` (recursion bounded; a cycle is named, not followed). */
export function fingerprint(md, id, depth = 0, stack = []) {
  if (depth > 24) return "...";
  if (stack.includes(id)) return `#rec`;
  const t = md.types.get(id);
  if (!t) return `?${id}`;
  const d = t.def;
  const s = [...stack, id];
  const f = (x) => fingerprint(md, x, depth + 1, s);
  const fields = (fs) => fs.map((x) => (x.name ? `${x.name}:` : "") + f(x.type)).join(",");
  switch (d.kind) {
    case "primitive": return d.prim;
    case "compact": return `Compact<${f(d.type)}>`;
    case "sequence": return `Vec<${f(d.type)}>`;
    case "array": return `[${f(d.type)};${d.len}]`;
    case "tuple": return `(${d.types.map(f).join(",")})`;
    case "composite": return `{${fields(d.fields)}}`;
    case "variant": return `<${d.variants.map((v) => `${v.index}:${v.name}${v.fields.length ? `(${fields(v.fields)})` : ""}`).join("|")}>`;
    case "bitsequence": return "BitSeq";
    default: return d.kind;
  }
}

const A32 = "{[u8;32]}";
const ACCOUNT_INFO = "{nonce:u32,consumers:u32,providers:u32,sufficients:u32,data:{free:u128,reserved:u128,frozen:u128,flags:{u128}}}";
const SOURCE = "<0:Agent|1:MinerBlockReward|2:MinerInferenceFee>";
const DESCRIPTOR = `{genesis:${A32},network:${A32},environment:${A32},campaign:${A32},policy:${A32},revision:u32,source:${SOURCE},conversion_mode:<0:Fixed|1:Floating>,conversion_rule:${A32},conversion_version:u32,atomic_unit:${A32},minimum_balance:u128,unlock_terms:${A32},unlock_version:u32}`;
const CREDIT = `{receipt:${A32},earning:{event:{chain:${A32},block:${A32},index:u32},leg:${SOURCE},instrument:${A32},beneficiary:${A32},units:u128}}`;
const ASSET_DETAILS = `{owner:${A32},issuer:${A32},admin:${A32},freezer:${A32},supply:u128,deposit:u128,min_balance:u128,is_sufficient:bool,accounts:u32,sufficients:u32,approvals:u32,status:<0:Live|1:Frozen|2:Destroying>}`;
const ASSET_ACCOUNT = `{balance:u128,status:<0:Liquid|1:Frozen|2:Blocked>,reason:<0:Consumer|1:Sufficient|2:DepositHeld(u128)|3:DepositRefunded|4:DepositFrom(${A32},u128)>,extra:()}`;

/**
 * Storage items the tracker reads. value: the fingerprint the fixed decoder
 * assumes (null: decoded from the metadata itself, e.g. System::Events).
 * Checked against flop-testnet 1014042 and 1014047 metadata produced by the runtime.
 */
export const EXPECTED_STORAGE = Object.freeze([
  { pallet: "System", item: "Account", kind: "map", hashers: ["Blake2_128Concat"], key: A32, value: ACCOUNT_INFO, used_by: "prove_balance, window nonce" },
  { pallet: "System", item: "Events", kind: "plain", value: null, used_by: "events windows (decoded with the executed metadata)" },
  { pallet: "System", item: "EventCount", kind: "plain", value: "u32", used_by: "events windows" },
  { pallet: "System", item: "LastRuntimeUpgrade", kind: "plain", value: "{spec_version:Compact<u32>,spec_name:{str}}", used_by: "events windows, window runtime check" },
  { pallet: "Timestamp", item: "Now", kind: "plain", value: "u64", used_by: "prove_balance block time" },
  { pallet: "Assets", item: "Asset", kind: "map", hashers: ["Blake2_128Concat"], key: A32, value: ASSET_DETAILS, used_by: "prove_vouchers supply" },
  { pallet: "Assets", item: "Account", kind: "map", hashers: ["Blake2_128Concat", "Blake2_128Concat"], key: `(${A32},${A32})`, value: ASSET_ACCOUNT, used_by: "prove_vouchers, claim basis, windows" },
  { pallet: "Holder", item: "BalancesOnHold", kind: "map", hashers: ["Blake2_128Concat", "Blake2_128Concat"], key: `(${A32},${A32})`, value: "u128", used_by: "prove_vouchers holds" },
  { pallet: "Ledger", item: "Instruments", kind: "map", hashers: ["Blake2_128Concat"], key: A32, value: DESCRIPTOR, used_by: "prove_vouchers leg set, windows" },
  { pallet: "Ledger", item: "CounterForInstruments", kind: "plain", value: "u32", used_by: "prove_vouchers completeness" },
  { pallet: "Ledger", item: "Credits", kind: "map", hashers: ["Blake2_128Concat"], key: A32, value: CREDIT, used_by: "prove_vouchers receipts, windows" },
  { pallet: "Ledger", item: "CounterForCredits", kind: "plain", value: "u32", used_by: "prove_vouchers receipts" },
]);

/** What readClaimExtrinsic / extrinsicSigner assume about the extrinsic format. */
export const EXPECTED_EXTRINSIC = Object.freeze({
  version: 4,
  address_id_variant: { index: 0, name: "Id", field: A32 },
  signatures: [{ index: 0, name: "Ed25519", field: "[u8;64]" }, { index: 1, name: "Sr25519", field: "[u8;64]" }, { index: 2, name: "Ecdsa", field: "[u8;65]" }],
  system_pallet_index: 0,
  remark_calls: [{ index: 0, name: "remark", fields: "remark:Vec<u8>" }, { index: 7, name: "remark_with_event", fields: "remark:Vec<u8>" }],
});

/** twox128(prefix) ++ twox128(item), derived from the names in the metadata. */
export const storagePrefix = (prefix, item) => toHex(Buffer.concat([twox128(prefix), twox128(item)]));

/**
 * Checks parsed metadata (from the executed runtime) against the tracker's
 * decoders. Returns { ok, mismatches: [..], checked: n, prefixes: {"Pallet::Item": 0x..} }.
 * items: ["Pallet::Item", ...] to check (default: all of EXPECTED_STORAGE);
 * extrinsic: also check the extrinsic format (default true).
 */
export function checkRuntimeSchema(md, { items = null, extrinsic = true } = {}) {
  const mismatches = [];
  const prefixes = {};
  let checked = 0;
  const want = items ? new Set(items) : null;
  if (want) for (const n of want) if (!EXPECTED_STORAGE.some((e) => `${e.pallet}::${e.item}` === n)) throw new TypeError(`no expected layout for ${n}`);
  {
    for (const e of EXPECTED_STORAGE.filter((x) => !want || want.has(`${x.pallet}::${x.item}`))) {
      const name = `${e.pallet}::${e.item}`;
      checked++;
      const p = md.pallets.find((x) => x.storage?.prefix === e.pallet);
      const s = p?.storage?.entries.find((x) => x.name === e.item);
      if (!s) { mismatches.push(`${name}: not in the runtime's metadata`); continue; }
      if (s.type.kind !== e.kind) { mismatches.push(`${name}: ${s.type.kind}, expected ${e.kind}`); continue; }
      if (e.kind === "map") {
        const hs = s.type.hashers.map((h) => HASHERS[h] ?? `?${h}`);
        if (hs.join(",") !== e.hashers.join(",")) mismatches.push(`${name}: hashers ${hs.join(",")}, expected ${e.hashers.join(",")}`);
        const k = fingerprint(md, s.type.key);
        if (k !== e.key) mismatches.push(`${name}: key ${k}, expected ${e.key}`);
      }
      if (e.value != null) {
        const v = fingerprint(md, s.type.value);
        if (v !== e.value) mismatches.push(`${name}: value layout ${v}, expected ${e.value}`);
      }
      prefixes[name] = storagePrefix(p.storage.prefix, s.name);
    }
  }
  if (extrinsic) {
    checked++;
    const x = EXPECTED_EXTRINSIC;
    const ex = md.extrinsic;
    if (ex?.version !== x.version) mismatches.push(`extrinsic: version ${ex?.version}, expected ${x.version}`);
    const ut = md.types.get(ex?.type);
    const param = (n) => ut?.params.find((p) => p.name === n)?.type;
    const addr = md.types.get(param("Address"));
    const idv = addr?.def.kind === "variant" ? addr.def.variants.find((v) => v.index === x.address_id_variant.index) : null;
    if (!idv || idv.name !== x.address_id_variant.name || idv.fields.length !== 1 || fingerprint(md, idv.fields[0].type) !== x.address_id_variant.field) mismatches.push("extrinsic: Address variant 0 is not Id(AccountId32)");
    const sig = md.types.get(param("Signature"));
    for (const s of x.signatures) {
      const v = sig?.def.kind === "variant" ? sig.def.variants.find((y) => y.index === s.index) : null;
      if (!v || v.name !== s.name || v.fields.length !== 1 || fingerprint(md, v.fields[0].type) !== s.field) mismatches.push(`extrinsic: Signature variant ${s.index} is not ${s.name}(${s.field})`);
    }
    const sys = md.pallets.find((p) => p.name === "System");
    if (!sys || sys.index !== x.system_pallet_index) mismatches.push(`extrinsic: System is pallet index ${sys?.index}, expected ${x.system_pallet_index}`);
    const calls = md.types.get(sys?.calls);
    for (const c of x.remark_calls) {
      const v = calls?.def.kind === "variant" ? calls.def.variants.find((y) => y.index === c.index) : null;
      const fs = v ? v.fields.map((f) => `${f.name}:${fingerprint(md, f.type)}`).join(",") : null;
      if (!v || v.name !== c.name || fs !== c.fields) mismatches.push(`extrinsic: System call ${c.index} is ${v ? `${v.name}(${fs})` : "missing"}, expected ${c.name}(${c.fields})`);
    }
  }
  return { ok: mismatches.length === 0, mismatches, checked, prefixes };
}

/**
 * What each kind of citation decodes, i.e. which parts of the schema its
 * executing runtime must match.
 */
export const SCHEMA_USES = Object.freeze({
  balance: Object.freeze({ items: ["System::Account", "Timestamp::Now"], extrinsic: false }),
  vouchers: Object.freeze({ items: ["Timestamp::Now", "Ledger::Instruments", "Ledger::CounterForInstruments", "Ledger::Credits", "Ledger::CounterForCredits", "Assets::Asset", "Assets::Account", "Holder::BalancesOnHold"], extrinsic: false }),
  remark: Object.freeze({ items: [], extrinsic: true }),
  window: Object.freeze({ items: ["System::Account", "System::LastRuntimeUpgrade", "Ledger::Instruments", "Ledger::Credits", "Assets::Account", "Holder::BalancesOnHold"], extrinsic: true }),
  events: Object.freeze({ items: ["System::Account", "System::Events", "System::EventCount", "System::LastRuntimeUpgrade", "Ledger::Instruments", "Ledger::Credits", "Assets::Account", "Holder::BalancesOnHold"], extrinsic: true }),
});
