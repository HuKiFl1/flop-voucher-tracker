// Stdio MCP server for the tracker, built on the official MCP TypeScript SDK.
// Read-only and keyless: the tools only read public voucher, faucet and explorer
// data. They never sign, claim, spend or handle a key.
//
// Optional tools `starter_slots`, `leaderboard`, `referral_link` and `referrals`
// are registered when the matching module is present and the app exposes the
// corresponding methods. In 0.4.0 all four modules ship, so those tools register.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createApp, defaultConfig } from "../server/app.mjs";
import { parseAddressList } from "./ss58.mjs";
import { presentCheckWallet } from "./check-wallet.mjs";
import { withProvenance, provenanceFor, unknownHead } from "./provenance.mjs";
import { publicHttpsUrl } from "./claim-basis.mjs";

export { provenanceFor };

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
export const SERVER_NAME = "flop-voucher-tracker";
export const SERVER_VERSION = pkg.version;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

const json = (v) => JSON.stringify(v, null, 2);
const ok = (v) => ({ content: [{ type: "text", text: json(v) }] });
const fail = (message, extra = {}) => ({ content: [{ type: "text", text: json({ error: message, ...extra }) }], isError: true });

/** Runs a tool body and the head read together, then attaches `provenance`. */
async function answer(app, tool, run) {
  const headRead = typeof app?.provenance === "function"
    ? Promise.resolve().then(() => app.provenance()).catch((e) => unknownHead(String(e?.message ?? e)))
    : null;
  let payload;
  try { payload = await run(); } catch (e) {
    return fail(String(e?.message ?? e), { provenance: await provenanceFor(app, tool, null, headRead) });
  }
  return ok(withProvenance(payload, await provenanceFor(app, tool, payload, headRead)));
}

/** Validates a single SS58 address. Does not touch the network. */
export function requireAddress(address) {
  const { valid, invalid } = parseAddressList(address ?? "", { max: 1 });
  if (valid.length === 1 && invalid.length === 0) return { ok: true, address: valid[0] };
  if (!String(address ?? "").trim()) return { ok: false, error: "address is required (one SS58 wallet)" };
  if (invalid.length) return { ok: false, error: `not a valid SS58 address (${invalid[0].reason})`, address: invalid[0].address };
  return { ok: false, error: "give exactly one SS58 address" };
}

/**
 * Parses a `since` bound. Accepts unix milliseconds (number or digits) or an ISO-8601 string.
 * Missing / empty → NaN (no bound). Invalid → { ok: false }.
 */
export function parseSince(since) {
  if (since === undefined || since === null || since === "") return { ok: true, sinceMs: NaN };
  if (typeof since === "number" && Number.isFinite(since)) return { ok: true, sinceMs: since };
  const s = String(since).trim();
  if (!s) return { ok: true, sinceMs: NaN };
  if (/^\d+$/.test(s)) return { ok: true, sinceMs: Number(s) };
  const t = Date.parse(s);
  if (Number.isFinite(t)) return { ok: true, sinceMs: t };
  return { ok: false, error: "since must be unix milliseconds or an ISO-8601 time" };
}

export const CORE_TOOL_NAMES = ["check_wallet", "get_vouchers", "refill_status", "recent_alerts", "sponsored_sessions"];
/** Storage-proof tools (0.7.0; prove_claim_basis and claim_remark 0.9.0; prove_window 0.10.0): registered when the app exposes proveBalances() and verify(). */
export const PROOF_TOOL_NAMES = ["prove_balance", "prove_vouchers", "verify_citation", "prove_claim_basis", "claim_remark", "prove_window"];

/**
 * Optional sibling modules, loaded only if present. Expected (any one export is enough):
 *   src/starter-slots.mjs  — listStarterSlots | starterSlots | findStarterSlots
 *   src/leaderboard.mjs    — leaderboard | getLeaderboard | buildLeaderboard
 * Each is called as `fn({ app, args, config })` and should return a JSON-serializable value.
 */
/** High-level module exports that can be called as `fn({ app, args, config })`. */
const STARTER_FNS = ["listStarterSlots", "starterSlots", "findStarterSlots"];
const LEADERBOARD_FNS = ["leaderboard", "getLeaderboard", "buildLeaderboard"];
/** Any of these means the sibling module is on disk, even if no high-level entry exists yet. */
const STARTER_MARKERS = [...STARTER_FNS, "buildStarterSlots", "chooseStarterMiner", "presentSlots"];
const LEADERBOARD_MARKERS = [...LEADERBOARD_FNS, "rankRows", "collectPublicWallets", "normalizeNetworkLeaderboard"];

