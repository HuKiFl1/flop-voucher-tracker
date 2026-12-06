#!/usr/bin/env node
// flop-voucher-tracker check         <ss58,...>  — vouchers, balance, faucet refill, next step and sponsored sessions as JSON.
// flop-voucher-tracker alerts        <ss58,...>  — one alert pass (cron-friendly): prints refill status,
//   sends any new events to ALERT_OUTPUTS (default: console). State is kept in DATA_DIR, so
//   the first run only records a baseline and later runs report what changed.
// flop-voucher-tracker starter-slots [ss58,...]  — which miners advertise starter sessions right now.
// flop-voucher-tracker leaderboard   [ss58,...]  — public Agent-voucher leaderboard (opt-in addresses
//   plus wallets already visible on the explorer). Addresses are optional.
// flop-voucher-tracker ref           <ss58>      — emit a ?ref=<sponsor> first-session link (no network).
// flop-voucher-tracker referrals     <ss58>      — settled and pending referrals for a sponsor.
// flop-voucher-tracker sponsored     <ss58>      — counted sponsored sessions (agentwork.referral-settled/1; fail closed).
// flop-voucher-tracker prove       <ss58,...>   — on-chain balances with a storage proof at the finalized block (a citation).
// flop-voucher-tracker prove-vouchers <ss58> [--receipts <id,id>] — voucher balances per leg with a storage proof
//   at the finalized block (a voucher citation); optional pending receipts by Ledger::Credits id.
// flop-voucher-tracker prove-claim-basis <ss58> [--samples K] [--spacing M] [--remark block:index ...] [--rpc2 <https url>]
//   — claim basis: K finalized voucher samples (window minimum), optional proven FLOPCLAIM remarks (bind / pledge).
// flop-voucher-tracker prove-window <ss58> [--from N|0x..] [--to N|0x..] [--span N] [--every-block] [--events [--code-every-block]] [--link|--no-link] [--extrinsic block:index ...] [--rpc2 <https url>]
//   — window proof: proven absence across blocks (from, to] (Merkle range proofs at two or every state root, linked headers, nonce accounting;
//     --events adds a System::Events storage proof at every block, decoded with metadata pinned per spec version).
// flop-voucher-tracker claim-remark --action bind|pledge --evm 0x.. --evm-chain-id N --nonce N [--contract 0x..] [--note 0x..]
//   — build a FLOPCLAIM remark payload to submit yourself from your own wallet (no network, never signs).
// flop-voucher-tracker verify      <file|->     — check a citation: header hash + trie proof, then finality over RPC.
//   --offline skips the RPC; --rpc <https url> checks finality against another node.
//   Claim-basis and window citations also take --rpc2 <https url> (extra node) and --require-sources N (distinct nodes that must confirm).
//   Events window citations offline need --metadata <file> (raw, 0x hex, a state_getMetadata JSON reply, or .gz of any) hashing to the pin.
//   0.13.0: --code <file> re-executes a cited runtime offline (its own Metadata_metadata); --chain-spec <file> (or
//   FVT_CHAIN_SPEC) supplies a raw chain spec for a chain whose spec is not pinned (codeSubstitutes must be empty).
//   Exit codes: 0 valid, 1 invalid, 3 proof valid but finality unchecked / not yet finalized on that node / metadata unavailable.
// flop-voucher-tracker mcp [--serve]             — stdio MCP server (read-only, keyless).
// Read-only and keyless: never opens a session or spends FLOP.
import { createApp, defaultConfig } from "../server/app.mjs";
import { parseOutputs } from "./alerts.mjs";
import { presentCheckWallet } from "./check-wallet.mjs";
import { withProvenance, dataPathFor, provenanceFor } from "./provenance.mjs";
import { publicHttpsUrl } from "./claim-basis.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const usage = () => {
  console.log([
    "usage:",
    "  flop-voucher-tracker check <ss58>[,<ss58>...] [--others]",
    "  flop-voucher-tracker alerts <ss58>[,<ss58>...]",
    "  flop-voucher-tracker starter-slots [ss58][,<ss58>...] [--model <slug>] [--others]",
    "  flop-voucher-tracker leaderboard [ss58][,<ss58>...]",
    "  flop-voucher-tracker ref <ss58> [--origin <url>]",
    "  flop-voucher-tracker referrals <ss58> [--newcomer <ss58>]",
    "  flop-voucher-tracker sponsored <ss58>",
    "  flop-voucher-tracker prove <ss58>[,<ss58>...]",
    "  flop-voucher-tracker prove-vouchers <ss58> [--receipts <0xid,0xid...>]",
    "  flop-voucher-tracker prove-claim-basis <ss58> [--samples K] [--spacing M] [--remark <block:index>]... [--rpc2 <https url>]",
    "  flop-voucher-tracker prove-window <ss58> [--from <n|0x..>] [--to <n|0x..>] [--span N] [--every-block] [--events [--code-every-block]] [--link|--no-link] [--extrinsic <block:index>]... [--rpc2 <https url>]",
    "  flop-voucher-tracker claim-remark --action bind|pledge --evm <0x..> --evm-chain-id <n> --nonce <n> [--contract <0x..>] [--note <0x..>]",
    "  flop-voucher-tracker verify <citation.json|-> [--offline] [--code <file>]... [--metadata <file>] [--chain-spec <file>] [--rpc <https url>] [--rpc2 <https url>] [--require-sources <n>]",
    "  flop-voucher-tracker mcp [--serve]",
    "",
    "  --others  treat the addresses as not yours (skip the self-pay check between them)",
    "  ALERT_OUTPUTS=console,webhook=https://...,ntfy=https://ntfy.sh/<topic>",
    "  LEADERBOARD_ADDRESSES  optional extra opt-in list for the leaderboard",
    "  TRACKER_ORIGIN         public origin used by `ref` (default http://127.0.0.1:8787)",
    "  prove     storage proof of System::Account at the FINALIZED head (AlephBFT, reorg depth 0)",
    "  prove-vouchers  storage proof of the account's voucher balance under every Ledger instrument (instrument set proven complete)",
    "  prove-claim-basis  K voucher samples at K finalized blocks (sizing = window minimum) plus optional proven FLOPCLAIM remarks; read-only",
    "  prove-window  proven absence across a block window: range proofs of Ledger::Credits at two (or every) finalized state roots, linked headers, nonce-counted signed extrinsics; --events adds System::Events proofs at every block (credits that land and settle between samples); read-only",
    "  claim-remark  builds a FLOPCLAIM payload for you to submit yourself; no network, never signs",
    "  verify    exit 0 valid, 1 invalid, 3 retry: finality unchecked, not finalized on that node, metadata / runtime / chain spec unavailable",
    "  mcp       stdio MCP server (read-only). Prints help on a terminal; pass --serve to force stdio.",
  ].join("\n"));
}
if (!cmd || cmd === "-h" || cmd === "--help") { usage(); process.exit(cmd ? 0 : 2); }