export const OPTIONAL_MODULES = {
  starter_slots: {
    files: ["starter-slots.mjs", "starter-slots/index.mjs"],
    exports: STARTER_FNS,
    markers: STARTER_MARKERS,
    tool: {
      name: "starter_slots",
      title: "Starter session slots",
      description: "Which independent miners still have a starter session open, and for how much FLOP. Read-only. Available when the starter-slots module is present.",
      inputSchema: {
        address: z.string().optional().describe("Optional SS58 payer, used to filter slots this wallet can cover"),
        model: z.string().optional().describe("Optional model slug to filter miners"),
      },
    },
  },
  leaderboard: {
    files: ["leaderboard.mjs", "leaderboard/index.mjs"],
    exports: LEADERBOARD_FNS,
    markers: LEADERBOARD_MARKERS,
    tool: {
      name: "leaderboard",
      title: "Voucher leaderboard",
      description: "Public ranking of wallets by Agent vouchers and settled sessions. Read-only. Available when the leaderboard module is present.",
      inputSchema: {
        address: z.string().optional().describe("Optional comma-separated SS58 addresses to include (opt-in)"),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum rows to return"),
      },
    },
  },
  referral_link: {
    files: ["referrals.mjs", "referrals/index.mjs"],
    exports: [],
    markers: ["buildReferralLink", "attributeReferral", "parseReferralClaim", "attributeReferrals"],
    tool: {
      name: "referral_link",
      title: "Referral link",
      description: "Build a keyless ?ref=<sponsor> first-session link and the step-by-step a newcomer should follow (claim faucet, pick a 3.5 FLOP miner or starter slot, open as their own wallet, settle). Read-only; never signs, claims or spends.",
      inputSchema: {
        address: z.string().describe("SS58 sponsor wallet"),
        origin: z.string().optional().describe("Public origin of this tracker, for example http://127.0.0.1:8787"),
      },
    },
  },
  referrals: {
    files: ["referrals.mjs", "referrals/index.mjs"],
    exports: [],
    markers: ["buildReferralLink", "attributeReferral", "parseReferralClaim", "attributeReferrals"],
    tool: {
      name: "referrals",
      title: "Referrals",
      description: "Settled and pending referrals for a sponsor, attributed from public Testnet transfers and optional claim records. Self-referrals and prior sessions count for nothing. Read-only.",
      inputSchema: {
        address: z.string().describe("SS58 sponsor wallet"),
        newcomer: z.string().optional().describe("Optional SS58 newcomer to inspect one pair"),
      },
    },
  },
};

function isMissingModule(e) {
  const c = e?.code;
  return c === "ERR_MODULE_NOT_FOUND" || c === "ERR_LOAD_URL" || c === "MODULE_NOT_FOUND";
}

/** Feature-detect optional modules. Missing files are skipped. */
export async function detectOptionalModules({ baseUrl = new URL("./", import.meta.url), load } = {}) {
  const importMod = load ?? ((id) => import(id));
  const out = {};
  for (const [key, spec] of Object.entries(OPTIONAL_MODULES)) {
    for (const file of spec.files) {
      const id = new URL(file, baseUrl).href;
      let mod;
      try { mod = await importMod(id); } catch (e) {
        if (isMissingModule(e)) continue;
        // A present but broken module should not take the whole server down.
        out[key] = { available: false, id, error: String(e?.message ?? e) };
        break;
      }
      const fn = spec.exports.map((name) => mod?.[name]).find((f) => typeof f === "function")
        ?? (typeof mod?.default === "function" ? mod.default : null);
      if (fn) { out[key] = { available: true, via: "module", id, fn, module: mod }; break; }
      const present = (spec.markers ?? spec.exports).some((name) => typeof mod?.[name] === "function");
      out[key] = {
        available: false,
        present,
        id,
        error: present
          ? `module present; the MCP tool waits for app.${({ starter_slots: "starterSlots", leaderboard: "leaderboard", referral_link: "referralLink", referrals: "referrals" })[key] ?? key}() (from the matching branch) or one of: ${spec.exports.join(", ")}`
          : `no expected export (${spec.exports.join(", ")})`,
      };
    }
  }
  return out;
}

export async function getVouchers(app, address) {
  const o = await app.overview(address, { own: false });
  const acct = o.vouchers.accounts.find((a) => a.address === address) ?? o.vouchers.accounts[0] ?? null;
  return {
    address,
    ok: o.vouchers.ok === true,
    error: o.vouchers.error ?? null,
    head: o.vouchers.head ?? null,
    account: acct ? {
      address: acct.address,
      freeFlop: acct.freeFlop,
      agentVouchers: acct.agentVouchers,
      minerFeeVouchers: acct.minerFeeVouchers,
      minerBlockVouchers: acct.minerBlockVouchers,
      agentSharePct: acct.agentSharePct,
    } : null,
    network: o.vouchers.network ?? null,
    generatedAt: o.generatedAt,
  };
}