if (cmd === "mcp") {
  const { startMcp } = await import("./mcp.mjs");
  const out = await startMcp({ argv: process.argv });
  // Help (or a terminal with no --serve) already printed and can exit.
  // Stdio serve must keep this process alive; exiting here would close the server.
  if (out.mode !== "serve") process.exit(0);
} else {
  const KNOWN = new Set(["alerts", "check", "starter-slots", "slots", "leaderboard", "ref", "referrals", "sponsored", "prove", "prove-vouchers", "prove-claim-basis", "prove-window", "claim-remark", "verify"]);
  const sub = KNOWN.has(cmd) ? (cmd === "slots" ? "starter-slots" : cmd) : "check";
  const args = sub === cmd || cmd === "slots" ? rest : [cmd, ...rest];

  function flag(name) {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : null;
  }
  // Flags that take a value; their values are never read as addresses.
  const VALUE_FLAGS = new Set(["--model", "--origin", "--newcomer", "--rpc", "--rpc2", "--receipts", "--samples", "--spacing", "--remark", "--require-sources", "--action", "--evm", "--evm-chain-id", "--nonce", "--contract", "--note", "--genesis", "--from", "--to", "--span", "--extrinsic", "--metadata", "--code", "--chain-spec"]);
  const multi = (name) => args.flatMap((a, i) => (a === name && args[i + 1] != null ? String(args[i + 1]).split(",") : [])).filter(Boolean);
  const positional = args.filter((a, i) => !a.startsWith("--") && !VALUE_FLAGS.has(args[i - 1]));
  const addresses = positional.join(",");
  if ((sub === "check" || sub === "alerts" || sub === "ref" || sub === "referrals" || sub === "sponsored" || sub === "prove" || sub === "prove-vouchers" || sub === "prove-claim-basis" || sub === "prove-window" || sub === "verify") && !addresses) { usage(); process.exit(2); }
  const intFlag = (name) => { const v = flag(name); if (v == null) return undefined; if (!/^\d+$/.test(v)) { console.log(JSON.stringify({ error: `${name} must be a whole number` })); process.exit(2); } return Number(v); };

  const base = defaultConfig();
  // 0.13.0: --chain-spec <raw chain spec file> (or FVT_CHAIN_SPEC) for a chain whose spec is not pinned;
  // a spec with codeSubstitutes is refused here (exit 1).
  if (flag("--chain-spec")) base.chainSpecFile = flag("--chain-spec");
  if (base.chainSpecFile) {
    try { (await import("./chain-spec.mjs")).registerChainSpec((await import("node:fs")).readFileSync(base.chainSpecFile), { source: "--chain-spec file" }); base.chainSpecFile = null; }
    catch (e) { console.log(JSON.stringify({ error: `--chain-spec: ${e.message}`, code: e.code ?? null })); process.exit(e.code === "code_substitute" ? 1 : 2); }
  }
  if (sub === "prove") {
    const app = createApp({ ...base, pollMs: 0 });
    try {
      const citation = await app.proveBalances(addresses);
      console.log(JSON.stringify(citation, null, 2));
    } catch (e) {
      console.log(JSON.stringify({ error: String(e?.message ?? e), proof: null }, null, 2));
      process.exit(/SS58|address/.test(String(e?.message)) ? 2 : 1);
    }
  } else if (sub === "prove-vouchers") {
    const app = createApp({ ...base, pollMs: 0 });
    try {
      const citation = await app.proveVouchers(addresses, { receipts: flag("--receipts") ?? "" });
      console.log(JSON.stringify(citation, null, 2));
    } catch (e) {
      console.log(JSON.stringify({ error: String(e?.message ?? e), proof: null }, null, 2));
      process.exit(/SS58|address|receipt/.test(String(e?.message)) ? 2 : 1);
    }
  } else if (sub === "prove-claim-basis") {
    const app = createApp({ ...base, pollMs: 0 });
    try {
      const citation = await app.proveClaimBasis(addresses, { samples: intFlag("--samples"), spacing: intFlag("--spacing"), remarks: multi("--remark"), rpcUrls: multi("--rpc2") });
      console.log(JSON.stringify(citation, null, 2));
    } catch (e) {
      console.log(JSON.stringify({ error: String(e?.message ?? e), proof: null }, null, 2));
      process.exit(/SS58|address|samples|spacing|remark hint|at most|rpc url|exactly one/.test(String(e?.message)) ? 2 : 1);
    }
  } else if (sub === "prove-window") {
    const app = createApp({ ...base, pollMs: 0 });
    const ref = (name) => { const v = flag(name); if (v == null) return null; if (/^0x[0-9a-fA-F]{64}$/.test(v)) return v.toLowerCase(); if (/^\d+$/.test(v)) return Number(v); console.log(JSON.stringify({ error: `${name} must be a block number or 0x block hash` })); process.exit(2); };
    try {
      const citation = await app.proveWindow(addresses, {
        from: ref("--from"), to: ref("--to"), span: intFlag("--span") ?? null, everyBlock: args.includes("--every-block"), events: args.includes("--events"), codeEveryBlock: args.includes("--code-every-block"),
        link: args.includes("--link") ? true : args.includes("--no-link") ? false : null,
        extrinsics: multi("--extrinsic"), rpcUrls: multi("--rpc2"),
      });
      console.log(JSON.stringify(citation, null, 2));
    } catch (e) {
      console.log(JSON.stringify({ error: String(e?.message ?? e), proof: null }, null, 2));
      process.exit(/SS58|address|span|window|every_block|events|link|hint|at most|rpc url|exactly one|block number|above the finalized/.test(String(e?.message)) ? 2 : 1);
    }
  } else if (sub === "claim-remark") {
    const app = createApp({ ...base, pollMs: 0 });
    try {
      const need = (n) => { const v = flag(n); if (v == null) throw new Error(`${n} is required`); return v; };
      const out = app.claimRemark({ action: need("--action"), evm_address: need("--evm"), evm_chain_id: need("--evm-chain-id"), nonce: need("--nonce"), contract: flag("--contract") ?? undefined, note_id: flag("--note") ?? undefined, genesis: flag("--genesis") ?? undefined });
      console.log(JSON.stringify(out, null, 2));
    } catch (e) {
      console.log(JSON.stringify({ error: String(e?.message ?? e) }, null, 2));
      process.exit(2);
    }
  } else if (sub === "verify") {
    const { readFileSync } = await import("node:fs");
    const path = positional[0];
    let citation;
    try { citation = JSON.parse(readFileSync(path === "-" ? 0 : path, "utf8")); }
    catch (e) { console.log(JSON.stringify({ valid: false, verdict: "invalid", error: `cannot read citation: ${e?.message ?? e}` }, null, 2)); process.exit(1); }
    const rpcUrl = flag("--rpc");
    if (rpcUrl) { const u = publicHttpsUrl(rpcUrl); if (!u.ok) { console.log(JSON.stringify({ error: `--rpc ${u.error}` })); process.exit(2); } }
    const rpcUrls = multi("--rpc2");
    for (const r of rpcUrls) { const u = publicHttpsUrl(r); if (!u.ok) { console.log(JSON.stringify({ error: `--rpc2 ${u.error}` })); process.exit(2); } }
    const requireSources = intFlag("--require-sources") ?? 1;
    const app = createApp({ ...base, pollMs: 0 });
    const mdFile = flag("--metadata");
    let metadata = [];
    if (mdFile) {
      try {
        let raw = readFileSync(mdFile);
        if (raw[0] === 0x1f && raw[1] === 0x8b) raw = (await import("node:zlib")).gunzipSync(raw);
        metadata = [/^\s*(\{|0x)/.test(raw.subarray(0, 8).toString("latin1")) ? raw.toString("utf8") : raw];
      }
      catch (e) { console.log(JSON.stringify({ error: `--metadata: ${e.message}` })); process.exit(2); }
    }
    // 0.13.0: --code <file> (repeatable): a :code blob (raw bytes, 0x hex, or a state_getStorage JSON reply)
    // to re-execute offline; it is only used if its blake2_256 is a proven executing :code hash.
    const code = [];
    for (const [i, a] of args.entries()) {
      if (a !== "--code" || args[i + 1] == null) continue;
      try {
        let raw = readFileSync(args[i + 1]);
        if (raw[0] === 0x1f && raw[1] === 0x8b) raw = (await import("node:zlib")).gunzipSync(raw);
        const head = raw.subarray(0, 8).toString("latin1");
        if (/^\s*\{/.test(head)) { const j = JSON.parse(raw.toString("utf8")); raw = Buffer.from(String(j.result ?? j).replace(/^0x/i, ""), "hex"); }
        else if (/^\s*0x/i.test(head)) raw = Buffer.from(raw.toString("utf8").trim().replace(/^0x/i, ""), "hex");
        code.push(raw);
      } catch (e) { console.log(JSON.stringify({ error: `--code: ${e.message}` })); process.exit(2); }
    }
    const out = await app.verify(citation, { offline: args.includes("--offline"), rpcUrl, rpcUrls, requireSources, metadata, code });
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.verdict === "valid" ? 0 : out.verdict === "invalid" ? 1 : 3);
  } else if (sub === "ref") {
    const { buildReferralLink } = await import("./referrals.mjs");
    const origin = flag("--origin") ?? base.trackerOrigin;
    const out = buildReferralLink({ origin, sponsor: addresses.split(",")[0] });
    // No network for `ref`: say so instead of reading a head.
    const provenance = { read_at: null, attempted_at: null, block_number: null, block_hash: null, state_root: null, block_time: null, head: null, source: "none", status: "not-read", cache_age_s: null, refresh_interval_s: null, rpc: null, error: null, data_path: dataPathFor("referral_link", { config: base }) };
    console.log(JSON.stringify(withProvenance(out, provenance), null, 2));
    process.exit(out.ok ? 0 : 2);
  } else if (sub === "referrals") {
    const app = createApp({ ...base, pollMs: 0 });
    const headRead = app.provenance();
    const body = await app.referrals(addresses, { newcomer: flag("--newcomer") ?? "" });
    console.log(JSON.stringify(withProvenance({
      readOnly: body.readOnly,
      sponsor: body.sponsor ?? null,
      link: body.link ?? null,
      windowMs: body.windowMs,
      minTransferFlop: body.minTransferFlop,
      claims: body.claims,
      bySponsor: body.bySponsor,
      pairs: body.pairs.map((r) => ({
        sponsor: r.sponsor, newcomer: r.newcomer, state: r.state, reason: r.reason,
        source: r.source, channel_id: r.channel_id ?? null, settle_tx: r.settle_tx ?? null,
        transfer: r.transfer ? { at: r.transfer.at, hash: r.transfer.hash, amountFlop: r.transfer.amountFlop } : null,
      })),
    }, await provenanceFor(app, "referrals", null, headRead)), null, 2));
  } else if (sub === "leaderboard") {
    const app = createApp({ ...base, pollMs: 0 });
    const headRead = app.provenance();
    const board = await app.leaderboard(addresses);
    console.log(JSON.stringify(withProvenance({
      network: board.network,
      coverage: board.coverage,
      movementWindow: board.movementWindow,
      warnings: board.warnings,
      rows: board.rows.map((r) => ({
        rank: r.rank, rankDelta: r.rankDelta, address: r.address, agentVouchers: r.agentVouchers,
        agentVouchersDelta: r.agentVouchersDelta, settledSessions: r.settledSessions,
        settledSessionsDelta: r.settledSessionsDelta, referralsSettled: r.referralsSettled,
        referralsSettledDelta: r.referralsSettledDelta, openSessions: r.openSessions,
        movement: r.movement, sources: r.sources, lastActivityAt: r.lastActivityAt,
      })),
    }, await provenanceFor(app, "leaderboard", board, headRead)), null, 2));
  } else if (sub === "alerts") {
    const app = createApp({ ...base, pollMs: 0, alertAddresses: addresses, alertOutputs: parseOutputs(process.env.ALERT_OUTPUTS ?? "console") });
    const headRead = app.provenance();
    const fresh = await app.checkAlerts(addresses);
    const feed = await app.alertsFeed(addresses, NaN);
    console.log(JSON.stringify(withProvenance({
      newEvents: fresh.map((e) => ({ type: e.type, address: e.address, title: e.title, delivered: e.delivery?.map((d) => ({ kind: d.kind, ok: d.ok })) })),
      wallets: feed.wallets.map((w) => ({ address: w.address, agentVouchers: w.agentVouchers, freeFlop: w.freeFlop, refill: { state: w.refill.state, label: w.refill.label, opensAt: w.refill.opensAt ? new Date(w.refill.opensAt).toISOString() : null, spend: w.refill.spend } })),
    }, await provenanceFor(app, "alerts", null, headRead)), null, 2));
  } else if (sub === "starter-slots") {
    const own = !args.includes("--others");
    const model = flag("--model");
    const app = createApp({ ...base, pollMs: 0 });
    const headRead = app.provenance();
    const body = await app.starterSlots(addresses, { model, own });
    console.log(JSON.stringify(withProvenance({
      summary: body.summary,
      notes: body.notes,
      slots: body.slots.map((s) => ({
        name: s.name, miner: s.miner, endpoint: s.endpoint, model: s.model, operator: s.operator,
        ready: s.ready, waiting: s.waiting, inProgress: s.inProgress,
        minEscrowFlop: s.minEscrowFlop, offerMinEscrowFlop: s.offerMinEscrowFlop,
        starterMaxFlop: s.starterMaxFlop, status: s.status,
        remainingCapacity: s.remainingCapacity, capacityPublished: s.capacityPublished,
        recommended: s.recommended, note: s.note,
      })),
      accounts: body.accounts,
    }, await provenanceFor(app, "starter_slots", null, headRead)), null, 2));
  } else if (sub === "sponsored") {
    const app = createApp({ ...base, pollMs: 0 });
    const headRead = app.provenance();
    const body = await app.sponsored(addresses.split(",")[0]);
    console.log(JSON.stringify(withProvenance({
      readOnly: body.readOnly,
      available: body.available,
      reason: body.reason,
      address: body.address ?? null,
      asSponsorCount: body.asSponsorCount,
      asNewcomerCount: body.asNewcomerCount,
      asSponsor: body.asSponsor,
      asNewcomer: body.asNewcomer,
      invalid: body.invalid,
    }, await provenanceFor(app, "sponsored_sessions", null, headRead)), null, 2));
  } else {
    const own = !args.includes("--others");
    const app = createApp({ ...base, pollMs: 0 });
    const headRead = app.provenance();
    const o = await app.overview(addresses, { own });
    const accounts = [];
    for (const a of o.vouchers.accounts) {
      const [feed, sponsored] = await Promise.all([
        app.alertsFeed(a.address, Number.NaN),
        app.sponsored(a.address),
      ]);
      const payload = presentCheckWallet({
        address: a.address,
        overview: o,
        refill: feed.wallets[0] ?? null,
        sponsored,
        generatedAt: o.generatedAt,
      });
      accounts.push({
        address: a.address,
        freeFlop: a.freeFlop,
        agentVouchers: a.agentVouchers,
        nudge: { kind: a.nudge.kind, message: a.nudge.message, maxFlop: a.nudge.maxFlop, miner: a.nudge.miner?.name },
        refill: payload.refill,
        nextStep: payload.nextStep,
        sponsored: {
          available: sponsored.available,
          reason: sponsored.reason ?? null,
          asSponsorCount: sponsored.asSponsorCount ?? 0,
          asNewcomerCount: sponsored.asNewcomerCount ?? 0,
          asSponsor: sponsored.asSponsor ?? [],
          asNewcomer: sponsored.asNewcomer ?? [],
        },
      });
    }
    console.log(JSON.stringify(withProvenance({
      faucet: { state: o.faucet.state, reasons: o.faucet.reasons, agent: o.faucet.agent, pendingGrants: o.faucet.pendingGrants },
      accounts,
      invalid: o.addresses.invalid,
      openStuckReports: o.reports.reports?.filter((r) => r.state === "open").length ?? null,
    }, await provenanceFor(app, "check_wallet", o.vouchers, headRead)), null, 2));
  }
}