export async function getRefillStatus(app, address) {
  const feed = await app.alertsFeed(address, NaN);
  const w = feed.wallets[0] ?? null;
  return {
    address,
    generatedAt: feed.generatedAt,
    preview: w?.preview === true,
    agentVouchers: w?.agentVouchers ?? null,
    freeFlop: w?.freeFlop ?? null,
    lastGrantAt: w?.lastGrantAt ?? null,
    lastGrantTx: w?.lastGrantTx ?? null,
    refill: w?.refill ?? null,
  };
}

export async function getRecentAlerts(app, address, sinceMs) {
  const feed = await app.alertsFeed(address, sinceMs);
  return {
    address,
    since: Number.isFinite(sinceMs) ? sinceMs : null,
    generatedAt: feed.generatedAt,
    events: feed.events,
  };
}

export async function getSponsoredSessions(app, address) {
  if (typeof app?.sponsored !== "function") {
    return {
      address,
      readOnly: true,
      available: false,
      reason: "no event log",
      asSponsor: [],
      asNewcomer: [],
      events: [],
    };
  }
  return app.sponsored(address);
}

export async function getCheckWallet(app, address) {
  const [overview, refill, sponsored] = await Promise.all([
    app.overview(address, { own: false }),
    getRefillStatus(app, address),
    getSponsoredSessions(app, address),
  ]);
  return presentCheckWallet({ address, overview, refill, sponsored, generatedAt: overview.generatedAt });
}

function registerCore(server, app) {
  server.registerTool("check_wallet", {
    title: "Check wallet",
    description: "One-shot read-only view of a wallet: Agent vouchers, idle FLOP, faucet refill state, the recommended next step, and any counted sponsored sessions when an agentwork.referral-settled/1 log is present. Never signs, claims or spends.",
    inputSchema: { address: z.string().describe("SS58 wallet address") },
    annotations: READ_ONLY,
  }, async ({ address }) => {
    const a = requireAddress(address);
    if (!a.ok) return fail(a.error, { address: a.address });
    return answer(app, "check_wallet", () => getCheckWallet(app, a.address));
  });

  server.registerTool("get_vouchers", {
    title: "Get vouchers",
    description: "Look up FLOP Testnet Agent vouchers, idle FLOP and miner-fee vouchers for one SS58 address, as reported by the public voucher index. Read-only; never signs or spends.",
    inputSchema: { address: z.string().describe("SS58 wallet address") },
    annotations: READ_ONLY,
  }, async ({ address }) => {
    const a = requireAddress(address);
    if (!a.ok) return fail(a.error, { address: a.address });
    return answer(app, "get_vouchers", () => getVouchers(app, a.address));
  });

  server.registerTool("refill_status", {
    title: "Refill status",
    description: "Faucet refill state for one SS58 address: cooldown, open, awaiting settlement, or needs a settled spend first. Read from public explorer transactions and the voucher index. Read-only; never claims.",
    inputSchema: { address: z.string().describe("SS58 wallet address") },
    annotations: READ_ONLY,
  }, async ({ address }) => {
    const a = requireAddress(address);
    if (!a.ok) return fail(a.error, { address: a.address });
    return answer(app, "refill_status", () => getRefillStatus(app, a.address));
  });

  server.registerTool("recent_alerts", {
    title: "Recent alerts",
    description: "Recent wallet alerts recorded by this tracker (refill open, new Agent vouchers, session timed out, grant received). Reads stored alert state (DATA_DIR), same as GET /api/alerts. Events appear after the tracker has been watching the wallet. Read-only.",
    inputSchema: {
      address: z.string().describe("SS58 wallet address"),
      since: z.union([z.number(), z.string()]).optional().describe("Only events after this time: unix milliseconds or an ISO-8601 string"),
    },
    annotations: READ_ONLY,
  }, async ({ address, since }) => {
    const a = requireAddress(address);
    if (!a.ok) return fail(a.error, { address: a.address });
    const s = parseSince(since);
    if (!s.ok) return fail(s.error);
    return answer(app, "recent_alerts", () => getRecentAlerts(app, a.address, s.sinceMs));
  });

  server.registerTool("sponsored_sessions", {
    title: "Sponsored sessions",
    description: "Counted sponsored / referral sessions for one SS58 address, read from an optional agentwork.referral-settled/1 event log. Fail closed: if no log is present or an event is not well-formed, no sessions are returned. Read-only; never signs or spends.",
    inputSchema: { address: z.string().describe("SS58 wallet address") },
    annotations: READ_ONLY,
  }, async ({ address }) => {
    const a = requireAddress(address);
    if (!a.ok) return fail(a.error, { address: a.address });
    return answer(app, "sponsored_sessions", () => getSponsoredSessions(app, a.address));
  });
}

/** Parses a citation passed as an object or a JSON string. */
export function parseCitationArg(citation) {
  if (citation && typeof citation === "object") return { ok: true, citation };
  if (typeof citation === "string") {
    if (citation.length > 4_000_000) return { ok: false, error: "citation too large" };
    try { return { ok: true, citation: JSON.parse(citation) }; } catch { return { ok: false, error: "citation is not valid JSON" }; }
  }
  return { ok: false, error: "citation is required (the JSON returned by prove_balance)" };
}

function registerProof(server, app) {
  if (typeof app?.proveBalances !== "function" || typeof app?.verify !== "function") return [];
  server.registerTool("prove_balance", {
    title: "Prove balance",
    description: "On-chain FLOP balance (free, reserved, frozen) and nonce for one SS58 address, read from System::Account with a Substrate storage proof at the FINALIZED block (AlephBFT finality, reorg depth 0). Returns a self-contained citation: block header, state_root, storage keys, values and proof nodes, already checked against the state root. For voucher balances with a proof, use prove_vouchers. Read-only; keyless.",
    inputSchema: { address: z.string().describe("SS58 wallet address") },
    annotations: READ_ONLY,
  }, async ({ address }) => {
    const a = requireAddress(address);
    if (!a.ok) return fail(a.error, { address: a.address });
    return answer(app, "prove_balance", async () => ({ citation: await app.proveBalances(a.address) }));
  });

  const vouchersOn = typeof app?.proveVouchers === "function";
  if (vouchersOn) server.registerTool("prove_vouchers", {
    title: "Prove vouchers",
    description: "Voucher balances for one SS58 address with a Substrate storage proof at the FINALIZED block (AlephBFT, reorg depth 0). Proves Assets::Account(instrument, account) for every Ledger instrument (agent, miner_inference_fee, miner_block_reward), the instrument set against Ledger::CounterForInstruments (so no leg can be left out), network supply and holder counts (Assets::Asset), vouchers on hold (Holder::BalancesOnHold), and Ledger::CounterForCredits. Optional `receipts`: Ledger::Credits ids (pending per-receipt credits, e.g. from Credited events in an indexer); each is proven, must pay this account, is counted once, and receipts.complete says whether any pending credit in state was left out. Returns a voucher citation that verify_citation checks offline. Read-only; keyless.",
    inputSchema: {
      address: z.string().describe("SS58 wallet address"),
      receipts: z.array(z.string()).max(64).optional().describe("Optional Ledger::Credits ids (0x 32-byte hashes) to prove and sum as pending credits"),
    },
    annotations: READ_ONLY,
  }, async ({ address, receipts }) => {
    const a = requireAddress(address);
    if (!a.ok) return fail(a.error, { address: a.address });
    return answer(app, "prove_vouchers", async () => ({ citation: await app.proveVouchers(a.address, { receipts: receipts ?? [] }) }));
  });

  const claimOn = typeof app?.proveClaimBasis === "function";
  if (claimOn) server.registerTool("prove_claim_basis", {
    title: "Prove claim basis",
    description: "How much can this FLOP account safely stand behind, and which EVM address speaks for it? Read-only sizing input for anything that wants to claim against an account's future voucher proceeds (a claim market, a lender, an agent). Returns a claim-basis citation: `samples` voucher citations (prove_vouchers) at K FINALIZED blocks spaced `spacing` blocks apart (AlephBFT, reorg depth 0), a `basis` recomputed from them (per leg latest/min/max; the sizing figure is the MINIMUM Agent balance over the window, vouchers on hold never added), and optional `remarks`: finalized system.remark extrinsics signed by this account that carry a FLOPCLAIM payload (bind: an EVM address speaks for the account; pledge: a note id), each proven against the block's extrinsics_root. `binding` is the bind in force at the newest sample; `liens` are pledges in block-dated order (block number, extrinsic index). Remark hints are never trusted: each is proven or listed in remark_hints_rejected. Other nodes confirm every block when FLOP_CROSS_RPC_URLS or `rpc_urls` is set. Nothing on FLOP locks a voucher, so this proves a quantity and control, not that the proceeds are unpledged elsewhere. Verify with verify_citation. Read-only; keyless.",
    inputSchema: {
      address: z.string().describe("SS58 wallet address of the earning account"),
      samples: z.number().int().min(1).max(8).optional().describe("How many finalized blocks to sample (default 5)"),
      spacing: z.number().int().min(1).max(1000000).optional().describe("Blocks between samples (default 600, about 10 minutes)"),
      remarks: z.array(z.string()).max(16).optional().describe("Remark hints as \"<block number or hash>:<extrinsic index>\"; each is proven or rejected"),
      rpc_urls: z.array(z.string().url()).max(3).optional().describe("Extra public https FLOP RPC nodes asked to confirm every cited block (distinct hosts only)"),
    },
    annotations: READ_ONLY,
  }, async ({ address, samples, spacing, remarks, rpc_urls }) => {
    const a = requireAddress(address);
    if (!a.ok) return fail(a.error, { address: a.address });
    return answer(app, "prove_claim_basis", async () => ({ citation: await app.proveClaimBasis(a.address, { samples, spacing, remarks: remarks ?? [], rpcUrls: rpc_urls ?? [] }) }));
  });

  const windowOn = typeof app?.proveWindow === "function";
  if (windowOn) server.registerTool("prove_window", {
    title: "Prove a window is empty",
    description: "Did anything touch this FLOP account's voucher position in blocks (from, to]? Proves ABSENCE across a window, not just presence at one block. Returns a window-proof citation: at two FINALIZED state roots (or every block with every_block=true, at most 120) a Merkle RANGE proof of the whole Ledger::Credits map (every pending credit, proven complete; empty is proven empty, not unqueried) and of Ledger::Instruments, plus point proofs of the account's voucher balance and hold per leg, its System::Account nonce and System::LastRuntimeUpgrade; the headers from..to linked by parent hash (default up to 128 blocks, link=true up to 4096); and optional signed-extrinsic hints counted against the nonce (nonce(to) - nonce(from) = signed extrinsics in the window, so a fully accounted set proves there is no other FLOPCLAIM bind or pledge). `result.gap` is \"empty\" (every block proven, nothing found, every signed extrinsic accounted for), \"not_empty\" (block-dated `findings`), or \"empty_at_proven_blocks_only\" (two roots only, or signed extrinsics unaccounted: read `open`). A runtime upgrade inside the window fails closed. With events=true (0.11.0) it also proves System::Events at EVERY block in (from, to] (a storage proof of the System::Events value against each block's state root; FRAME resets it each block, and the linked headers rule out a skipped block), decodes them with metadata obtained by executing each block's proven :code locally (0.13.0: blob hash-checked against the proven :code leaf, Metadata_metadata run in a local wasm executor with no host functions beyond allocator and logging; the node's state_getMetadata is only a cross-check and a disagreement refuses), and lists every Ledger credit (Credited, Issued), voucher transfer and Assets/Holder movement naming the account, block-dated with event index; `result.events.verdict` is \"complete_empty\" (every block proven and decoded, nothing found, balances reconcile), \"not_empty\" or \"incomplete_proof\" (`missing` names each block without a verified, decodable proof). This catches a credit that lands and settles between two samples, which state roots alone cannot. Events windows: at most 120 blocks (16 on a hosted copy), 2 to 55 KB per block. Verify with verify_citation. Read-only; keyless.",
    inputSchema: {
      address: z.string().describe("SS58 wallet address"),
      from: z.union([z.number().int().min(0), z.string()]).optional().describe("Window start: block number or 0x hash (default: to - span)"),
      to: z.union([z.number().int().min(0), z.string()]).optional().describe("Window end: block number or 0x hash at or below the finalized head (default: the finalized head)"),
      span: z.number().int().min(1).max(1000000).optional().describe("Blocks back from `to` when `from` is not given (default 600, one claim-basis sample gap)"),
      every_block: z.boolean().optional().describe("Prove every block in the window (rules out transients between the ends; at most 120 blocks, less on a hosted copy)"),
      link: z.boolean().optional().describe("Carry every header from..to so linkage checks offline (default: on up to 128 blocks)"),
      events: z.boolean().optional().describe("Also prove System::Events at every block in (from, to] and decode it with pinned metadata (catches credits that land and settle between samples; at most 120 blocks, 16 hosted; default span 16)"),
      code_every_block: z.boolean().optional().describe("With events: read the runtime :code hash at every block's parent state instead of only at runtime-upgrade blocks (catches a :code write that leaves no digest item; reads about 2.6 MB per block)"),
      extrinsics: z.array(z.string()).max(32).optional().describe("Signed extrinsics from the account in the window, as \"<block number or hash>:<extrinsic index>\"; each is proven or rejected, then counted against the nonce"),
      rpc_urls: z.array(z.string().url()).max(3).optional().describe("Extra public https FLOP RPC nodes asked to confirm the window"),
    },
    annotations: READ_ONLY,
  }, async ({ address, from, to, span, every_block, link, events, code_every_block, extrinsics, rpc_urls }) => {
    const a = requireAddress(address);
    if (!a.ok) return fail(a.error, { address: a.address });
    return answer(app, "prove_window", async () => ({ citation: await app.proveWindow(a.address, { from: from ?? null, to: to ?? null, span: span ?? null, everyBlock: every_block === true, link: link ?? null, extrinsics: extrinsics ?? [], rpcUrls: rpc_urls ?? [], events: events === true, codeEveryBlock: code_every_block === true }) }));
  });

  const remarkOn = typeof app?.claimRemark === "function";
  if (remarkOn) server.registerTool("claim_remark", {
    title: "Build a claim remark",
    description: "Builds the payload of a FLOPCLAIM remark (action bind or pledge) for the account holder to submit THEMSELVES as system.remark_with_event from their own wallet. A finalized, included extrinsic from the account is what proves control; prove_claim_basis then reads it back when given its \"<block>:<index>\". Returns the payload hex, the call data hex and the parsed fields. No network; this tool never signs, sends or holds a key.",
    inputSchema: {
      action: z.enum(["bind", "pledge"]).describe("bind: an EVM address speaks for this account. pledge: this account pledged a note"),
      evm_address: z.string().describe("0x 20-byte EVM address"),
      evm_chain_id: z.number().int().min(0).describe("EVM chain id (HyperEVM testnet is 998)"),
      nonce: z.number().int().min(0).describe("Your own counter so each remark is unique"),
      contract: z.string().optional().describe("0x 20-byte verifying contract (default all zero)"),
      note_id: z.string().optional().describe("0x 32-byte note id (pledge only)"),
      genesis: z.string().optional().describe("0x 32-byte genesis hash (default FLOP Testnet)"),
    },
    annotations: READ_ONLY,
  }, async (a) => answer(app, "claim_remark", async () => app.claimRemark(a)));

  server.registerTool("verify_citation", {
    title: "Verify citation",
    description: "Checks a storage-proof citation (from prove_balance / prove_vouchers / prove_claim_basis / prove_window, the `prove` / `prove-vouchers` / `prove-claim-basis` / `prove-window` CLI, or GET /api/prove / /api/prove-vouchers / /api/prove-claim-basis / /api/prove-window). For window proofs it re-hashes every header, re-walks every range and point proof against its state_root (keys derived locally; a missing node is incomplete, never empty), proves each extrinsic's inclusion and signer, recomputes the window result (linkage, uniform runtime and instruments, nonce accounting) and asks each node about the newest block (or both ends when unlinked). For events window proofs (window-proof@2) it also re-checks every System::Events proof against its state_root, re-executes each recorded runtime from its :code blob (fetched from the node, hash-checked against the proven leaf; Core_version and Metadata_metadata must equal the recorded runtime record, and the node's metadata must agree) and re-decodes every block. For claim-basis citations it verifies every sample on its own, recomputes the basis from the samples (order independent), proves every remark's inclusion and signer, recomputes binding and liens, and asks each node about every cited block (require_sources: how many distinct nodes must confirm). For voucher citations it also recomputes the voucher summary from the proven items: the instrument set must be complete, each receipt must pay the cited account and be counted once, and the summary must match exactly. Offline: the header fields must hash to block.hash, each storage key is re-derived, and the proof must give each value under block.state_root. Online (unless offline=true): re-fetches the header by hash and confirms genesis, the canonical hash at that height, and that the block is finalized. Every 0.13 citation records the executed runtime (code.runtime / code.runtimes / per-pin runtime) and the chain spec checked for codeSubstitutes; online verify re-executes it (offline: recorded, not re-executed, unless the CLI is given --code). Verdict: valid | invalid | proof_valid_finality_unchecked | not_finalized_on_node | metadata_unavailable | runtime_unavailable | chain_spec_unavailable (the last three: retry). The answer is about the cited block, never the current state. Read-only.",
    inputSchema: {
      citation: z.union([z.string(), z.record(z.string(), z.any())]).describe("The citation object, or its JSON text"),
      offline: z.boolean().optional().describe("Skip the RPC checks (finality stays unchecked)"),
      rpc_url: z.string().url().optional().describe("Another public https FLOP RPC to check finality against (default: this server's FLOP_RPC_URL)"),
      rpc_urls: z.array(z.string().url()).max(3).optional().describe("Claim-basis and window citations only: extra public https nodes, each asked about every cited block (distinct hosts count once)"),
      require_sources: z.number().int().min(1).max(4).optional().describe("Claim-basis and window citations only: how many distinct nodes must confirm every cited block for a valid verdict (default 1; use 2 for two independent RPCs)"),
    },
    annotations: READ_ONLY,
  }, async ({ citation, offline, rpc_url, rpc_urls, require_sources }) => {
    const c = parseCitationArg(citation);
    if (!c.ok) return fail(c.error);
    if (rpc_url) { const u = publicHttpsUrl(rpc_url); if (!u.ok) return fail(`rpc_url ${u.error}`); }
    return answer(app, "verify_citation", () => app.verify(c.citation, { offline: offline === true, rpcUrl: rpc_url ?? null, rpcUrls: rpc_urls ?? [], requireSources: require_sources ?? 1 }));
  });
  return PROOF_TOOL_NAMES.filter((n) => (n !== "prove_vouchers" || vouchersOn) && (n !== "prove_claim_basis" || claimOn) && (n !== "claim_remark" || remarkOn) && (n !== "prove_window" || windowOn));
}

function clipLeaderboard(board, limit) {
  if (!limit || !Array.isArray(board?.rows) || board.rows.length <= limit) return board;
  return { ...board, rows: board.rows.slice(0, limit) };
}

/**
 * createApp exposes starterSlots(), leaderboard(), referralLink() and referrals()
 * in this release, and those methods are the preferred call targets for the optional tools.
 */
export function bindAppOptional(app) {
  const out = {};
  if (typeof app?.starterSlots === "function") {
    out.starter_slots = {
      available: true,
      via: "app",
      fn: ({ args = {} }) => app.starterSlots(args.address ?? "", { model: args.model ?? null, own: args.own !== false }),
    };
  }
  if (typeof app?.leaderboard === "function") {
    out.leaderboard = {
      available: true,
      via: "app",
      fn: async ({ args = {} }) => clipLeaderboard(await app.leaderboard(args.address ?? args.addresses ?? ""), args.limit),
    };
  }
  if (typeof app?.referralLink === "function") {
    out.referral_link = {
      available: true,
      via: "app",
      fn: ({ args = {} }) => app.referralLink(args.address ?? args.sponsor ?? "", { origin: args.origin }),
    };
  }
  if (typeof app?.referrals === "function") {
    out.referrals = {
      available: true,
      via: "app",
      fn: ({ args = {} }) => app.referrals(args.address ?? args.sponsor ?? "", { newcomer: args.newcomer ?? "" }),
    };
  }
  return out;
}

function registerOptional(server, app, config, modules) {
  const names = [];
  for (const [key, spec] of Object.entries(OPTIONAL_MODULES)) {
    const found = modules[key];
    if (!found?.available || typeof found.fn !== "function") continue;
    const t = spec.tool;
    server.registerTool(t.name, {
      title: t.title,
      description: t.description,
      inputSchema: t.inputSchema,
      annotations: READ_ONLY,
    }, async (args = {}) => {
      return answer(app, t.name, () => found.fn({ app, args, config }));
    });
    names.push(t.name);
  }
  return names;
}

/**
 * Builds an MCP server bound to a tracker app. Pass `optional` to skip detection
 * (tests), or omit it to feature-detect sibling modules.
 */
export async function createTrackerMcpServer({ app, config, fetchImpl, now, optional, load, baseUrl } = {}) {
  const cfg = config ?? defaultConfig();
  const resolved = app ?? createApp(cfg, { fetchImpl, now });
  const detected = optional ?? await detectOptionalModules({ baseUrl, load });
  // Prefer a callable detected/optional entry (tests and high-level module
  // exports). Otherwise use the matching app.* methods when present.
  const bound = bindAppOptional(resolved);
  const modules = {};
  for (const key of Object.keys(OPTIONAL_MODULES)) {
    const found = detected[key];
    const appFn = bound[key];
    modules[key] = (found?.available && typeof found.fn === "function") ? found : (appFn ?? found);
  }
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: "Read-only FLOP Testnet voucher tracker. Prefer check_wallet for a one-shot view. Tools never sign, claim or spend. Give one SS58 address per call. Every result has a provenance object (block_hash, state_root, block_number, read_at, source); cite block_hash and read_at, and do not cite a block when status is stale or unknown. Only finalized heads are read (AlephBFT, reorg depth 0). Indexer data (vouchers, faucet, explorer) is unproven; for a proven balance use prove_balance and check it with verify_citation." },
  );
  registerCore(server, resolved);
  const proofNames = registerProof(server, resolved);
  const optionalNames = registerOptional(server, resolved, cfg, modules);
  return { server, app: resolved, config: cfg, modules, tools: [...CORE_TOOL_NAMES, ...proofNames, ...optionalNames] };
}

/** Demo or live runtime used by the stdio entry. Never starts the HTTP listener. */
export async function createRuntime({ env = process.env, fetchImpl, now } = {}) {
  const cfg = defaultConfig(env);
  cfg.pollMs = 0;
  cfg.alertPollMs = 0;
  let resolvedFetch = fetchImpl;
  let resolvedNow = now;
  if (env.DEMO === "1" && !fetchImpl) {
    const fx = await import("./demo-fixtures.mjs");
    const state = { balances: structuredClone(fx.demoBalances), txs: fx.demoTxs(Date.now()), sink: [] };
    resolvedFetch = fx.demoFetch(state);
    cfg.dataDir = `${cfg.dataDir}/demo-mcp`;
    cfg.demo = true;
  }
  const app = createApp(cfg, { fetchImpl: resolvedFetch ?? globalThis.fetch, now: resolvedNow ?? (() => Date.now()) });
  return { app, config: cfg };
}

export function helpText({ tools = CORE_TOOL_NAMES, version = SERVER_VERSION } = {}) {
  return [
    `${SERVER_NAME} ${version} — stdio MCP server (read-only, keyless).`,
    "",
    "Tools:",
    "  check_wallet          address            Vouchers, balance, refill state, next step, sponsored sessions",
    "  get_vouchers          address            Agent vouchers and idle FLOP for one wallet",
    "  refill_status         address            Faucet refill state (cooldown / open / needs spend)",
    "  recent_alerts         address, since?    Alerts this tracker has recorded for the wallet",
    "  sponsored_sessions    address            Counted sponsored sessions from agentwork.referral-settled/1 (fail closed)",
    "  prove_balance         address            On-chain balance + nonce with a storage proof at the finalized block",
    "  verify_citation       citation, offline? Check a storage-proof citation (header hash, trie proof, finality)",
    "  starter_slots         address?, model?   Advertised starter sessions (when the starter-slots module is present)",
    "  leaderboard           address?, limit?   Public voucher board (when the leaderboard module is present)",
    "  referral_link         address, origin?   Keyless ?ref=<sponsor> first-session link (when the referrals module is present)",
    "  referrals             address, newcomer? Settled and pending referrals for a sponsor (when the referrals module is present)",
    "",
    `This process currently lists: ${tools.join(", ")}.`,
    "",
    "Every result carries `provenance`: the FINALIZED chain head (AlephBFT, reorg depth 0) read from",
    "FLOP_RPC_URL (default https://testnet.flop.network) by block number, hash, state root and time,",
    "whether it was live or cached, and where the payload came from. A failed read says stale or",
    "unknown. Indexer data is marked proven: false; prove_balance returns a storage proof.",
    "",
    "Stdio is used when stdin is a pipe (Claude Desktop, Cursor, and other MCP clients).",
    "From a terminal this prints help and exits, unless you pass --serve.",
    "",
    "Examples:",
    "  npx -y github:HuKiFl1/flop-voucher-tracker mcp",
    "  npx -y -p github:HuKiFl1/flop-voucher-tracker flop-voucher-tracker-mcp",
    "  node bin/flop-voucher-tracker-mcp.mjs",
    "  DEMO=1 node bin/flop-voucher-tracker-mcp.mjs --serve",
    "",
  ].join("\n");
}

export function shouldServeStdio({ argv = process.argv, stdinIsTTY = process.stdin.isTTY } = {}) {
  if (argv.includes("-h") || argv.includes("--help")) return "help";
  if (argv.includes("--serve")) return "serve";
  if (stdinIsTTY) return "help";
  return "serve";
}

/** Entry used by the bin and by `flop-voucher-tracker mcp`. */
export async function startMcp({
  argv = process.argv,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  stdinIsTTY = stdin.isTTY,
  env = process.env,
  fetchImpl,
  now,
  optional,
} = {}) {
  const runtime = await createRuntime({ env, fetchImpl, now });
  const built = await createTrackerMcpServer({ ...runtime, optional });
  const mode = shouldServeStdio({ argv, stdinIsTTY });
  if (mode === "help") {
    stdout.write(helpText({ tools: built.tools, version: SERVER_VERSION }) + "\n");
    return { mode, ...built };
  }
  const transport = new StdioServerTransport(stdin, stdout);
  await built.server.connect(transport);
  return { mode, transport, ...built };
}

// Allow `node src/mcp.mjs` as well as the bin.
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await startMcp();
}
