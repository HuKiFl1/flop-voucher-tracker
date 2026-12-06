// HTTP server: proxies the public FLOP APIs (the faucet has no CORS), caches them,
// keeps a faucet health history, and serves the built UI from web/dist.
// No dependencies beyond Node 22. Read-only: it never signs, claims, or spends.
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, createReadStream } from "node:fs";
import { join, extname, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAddressList, isSs58 } from "../src/ss58.mjs";
import { walletActivity, snapshot, diffWallet, parseOutputs, describeOutputs, deliver } from "../src/alerts.mjs";
import {
  normalizeVouchers, faucetStatus, pushHistory, stateChanges, uptimePct, stuckClaimReports,
  normalizeMiners, mergeMiners, operatorConcentration, nudge, FIRST_ELIGIBLE_BLOCK,
} from "../src/core.mjs";
import {
  normalizeNetworkLeaderboard, collectPublicWallets, mergeWalletSet, rankRows, nextSnapshot,
  retryAt, shouldRefresh, DATA_LIMITS, VOUCHER_BATCH, DEFAULT_MAX_WALLETS,
  DEFAULT_SESSION_LIMIT, DEFAULT_SESSION_PAGES, DEFAULT_TX_LIMIT, DEFAULT_TX_PAGES,
} from "../src/leaderboard.mjs";
import {
  parseMinerSource, derivePickUrl, extractStarterPolicy, normalizePick,
  buildStarterSlots, chooseStarterMiner, presentSlots,
} from "../src/starter-slots.mjs";
import {
  buildReferralLink, firstSessionSteps, parseReferralClaims, attributeReferrals,
  extractTransfers, diffReferralEvents, DATA_LIMITS as REFERRAL_LIMITS,
  REFERRAL_WINDOW_MS, MIN_TRANSFER_FLOP, MAX_NEWCOMERS, CLAIM_SHAPE, DEFAULT_ORIGIN,
} from "../src/referrals.mjs";
import {
  presentDashboard, pushSample, loadHistory, demoDashboardHistory,
} from "../src/dashboard.mjs";
import { DEMO_DASHBOARD_SEEDS, demoAlertEvents, demoReferralSettledEvents } from "../src/demo-fixtures.mjs";
import { parseReferralSettledEvents, sponsoredSessionsForWallet, SPONSORED_LIMITS } from "../src/sponsored.mjs";
import { createHeadReader, dataPathFor, DEFAULT_RPC_URL, DEFAULT_HEAD_CACHE_MS } from "../src/provenance.mjs";
import { createRpc, citeAccounts, citeVouchers, verifyCitation, MAX_ADDRESSES as PROOF_MAX_ADDRESSES, MAX_RECEIPTS } from "../src/chain-proof.mjs";
import { citeClaimBasis, verifyClaimBasis, publicHttpsUrl, CLAIM_BASIS_SCHEMA, MAX_CROSS_RPCS } from "../src/claim-basis.mjs";
import { citeWindow, verifyWindow, WINDOW_SCHEMAS, MAX_DENSE_BLOCKS, MAX_EVENT_BLOCKS } from "../src/window-proof.mjs";
import { buildClaimRemark } from "../src/claim-remark.mjs";
import { registerChainSpec } from "../src/chain-spec.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const ROOT_DOCS = {
  "/llms.txt": { file: "llms.txt", type: "text/plain; charset=utf-8" },
  "/AGENTS.md": { file: "AGENTS.md", type: "text/markdown; charset=utf-8" },
  "/SKILL.md": { file: "SKILL.md", type: "text/markdown; charset=utf-8" },
};


export function defaultConfig(env = process.env) {
  return {
    host: env.HOST ?? (env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1"),
    port: Number(env.PORT ?? 8787),
    faucetUrl: (env.FLOP_FAUCET_URL ?? "https://faucet.flop.network").replace(/\/$/, ""),
    voucherApi: (env.FLOP_VOUCHER_API ?? "https://flopmesh.com/api/vouchers").replace(/\/$/, ""),
    // Comma-separated miner list URLs. Append "#starter=0.9" to mark a source that serves one starter session per new wallet.
    // Optional fragment keys: terms=<miners.json url>, pick=<pick endpoint>.
    minerSources: (env.FLOP_MINER_SOURCES ?? "https://flopmesh.com/api/miners,https://live.138-201-203-184.sslip.io/api/miners#starter=0.9&terms=https://raw.githubusercontent.com/Tayadesu/flop-testnet-miners/main/miners.json")
      .split(",").map((s) => s.trim()).filter(Boolean).map(parseMinerSource).filter(Boolean),
    explorerUrl: (env.FLOP_EXPLORER_URL ?? "https://testnet.flopscan.io").replace(/\/$/, ""),
    issuesRepo: env.FLOP_ISSUES_REPO ?? "flop-labs/network",
    ownOperators: (env.OWN_OPERATORS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
    pollMs: Number(env.POLL_MS ?? 60_000),
    dataDir: env.DATA_DIR ?? join(ROOT, "data"),
    webDir: env.WEB_DIR ?? join(ROOT, "web/dist"),
    timeoutMs: Number(env.FETCH_TIMEOUT_MS ?? 10_000),
    demo: env.DEMO === "1",
    // 0.13.0: a raw chain spec to check codeSubstitutes against, for a chain whose spec is not
    // pinned in src/chain-spec.mjs (FLOP Testnet's is). Checked and registered at start; a spec
    // with codeSubstitutes stops the app.
    chainSpecFile: env.FVT_CHAIN_SPEC ?? null,
    // Alerts: wallets to watch, where to send, how often to check (default 5 min).
    alertAddresses: env.ALERT_ADDRESSES ?? "",
    alertOutputs: parseOutputs(env.ALERT_OUTPUTS ?? (env.ALERT_ADDRESSES ? "console" : "")),
    alertPollMs: Number(env.ALERT_POLL_MS ?? 300_000),
    // Leaderboard: opt-in addresses plus wallets already visible on the public explorer.
    leaderboardApi: (env.FLOP_LEADERBOARD_API ?? "https://flopmesh.com/api/leaderboard").replace(/\/$/, ""),
    leaderboardAddresses: env.LEADERBOARD_ADDRESSES ?? "",
    leaderboardMaxWallets: Number(env.LEADERBOARD_MAX_WALLETS ?? DEFAULT_MAX_WALLETS),
    leaderboardCacheMs: Number(env.LEADERBOARD_CACHE_MS ?? 60_000),
    // Referrals: shareable ?ref= links and attribution from public transfers + optional claim files.
    trackerOrigin: (env.TRACKER_ORIGIN ?? env.FLOP_TRACKER_ORIGIN ?? DEFAULT_ORIGIN).replace(/\/$/, ""),
    referralWindowMs: Number(env.REFERRAL_WINDOW_MS ?? REFERRAL_WINDOW_MS),
    referralClaimsPath: env.REFERRAL_CLAIMS ?? env.REFERRAL_CLAIMS_PATH ?? "",
    // Sponsored sessions: optional agentwork.referral-settled/1 event log. Fail closed when missing.
    referralEventsPath: env.REFERRAL_EVENTS ?? env.REFERRAL_EVENTS_PATH ?? "",
    // Provenance: chain head every answer is read against (finalized when available).
    rpcUrl: (env.FLOP_RPC_URL ?? DEFAULT_RPC_URL).replace(/\/$/, ""),
    // Other FLOP RPC nodes (public https, comma separated) that claim-basis proofs ask to confirm each cited block.
    crossRpcUrls: String(env.FLOP_CROSS_RPC_URLS ?? "").split(",").map((u) => u.trim()).filter(Boolean).map((u) => publicHttpsUrl(u)).filter((r) => r.ok).map((r) => r.url).slice(0, MAX_CROSS_RPCS),
    claimBasisMaxConcurrent: Number(env.CLAIM_BASIS_MAX_CONCURRENT ?? 2),
    // Online verifications of events window proofs (window-proof@2) allowed at once.
    eventsVerifyMaxConcurrent: Number(env.EVENTS_VERIFY_MAX_CONCURRENT ?? 2),
    // Window proofs (0.10.0): how many blocks one every_block proof may prove one by one (each is a read proof).
    windowMaxDenseBlocks: Math.min(Math.max(Number(env.WINDOW_MAX_DENSE_BLOCKS ?? MAX_DENSE_BLOCKS) || MAX_DENSE_BLOCKS, 2), MAX_DENSE_BLOCKS),
    // Events mode (0.11.0): how many blocks one events window may cover (one System::Events read proof each, 2 to 55 KB).
    windowMaxEventBlocks: Math.min(Math.max(Number(env.WINDOW_MAX_EVENT_BLOCKS ?? MAX_EVENT_BLOCKS) || MAX_EVENT_BLOCKS, 1), MAX_EVENT_BLOCKS),
    // Events reads are large (Events values up to about 55 KB, metadata about 0.5 MB); they get a longer RPC timeout.
    eventsRpcTimeoutMs: Number(env.EVENTS_RPC_TIMEOUT_MS ?? 60_000),
    // false: refuse caller-supplied RPC urls (rpc_url, rpc_urls, --rpc2) so a public instance never connects to hosts chosen by a caller.
    allowUserRpcUrls: env.ALLOW_USER_RPC_URLS !== "0",
    headCacheMs: Number(env.HEAD_CACHE_MS ?? DEFAULT_HEAD_CACHE_MS),
    rpcTimeoutMs: Number(env.RPC_TIMEOUT_MS ?? 5_000),
    // How often stored alert state is refreshed by a polling server; kept even when this process does not poll.
    alertRefreshMs: Number(env.ALERT_POLL_MS ?? 300_000),
  };
}

/** Tiny TTL cache that also de-duplicates in-flight requests. */
function cached(ttlMs, fn, now, onFresh) {
  const store = new Map();
  return async (key, ...args) => {
    const hit = store.get(key);
    if (hit && now() - hit.at < ttlMs) return hit.value;
    if (hit?.pending) return hit.pending;
    const pending = fn(key, ...args).then((value) => { const at = now(); store.set(key, { at, value }); onFresh?.(at, value); return value; })
      .catch((e) => { store.delete(key); throw e; });
    store.set(key, { ...(hit ?? {}), pending, at: hit?.at ?? -Infinity });
    return pending;
  };
}

export function createApp(config = defaultConfig(), { fetchImpl = globalThis.fetch, now = () => Date.now() } = {}) {
  if (config.chainSpecFile) registerChainSpec(readFileSync(config.chainSpecFile), { source: "FVT_CHAIN_SPEC / --chain-spec file" });
  // Last successful upstream fetch per source, for the provenance data_path.
  const fetches = {};
  // Only a good answer counts as fetched; an HTTP error cached as a value does not.
  const fresh = (name, good = () => true) => (at, v) => { if (good(v)) fetches[name] = at; };
  const head = createHeadReader({
    rpcUrl: config.rpcUrl ?? DEFAULT_RPC_URL,
    fetchImpl,
    now,
    cacheMs: Number.isFinite(config.headCacheMs) ? config.headCacheMs : DEFAULT_HEAD_CACHE_MS,
    timeoutMs: config.rpcTimeoutMs ?? 5_000,
    demo: config.demo === true,
  });

  /** Provenance for one tool: the chain head read now plus where the payload came from. */
  async function provenance(tool = null) {
    const h = await head.read();
    const t = now();
    return tool ? { ...h, data_path: dataPathFor(tool, { config, fetches, now: t }) } : h;
  }

  /** Where a tool's payload came from, with the last good fetch per upstream. No network. */
  function dataPath(tool) {
    return dataPathFor(tool, { config, fetches, now: now() });
  }

  // Storage proofs (0.7.0). Always the finalized head; never cached, so each
  // citation is a fresh read pinned to one block.
  const chainRpc = createRpc({ rpcUrl: config.rpcUrl ?? DEFAULT_RPC_URL, fetchImpl, timeoutMs: Math.max(config.rpcTimeoutMs ?? 5_000, 10_000) });
  const eventsRpc = createRpc({ rpcUrl: config.rpcUrl ?? DEFAULT_RPC_URL, fetchImpl, timeoutMs: Math.max(config.eventsRpcTimeoutMs ?? 60_000, 10_000) });

  /** Proven System::Account balances for up to 16 addresses, as one citation. Throws on bad input or RPC failure. */
  async function proveBalances(addressParam = "") {
    if (config.demo) throw new Error("demo mode: no chain read, so no proof");
    const { valid, invalid } = parseAddressList(addressParam, { max: PROOF_MAX_ADDRESSES });
    if (invalid.length) throw new Error(`not a valid SS58 address: ${invalid[0].address} (${invalid[0].reason})`);
    if (!valid.length) throw new Error("give at least one SS58 address");
    return citeAccounts(valid, { rpc: chainRpc, now });
  }

  /**
   * Proven voucher balances for one address (Assets::Account under every Ledger
   * instrument, at the finalized head), plus optional pending receipts by
   * Ledger::Credits id. Throws on bad input or RPC failure.
   */
  async function proveVouchers(addressParam = "", { receipts = [] } = {}) {
    if (config.demo) throw new Error("demo mode: no chain read, so no proof");
    const { valid, invalid } = parseAddressList(addressParam, { max: 1 });
    if (invalid.length) throw new Error(`not a valid SS58 address: ${invalid[0].address} (${invalid[0].reason})`);
    if (valid.length !== 1) throw new Error("give exactly one SS58 address");
    const list = (Array.isArray(receipts) ? receipts : String(receipts ?? "").split(",")).map((r) => String(r).trim()).filter(Boolean);
    if (list.length > MAX_RECEIPTS) throw new Error(`at most ${MAX_RECEIPTS} receipt ids`);
    return citeVouchers(valid[0], { rpc: chainRpc, now, receipts: list });
  }

  /**
   * Verifies a citation object (balance, voucher or claim-basis); online checks use this app's RPC unless offline.
   * Never throws on a bad citation. Claim-basis citations are also checked against the configured cross-check
   * nodes (FLOP_CROSS_RPC_URLS) and any `rpcUrls` given; `requireSources` says how many distinct hosts must confirm.
   */
  let eventsVerifyInflight = 0;
  async function verify(citation, { offline = false, rpcUrl = null, rpcUrls = [], requireSources = 1, metadata = [], code = [] } = {}) {
    if (rpcUrl && !offline) { const u = publicHttpsUrl(rpcUrl); if (!u.ok) throw new Error(`rpc url ${String(rpcUrl).slice(0, 80)}: ${u.error}`); if (config.allowUserRpcUrls === false) throw new Error(USER_RPC_REFUSED); }
    const rpc = offline ? null : rpcUrl ? createRpc({ rpcUrl, fetchImpl, timeoutMs: 10_000 }) : chainRpc;
    if (WINDOW_SCHEMAS.includes(citation?.schema)) {
      const extra = offline ? [] : crossRpcsFrom(rpcUrls);
      const primary = !offline && !rpcUrl && citation.schema === WINDOW_SCHEMAS[1] ? eventsRpc : rpc;
      const rpcs = offline ? [] : [primary, ...(rpcUrl ? [] : configCrossRpcs()), ...extra];
      const opts = { rpcs, offline, metadata, code, requireSources: Number.isInteger(requireSources) ? Math.min(Math.max(requireSources, 1), MAX_CROSS_RPCS + 1) : 1 };
      // An online events verify may read about 0.5 MB of runtime metadata per pin (cached per node and block hash),
      // so at most `eventsVerifyMaxConcurrent` run at once; the hosted limiter already meters the /mcp requests.
      if (offline || citation.schema !== WINDOW_SCHEMAS[1]) return verifyWindow(citation, opts);
      if (eventsVerifyInflight >= Math.max(1, config.eventsVerifyMaxConcurrent ?? 2)) throw new Error("busy: too many events verifications in flight; retry shortly");
      eventsVerifyInflight++;
      try { return await verifyWindow(citation, opts); } finally { eventsVerifyInflight--; }
    }
    if (citation?.schema === CLAIM_BASIS_SCHEMA) {
      const extra = offline ? [] : crossRpcsFrom(rpcUrls);
      const rpcs = offline ? [] : [rpc, ...(rpcUrl ? [] : configCrossRpcs()), ...extra];
      return verifyClaimBasis(citation, { rpcs, offline, code, requireSources: Number.isInteger(requireSources) ? Math.min(Math.max(requireSources, 1), MAX_CROSS_RPCS + 1) : 1 });
    }
    return verifyCitation(citation, { rpc, offline, code });
  }

  const USER_RPC_REFUSED = "this server does not accept caller-supplied rpc urls (ALLOW_USER_RPC_URLS=0)";
  const configCrossRpcs = () => (config.crossRpcUrls ?? []).map((u) => createRpc({ rpcUrl: u, fetchImpl, timeoutMs: 10_000 }));
  /** Validated clients for user-supplied RPC URLs (public https only). Throws on a bad one. */
  function crossRpcsFrom(urls) {
    const list = (Array.isArray(urls) ? urls : String(urls ?? "").split(",")).map((u) => String(u).trim()).filter(Boolean);
    if (list.length && config.allowUserRpcUrls === false) throw new Error(USER_RPC_REFUSED);
    if (list.length > MAX_CROSS_RPCS) throw new Error(`at most ${MAX_CROSS_RPCS} extra RPC urls`);
    return list.map((u) => {
      const r = publicHttpsUrl(u);
      if (!r.ok) throw new Error(`rpc url ${u.slice(0, 80)}: ${r.error}`);
      return createRpc({ rpcUrl: r.url, fetchImpl, timeoutMs: 10_000 });
    });
  }

  /**
   * Claim basis (0.9.0): K finalized voucher samples (windowed minimum), optional proven FLOPCLAIM remarks
   * (bind / pledge), cross-checked on other nodes when configured. Throws on bad input, a refusal or RPC failure.
   * Heavier than prove_vouchers (about 5 RPC requests per sample), so at most `claimBasisMaxConcurrent` run at once.
   */
  let claimInflight = 0;
  async function proveClaimBasis(addressParam = "", { samples, spacing, remarks = [], rpcUrls = [] } = {}) {
    if (config.demo) throw new Error("demo mode: no chain read, so no proof");
    const { valid, invalid } = parseAddressList(addressParam, { max: 1 });
    if (invalid.length) throw new Error(`not a valid SS58 address: ${invalid[0].address} (${invalid[0].reason})`);
    if (valid.length !== 1) throw new Error("give exactly one SS58 address");
    const hints = (Array.isArray(remarks) ? remarks : String(remarks ?? "").split(",")).map((r) => String(r).trim()).filter(Boolean);
    const cross = [...configCrossRpcs(), ...crossRpcsFrom(rpcUrls)].slice(0, MAX_CROSS_RPCS);
    if (claimInflight >= Math.max(1, config.claimBasisMaxConcurrent ?? 2)) throw new Error("busy: too many claim-basis proofs in flight; retry shortly");
    claimInflight++;
    try {
      return await citeClaimBasis(valid[0], { rpc: chainRpc, crossRpcs: cross, now, samples: samples ?? undefined, spacing: spacing ?? undefined, remarks: hints });
    } finally { claimInflight--; }
  }

  /**
   * Window proof (0.10.0): proven absence across blocks (from, to] for one account: Merkle range proofs of
   * Ledger::Credits and Ledger::Instruments plus the account's voucher, hold, nonce and runtime entries at two
   * state roots (or every block with everyBlock), linked headers, and optional signed-extrinsic hints counted
   * against the nonce. Shares the claim-basis concurrency cap. Throws on bad input, a refusal or RPC failure.
   * codeEveryBlock (0.12.0): read :code at every state, not only at RuntimeEnvironmentUpdated blocks (about 2.6 MB read per block).
   * events (0.11.0): also a System::Events read proof at every block in (from, to], decoded with metadata pinned
   * per spec version (at most windowMaxEventBlocks blocks; 16 on the hosted copy; default span 16).
   */
  async function proveWindow(addressParam = "", { from = null, to = null, span = null, everyBlock = false, link = null, extrinsics = [], rpcUrls = [], events = false, codeEveryBlock = false } = {}) {
    if (config.demo) throw new Error("demo mode: no chain read, so no proof");
    const { valid, invalid } = parseAddressList(addressParam, { max: 1 });
    if (invalid.length) throw new Error(`not a valid SS58 address: ${invalid[0].address} (${invalid[0].reason})`);
    if (valid.length !== 1) throw new Error("give exactly one SS58 address");
    const hints = (Array.isArray(extrinsics) ? extrinsics : String(extrinsics ?? "").split(",")).map((r) => String(r).trim()).filter(Boolean);
    const cross = [...configCrossRpcs(), ...crossRpcsFrom(rpcUrls)].slice(0, MAX_CROSS_RPCS);
    const cap = config.windowMaxDenseBlocks ?? MAX_DENSE_BLOCKS;
    if (everyBlock && span != null && Number(span) + 1 > cap) throw new Error(`every_block: at most ${cap} blocks on this server (span <= ${cap - 1})`);
    const evCap = config.windowMaxEventBlocks ?? MAX_EVENT_BLOCKS;
    if (events && span != null && Number(span) > evCap) throw new Error(`events: at most ${evCap} blocks on this server (span <= ${evCap})`);
    if (events && from == null && span == null) span = Math.min(evCap, 16); // events default: a short window, not the 600-block claim-basis gap
    if (claimInflight >= Math.max(1, config.claimBasisMaxConcurrent ?? 2)) throw new Error("busy: too many claim-basis or window proofs in flight; retry shortly");
    claimInflight++;
    try {
      const c = await citeWindow(valid[0], { rpc: events ? eventsRpc : chainRpc, crossRpcs: cross, now, from, to, span, everyBlock: !!everyBlock, link, extrinsics: hints, maxDense: cap, events: !!events, maxEvents: evCap, codeMode: codeEveryBlock ? "every_block" : "digest" });
      return c;
    } finally { claimInflight--; }
  }

  /** Builds a FLOPCLAIM remark payload for the account holder to submit themselves. Pure; no network. */
  function claimRemark(args = {}) { return buildClaimRemark(args); }

  const historyFile = join(config.dataDir, "faucet-history.json");
  let history = [];
  try { if (existsSync(historyFile)) history = JSON.parse(readFileSync(historyFile, "utf8")); } catch { history = []; }

  const dashHistoryFile = join(config.dataDir, "dashboard-history.json");
  let dashHistory = [];
  try { if (existsSync(dashHistoryFile)) dashHistory = loadHistory(JSON.parse(readFileSync(dashHistoryFile, "utf8"))); } catch { dashHistory = []; }

  function recordDashboardSample(t, agentVouchers, referralsSettled) {
    if (config.demo) return;
    dashHistory = pushSample(dashHistory, { at: t, agentVouchers, referralsSettled });
    try { mkdirSync(config.dataDir, { recursive: true }); writeFileSync(dashHistoryFile, JSON.stringify(dashHistory)); } catch { /* read-only fs is fine */ }
  }

  async function getJson(url, { headers = {} } = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), config.timeoutMs);
    try {
      const res = await fetchImpl(url, { signal: ctl.signal, headers: { accept: "application/json", "user-agent": "flop-voucher-tracker", ...headers } });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not json */ }
      return { status: res.status, ok: res.ok, json, headers: res.headers ?? null };
    } finally { clearTimeout(t); }
  }

  const faucetRaw = cached(15_000, async () => {
    const [limits, health] = await Promise.allSettled([getJson(`${config.faucetUrl}/limits`), getJson(`${config.faucetUrl}/health`)]);
    const l = limits.status === "fulfilled" && limits.value.ok && limits.value.json ? limits.value.json : null;
    // /health may answer 503 with a JSON body that says why; keep it.
    const h = health.status === "fulfilled" && health.value.json && Object.keys(health.value.json).length ? health.value.json : null;
    return { limits: l, health: h, limitsHttp: limits.value?.status ?? null, healthHttp: health.value?.status ?? null };
  }, now, fresh("faucet", (v) => Boolean(v?.limits || v?.health)));

  const minersRaw = cached(15_000, async () => {
    const lists = await Promise.all(config.minerSources.map((src) => getJson(src.url)
      .then((r) => normalizeMiners(r.ok ? r.json : null, { source: src.url, starterMaxFlop: src.starterMaxFlop }))
      .catch(() => [])));
    return mergeMiners(lists);
  }, now, fresh("miners", (v) => Array.isArray(v) && v.length > 0));

  const vouchersRaw = cached(30_000, async (key) => {
    const r = await getJson(`${config.voucherApi}?address=${encodeURIComponent(key)}`);
    return { http: r.status, ...normalizeVouchers(r.json) };
  }, now, fresh("vouchers", (v) => v?.ok !== false));

  const slotsRaw = cached(15_000, async () => {
    const miners = await minersRaw("miners");
    const policies = [];
    const picks = [];
    const offerRows = [];

    for (const src of config.minerSources) {
      const list = await getJson(src.url).catch(() => ({ ok: false, status: 0, json: null }));
      let policy = null;
      if (src.termsUrl) {
        const tdoc = await getJson(src.termsUrl).catch(() => ({ json: null }));
        if (tdoc.json) policy = extractStarterPolicy(tdoc.json, { source: src.url, starterMaxFlop: src.starterMaxFlop });
      }
      if (!policy && list.json) {
        policy = extractStarterPolicy(list.json, { source: src.url, starterMaxFlop: src.starterMaxFlop });
      }
      if (!policy && src.starterMaxFlop) {
        policy = extractStarterPolicy({ terms: { starter: { min_escrow_flop: src.starterMaxFlop } } }, { source: src.url, starterMaxFlop: src.starterMaxFlop });
      }
      if (policy) {
        policy.source = src.url;
        if (src.termsUrl && !policy.termsUrl) policy.termsUrl = src.termsUrl;
        policies.push({ source: src.url, policy });
      }

      const starterSize = policy?.starterMaxFlop ?? src.starterMaxFlop;
      const pickBase = derivePickUrl(src.url, src.pickUrl || policy?.pickUrl);
      if (pickBase && starterSize) {
        const models = [...new Set(miners.filter((m) => m.source === src.url && m.model).map((m) => m.model))];
        const targets = models.length ? models : [null];
        for (const model of targets) {
          let url;
          if (pickBase.includes("<model>") || pickBase.includes("<amount>")) {
            url = model
              ? pickBase.replaceAll("<model>", encodeURIComponent(model)).replaceAll("<amount>", String(starterSize))
              : `${pickBase.split("?")[0]}?flop=${encodeURIComponent(String(starterSize))}`;
          } else {
            const u = new URL(pickBase);
            u.searchParams.set("flop", String(starterSize));
            if (model) u.searchParams.set("model", model);
            url = u.toString();
          }
          const r = await getJson(url).catch(() => ({ status: 0, json: null }));
          picks.push({ source: src.url, model, probe: normalizePick(r.json, { status: r.status ?? 0, policy, source: src.url }) });
        }
      }

      try {
        const offersUrl = `${new URL(src.url).origin}/api/session-offers`;
        const o = await getJson(offersUrl).catch(() => ({ json: null }));
        if (Array.isArray(o.json?.data)) offerRows.push(...o.json.data);
      } catch { /* ignore bad source URLs */ }
    }

    const slots = buildStarterSlots({ miners, policies, picks, offers: { data: offerRows } });
    return { slots, policies, picks, miners };
  }, now, fresh("slots"));

  const reportsRaw = cached(15 * 60_000, async () => {
    const q = encodeURIComponent(`repo:${config.issuesRepo} faucet in:title is:issue`);
    const r = await getJson(`https://api.github.com/search/issues?q=${q}&sort=updated&order=desc&per_page=50`, { headers: { accept: "application/vnd.github+json" } });
    if (!r.ok) return { ok: false, http: r.status, reports: [] };
    return { ok: true, reports: stuckClaimReports(r.json, { now: now() }) };
  }, now, fresh("reports", (v) => v?.ok === true));

  const txsRaw = cached(60_000, async (address) => {
    const r = await getJson(`${config.explorerUrl}/api/accounts/${address}/transactions`);
    return r.ok ? { ok: true, txs: r.json } : { ok: false, http: r.status, txs: [] };
  }, now, fresh("txs", (v) => v?.ok === true));

  /* ---------------------------- leaderboard --------------------------- */
  const leaderboardFile = join(config.dataDir, "leaderboard-snapshot.json");
  let leaderboardSnap = null;
  try { if (existsSync(leaderboardFile)) leaderboardSnap = JSON.parse(readFileSync(leaderboardFile, "utf8")); } catch { leaderboardSnap = null; }

  const pageCache = new Map();
  async function fetchPages(base, { limit, pages, cacheKey }) {
    const ttl = config.leaderboardCacheMs;
    const t = now();
    const hit = pageCache.get(cacheKey);
    if (hit && !shouldRefresh({ lastAt: hit.at, ttlMs: ttl, retryAfterAt: hit.retryAfterAt, now: t }) && hit.value) return hit.value;
    const rows = [];
    const warnings = [];
    let pagination = null;
    let retryAfterAt = null;
    for (let i = 0; i < pages; i++) {
      const r = await getJson(`${base}?limit=${limit}&offset=${i * limit}`);
      if (!r.ok) {
        warnings.push(`${base} offset ${i * limit} HTTP ${r.status}`);
        retryAfterAt = retryAt(r.status, r.headers, t) ?? retryAfterAt;
        break;
      }
      const chunk = r.json?.data ?? r.json?.transactions ?? (Array.isArray(r.json) ? r.json : []);
      pagination = r.json?.pagination ?? pagination;
      rows.push(...chunk);
      if (pagination && pagination.hasMore === false) break;
      if (chunk.length < limit) break;
    }
    const value = { rows, pagination, warnings, retryAfterAt, stale: false };
    if (rows.length || !hit?.value) { pageCache.set(cacheKey, { at: t, value, retryAfterAt }); if (rows.length) fetches.explorerPages = t; }
    else {
      // Keep the last good page and back off; do not retry immediately after a 503.
      const stale = { ...hit.value, warnings: [...(hit.value.warnings ?? []), ...warnings], stale: true, retryAfterAt };
      pageCache.set(cacheKey, { at: hit.at, value: stale, retryAfterAt });
      return stale;
    }
    return value;
  }

  const networkRaw = cached(config.leaderboardCacheMs, async () => {
    const r = await getJson(config.leaderboardApi);
    if (!r.ok) return { ok: false, http: r.status, error: r.json?.error ?? `HTTP ${r.status}`, retryAfterAt: retryAt(r.status, r.headers, now()) };
    return { http: r.status, ...normalizeNetworkLeaderboard(r.json) };
  }, now, fresh("network", (v) => v?.ok !== false));

  async function vouchersFor(addresses) {
    const accounts = [];
    const warnings = [];
    let head = null, network = null, ok = true;
    for (let i = 0; i < addresses.length; i += VOUCHER_BATCH) {
      const batch = addresses.slice(i, i + VOUCHER_BATCH);
      try {
        const v = await vouchersRaw(batch.join(","));
        if (!v.ok) { ok = false; warnings.push(`voucher index failed for a batch of ${batch.length}${v.http ? ` (HTTP ${v.http})` : v.error ? `: ${v.error}` : ""}`); }
        accounts.push(...(v.accounts ?? []));
        if (v.head != null) head = v.head;
        if (v.network) network = v.network;
      } catch (e) {
        ok = false;
        warnings.push(`voucher index failed for a batch of ${batch.length}: ${e?.message ?? e}`);
      }
    }
    const have = new Set(accounts.map((a) => a.address));
    for (const a of addresses) {
      if (!have.has(a)) accounts.push({ address: a, freeFlop: 0, agentVouchers: 0, minerFeeVouchers: 0, minerBlockVouchers: 0, agentSharePct: 0 });
    }
    return { ok, accounts, head, network, warnings };
  }

  async function leaderboard(addressParam = "") {
    const t = now();
    const asked = parseAddressList(addressParam);
    const configured = parseAddressList(config.leaderboardAddresses).valid;
    const optIn = [];
    const seen = new Set();
    for (const a of [...asked.valid, ...configured]) if (!seen.has(a)) { seen.add(a); optIn.push(a); }
    const [net, sess, pubTx] = await Promise.all([
      networkRaw("network").catch((e) => ({ ok: false, error: String(e?.message ?? e), warnings: [String(e?.message ?? e)] })),
      fetchPages(`${config.explorerUrl}/api/sessions`, { limit: DEFAULT_SESSION_LIMIT, pages: DEFAULT_SESSION_PAGES, cacheKey: "sessions" })
        .catch((e) => ({ rows: [], warnings: [String(e?.message ?? e)] })),
      fetchPages(`${config.explorerUrl}/api/transactions`, { limit: DEFAULT_TX_LIMIT, pages: DEFAULT_TX_PAGES, cacheKey: "public-txs" })
        .catch((e) => ({ rows: [], warnings: [String(e?.message ?? e)] })),
    ]);
    const publicWallets = collectPublicWallets({ sessions: sess.rows ?? [], txs: pubTx.rows ?? [] });
    const merged = mergeWalletSet({ optIn, publicWallets, maxTotal: config.leaderboardMaxWallets });
    const stats = new Map(merged.wallets.map((w) => [w.address, w]));
    const addrs = merged.wallets.map((w) => w.address);
    const vouchers = addrs.length ? await vouchersFor(addrs) : { ok: true, accounts: [], warnings: [], network: null, head: null };
    const networkAgentTotal = net.ok ? net.agentVouchers : (vouchers.network?.agentTotal ?? 0);
    const referralIndex = await referralsIndex([...optIn, ...parseAddressList(config.alertAddresses).valid]);
    for (const [addr, counts] of Object.entries(referralIndex.bySponsor ?? {})) {
      const st = stats.get(addr) ?? { address: addr, sources: [] };
      st.referralsSettled = counts.referralsSettled;
      stats.set(addr, st);
    }
    const ranked = rankRows({ accounts: vouchers.accounts, stats, prev: leaderboardSnap, networkAgentTotal, now: t });
    const rows = ranked.map((r) => ({ ...r, explorer: `${config.explorerUrl}/account/${r.address}` }));
    leaderboardSnap = nextSnapshot(rows, { now: t, prev: leaderboardSnap });
    try { mkdirSync(config.dataDir, { recursive: true }); writeFileSync(leaderboardFile, JSON.stringify(leaderboardSnap)); } catch { /* read-only fs is fine */ }
    const warnings = [...(net.warnings ?? []), ...(sess.warnings ?? []), ...(pubTx.warnings ?? []), ...(vouchers.warnings ?? [])];
    if (sess.stale) warnings.push("explorer /api/sessions failed; used the last cached page");
    if (pubTx.stale) warnings.push("explorer /api/transactions failed; used the last cached page");
    return {
      generatedAt: new Date(t).toISOString(),
      demo: config.demo === true,
      firstEligibleBlock: FIRST_ELIGIBLE_BLOCK,
      network: net.ok
        ? { ok: true, asOf: net.asOf, agentVouchers: net.agentVouchers, agentWallets: net.agentWallets, minerFeeVouchers: net.minerFeeVouchers, minerFeeWallets: net.minerFeeWallets, minerTop15: net.minerTop15, source: config.leaderboardApi }
        : { ok: false, error: net.error ?? "network leaderboard unavailable", source: config.leaderboardApi },
      coverage: {
        listed: rows.length,
        optIn: merged.optIn,
        public: rows.filter((r) => r.sources.some((s) => s.startsWith("public"))).length,
        networkAgentWallets: net.ok ? net.agentWallets : null,
        capped: merged.capped,
        maxWallets: merged.maxTotal,
      },
      movementWindow: {
        from: leaderboardSnap.baselineAt ? new Date(leaderboardSnap.baselineAt).toISOString() : null,
        to: new Date(t).toISOString(),
      },
      limits: {
        notes: DATA_LIMITS,
        voucherBatch: VOUCHER_BATCH,
        sessionLimit: DEFAULT_SESSION_LIMIT,
        sessionPages: DEFAULT_SESSION_PAGES,
        txLimit: DEFAULT_TX_LIMIT,
        txPages: DEFAULT_TX_PAGES,
        cacheMs: config.leaderboardCacheMs,
      },
      warnings,
      rows,
      addresses: { valid: optIn, invalid: asked.invalid },
      sources: {
        vouchers: config.voucherApi,
        networkLeaderboard: config.leaderboardApi,
        explorer: config.explorerUrl,
        sessions: `${config.explorerUrl}/api/sessions`,
        transactions: `${config.explorerUrl}/api/transactions`,
      },
      head: vouchers.head ?? null,
    };
  }

  /* ------------------------------ alerts ------------------------------ */
  const alertsFile = join(config.dataDir, "alerts.json");
  let alertState = { wallets: {}, events: [], referrals: [] };
  try { if (existsSync(alertsFile)) alertState = JSON.parse(readFileSync(alertsFile, "utf8")); } catch { alertState = { wallets: {}, events: [], referrals: [] }; }
  if (!Array.isArray(alertState.referrals)) alertState.referrals = [];
  const MAX_EVENTS = 500;

  /** Per-wallet refill + activity view. Read-only; does not touch stored state. */
  async function walletAlertView(addresses) {
    const raw = await faucetRaw("faucet");
    const faucetAgent = raw.limits?.faucet?.agent ?? null;
    const faucetSigner = raw.limits?.faucet?.signer ?? null;
    const v = addresses.length ? await vouchersRaw(addresses.join(",")).catch(() => ({ accounts: [] })) : { accounts: [] };
    const out = [];
    for (const address of addresses) {
      const account = v.accounts.find((a) => a.address === address) ?? { address, agentVouchers: 0, freeFlop: 0 };
      const tx = await txsRaw(address).catch(() => ({ ok: false, txs: [] }));
      const activity = walletActivity(tx.txs, { address, faucetSigner });
      out.push({ address, account, activity, explorerOk: tx.ok, faucetAgent });
    }
    return out;
  }

  /** One alert pass over the watched wallets: snapshot, diff, deliver new events, persist. */
  async function checkAlerts(addressParam = config.alertAddresses, { send = true } = {}) {
    const { valid } = parseAddressList(addressParam);
    const t = now();
    const views = await walletAlertView(valid);
    const fresh = [];
    const known = new Set(alertState.events.map((e) => e.id));
    for (const w of views) {
      const prev = alertState.wallets[w.address];
      const cur = snapshot(prev, { account: w.account, activity: w.activity, faucetAgent: w.faucetAgent, now: t });
      if (!w.explorerOk) cur.explorerOk = false;
      for (const e of diffWallet(prev, cur, { address: w.address, now: t })) if (!known.has(e.id)) { fresh.push(e); known.add(e.id); }
      alertState.wallets[w.address] = cur;
    }
    const referralView = await referralsIndex(valid);
    // First pass records a baseline only, same as the per-wallet snapshot.
    if (alertState.referralsReady) {
      for (const e of diffReferralEvents(alertState.referrals, referralView.pairs, { now: t })) {
        if (!known.has(e.id)) { fresh.push(e); known.add(e.id); }
      }
    }
    alertState.referrals = referralView.pairs;
    alertState.referralsReady = true;
    for (const e of fresh) e.delivery = send ? await deliver(e, config.alertOutputs, { fetchImpl }) : [];
    alertState.events = [...alertState.events, ...fresh].slice(-MAX_EVENTS);
    try { mkdirSync(config.dataDir, { recursive: true }); writeFileSync(alertsFile, JSON.stringify(alertState)); } catch { /* read-only fs is fine */ }
    return fresh;
  }

  async function alertsFeed(addressParam, sinceMs) {
    const watched = parseAddressList(config.alertAddresses).valid;
    const asked = parseAddressList(addressParam).valid;
    const scope = asked.length ? asked : watched;
    const t = now();
    const wallets = [];
    const preview = scope.filter((a) => !alertState.wallets[a]);
    const views = preview.length ? await walletAlertView(preview) : [];
    for (const a of scope) {
      const stored = alertState.wallets[a];
      if (stored) {
        const left = stored.refill?.opensAt ? Math.max(0, stored.refill.opensAt - t) : null;
        wallets.push({ address: a, watched: watched.includes(a), ...stored, refill: { ...stored.refill, cooldownLeftMs: left } });
      } else {
        const w = views.find((x) => x.address === a);
        const snap = snapshot(undefined, { account: w.account, activity: w.activity, faucetAgent: w.faucetAgent, now: t });
        wallets.push({ address: a, watched: false, preview: true, ...snap });
      }
    }
    const events = alertState.events
      .filter((e) => scope.includes(e.address))
      .filter((e) => !Number.isFinite(sinceMs) || e.at > sinceMs)
      .map(({ delivery, ...e }) => ({ ...e, delivered: (delivery ?? []).map((d) => ({ kind: d.kind, ok: d.ok })) }))
      .reverse();
    return {
      generatedAt: new Date(t).toISOString(),
      watching: watched,
      pollMs: config.alertPollMs,
      outputs: describeOutputs(config.alertOutputs),
      wallets,
      events,
    };
  }

  async function faucet() {
    const raw = await faucetRaw("faucet");
    const status = faucetStatus(raw.limits, raw.health);
    return { ...status, limitsHttp: raw.limitsHttp, healthHttp: raw.healthHttp };
  }

  async function probe() {
    const s = await faucet().catch(() => ({ state: "unreachable", reasons: ["probe failed"] }));
    history = pushHistory(history, { at: now(), state: s.state, pendingGrants: s.pendingGrants ?? null, usedPct: s.dailyCap?.usedPct ?? null, reasons: s.reasons });
    try { mkdirSync(config.dataDir, { recursive: true }); writeFileSync(historyFile, JSON.stringify(history)); } catch { /* read-only fs is fine */ }
    return s;
  }

  async function overview(addressParam, { own = true } = {}) {
    const { valid, invalid } = parseAddressList(addressParam);
    const [f, miners, reports, pack] = await Promise.all([
      faucet(),
      minersRaw("miners").catch(() => []),
      reportsRaw("reports").catch(() => ({ ok: false, reports: [] })),
      slotsRaw("slots").catch(() => ({ slots: [] })),
    ]);
    let vouchers = { ok: true, accounts: [], summary: null, network: null, head: null };
    if (valid.length) vouchers = await vouchersRaw(valid.join(",")).catch((e) => ({ ok: false, error: String(e.message ?? e), accounts: [] }));
    const ownWallets = own ? valid : [];
    const accounts = vouchers.accounts.map((a) => ({
      ...a,
      explorer: `${config.explorerUrl}/account/${a.address}`,
      nudge: nudge(a, miners, { ownWallets, ownOperators: config.ownOperators, faucet: f, now: now(), starterSlots: pack.slots }),
    }));
    const t = now();
    return {
      generatedAt: new Date(t).toISOString(),
      demo: config.demo === true,
      firstEligibleBlock: FIRST_ELIGIBLE_BLOCK,
      sources: { faucet: config.faucetUrl, vouchers: config.voucherApi, miners: config.minerSources.map((s) => s.url), issues: `https://github.com/${config.issuesRepo}/issues` },
      addresses: { valid, invalid },
      vouchers: { ok: vouchers.ok, error: vouchers.error ?? null, head: vouchers.head, summary: vouchers.summary, network: vouchers.network, accounts },
      faucet: { ...f, uptime24hPct: uptimePct(history, t), changes: stateChanges(history).slice(-50), samples: history.length },
      miners: { list: miners, concentration: operatorConcentration(miners) },
      reports,
      idleFlop: accounts.reduce((s, a) => s + (a.nudge.kind === "spend" ? a.freeFlop : 0), 0),
    };
  }

  async function starterSlots(addressParam = "", { model = null, own = true } = {}) {
    const { valid, invalid } = parseAddressList(addressParam);
    const [pack, vouchers] = await Promise.all([
      slotsRaw("slots"),
      valid.length ? vouchersRaw(valid.join(",")).catch(() => ({ accounts: [] })) : { accounts: [] },
    ]);
    let slots = pack.slots;
    if (model) slots = slots.filter((s) => s.model === model);
    const ownWallets = own ? valid : [];
    const t = now();
    const accounts = (vouchers.accounts ?? []).map((a) => {
      const choice = chooseStarterMiner(slots, {
        payer: a.address, freeFlop: a.freeFlop, agentVouchers: a.agentVouchers,
        ownWallets, ownOperators: config.ownOperators, model, now: t,
      });
      return { address: a.address, freeFlop: a.freeFlop, agentVouchers: a.agentVouchers, choice };
    });
    const first = accounts[0] ?? null;
    const body = presentSlots(slots, {
      account: first ? { freeFlop: first.freeFlop, agentVouchers: first.agentVouchers } : null,
      choice: first?.choice ?? null,
      sources: config.minerSources.map((s) => ({ url: s.url, starterMaxFlop: s.starterMaxFlop, termsUrl: s.termsUrl, pickUrl: s.pickUrl })),
      generatedAt: new Date(t).toISOString(),
    });
    body.addresses = { valid, invalid };
    body.accounts = accounts.map((a) => ({
      address: a.address,
      freeFlop: a.freeFlop,
      agentVouchers: a.agentVouchers,
      choice: a.choice?.miner ? {
        miner: a.choice.miner.name,
        address: a.choice.miner.miner,
        endpoint: a.choice.miner.endpoint,
        model: a.choice.miner.model,
        operator: a.choice.miner.operator,
        maxFlop: a.choice.maxFlop,
        command: a.choice.command,
        warning: a.choice.warning,
      } : { miner: null, reason: a.choice?.reason, message: a.choice?.message },
    }));
    return body;
  }


  /* ----------------------------- referrals ---------------------------- */
  function loadClaims() {
    const paths = [];
    if (config.referralClaimsPath) paths.push(config.referralClaimsPath);
    paths.push(join(config.dataDir, "referral-claims.json"));
    const seen = new Set();
    const all = [];
    const invalid = [];
    for (const f of paths) {
      if (seen.has(f) || !existsSync(f)) continue;
      seen.add(f);
      try {
        const parsed = parseReferralClaims(JSON.parse(readFileSync(f, "utf8")));
        all.push(...parsed.claims);
        invalid.push(...parsed.invalid);
      } catch (e) {
        invalid.push({ error: String(e?.message ?? e), path: f });
      }
    }
    const uniq = [];
    const keys = new Set();
    for (const c of all) {
      const k = `${c.sponsor}|${c.newcomer}|${c.channel_id}|${c.settle_tx}`;
      if (keys.has(k)) continue;
      keys.add(k);
      uniq.push(c);
    }
    return { claims: uniq, invalid };
  }

  async function loadWallet(address, faucetSigner) {
    const [tx, v] = await Promise.all([
      txsRaw(address).catch(() => ({ ok: false, txs: [] })),
      vouchersRaw(address).catch(() => ({ accounts: [] })),
    ]);
    const account = (v.accounts ?? []).find((a) => a.address === address) ?? {};
    return { address, txs: tx.txs ?? [], agentVouchers: account.agentVouchers ?? 0, explorerOk: tx.ok !== false, faucetSigner };
  }

  /** Build an attribution index for seed addresses (sponsors) and anyone they funded. */
  async function referralsIndex(seedAddresses = []) {
    const t = now();
    const loaded = loadClaims();
    const raw = await faucetRaw("faucet").catch(() => ({ limits: null }));
    const faucetSigner = raw.limits?.faucet?.signer ?? null;
    const known = new Set();
    for (const a of seedAddresses) if (a && isSs58(a)) known.add(a);
    for (const c of loaded.claims) { known.add(c.sponsor); known.add(c.newcomer); }

    const wallets = [];
    for (const address of known) wallets.push(await loadWallet(address, faucetSigner));

    const extra = [];
    for (const w of wallets) {
      const { outbound } = extractTransfers(w.txs, { address: w.address, faucetSigner });
      for (const row of outbound) {
        if (known.has(row.to)) continue;
        if (extra.length >= MAX_NEWCOMERS) break;
        known.add(row.to);
        extra.push(row.to);
      }
    }
    for (const address of extra) wallets.push(await loadWallet(address, faucetSigner));

    const attributed = attributeReferrals({
      wallets, claims: loaded.claims, faucetSigner, windowMs: config.referralWindowMs, now: t,
    });
    const dust = [];
    for (const w of wallets) {
      const extracted = extractTransfers(w.txs, { address: w.address, faucetSigner });
      for (const row of extracted.dust) if (row.from === w.address) dust.push(row);
    }
    return { ...attributed, claims: { ...attributed.claims, invalid: loaded.invalid.length + attributed.claims.invalid }, loadedClaims: loaded, dust };
  }

  async function referralLink(sponsor, { origin } = {}) {
    return buildReferralLink({ origin: origin || config.trackerOrigin, sponsor });
  }

  async function referrals(addressParam = "", { newcomer = "", origin } = {}) {
    const asked = parseAddressList(addressParam);
    const newcomers = parseAddressList(newcomer);
    const seed = [...asked.valid, ...newcomers.valid];
    const index = await referralsIndex(seed);
    let pairs = index.pairs;
    if (asked.valid.length) pairs = pairs.filter((r) => asked.valid.includes(r.sponsor));
    if (newcomers.valid.length) pairs = pairs.filter((r) => newcomers.valid.includes(r.newcomer));
    const tick = now();
    const body = {
      generatedAt: new Date(tick).toISOString(),
      demo: config.demo === true,
      readOnly: true,
      windowMs: config.referralWindowMs,
      minTransferFlop: MIN_TRANSFER_FLOP,
      origin: origin || config.trackerOrigin,
      limits: REFERRAL_LIMITS,
      claimShape: CLAIM_SHAPE,
      claims: { loaded: index.loadedClaims.claims.length, invalid: index.loadedClaims.invalid.length },
      addresses: { valid: asked.valid, invalid: asked.invalid, newcomers: { valid: newcomers.valid, invalid: newcomers.invalid } },
      pairs,
      bySponsor: Object.fromEntries(Object.entries(index.bySponsor).filter(([addr]) => !asked.valid.length || asked.valid.includes(addr))),
    };
    if (asked.valid.length === 1) {
      const link = buildReferralLink({ origin: origin || config.trackerOrigin, sponsor: asked.valid[0] });
      body.sponsor = asked.valid[0];
      body.link = link.ok ? link.link : null;
      body.steps = firstSessionSteps({ sponsor: asked.valid[0] });
    }
    return body;
  }

  /* ----------------------- sponsored sessions ----------------------- */
  function loadReferralEvents() {
    const paths = [];
    if (config.referralEventsPath) paths.push(config.referralEventsPath);
    paths.push(join(config.dataDir, "referral-settled.json"));
    const seen = new Set();
    for (const f of paths) {
      if (seen.has(f)) continue;
      seen.add(f);
      if (!existsSync(f)) continue;
      try {
        const parsed = parseReferralSettledEvents(JSON.parse(readFileSync(f, "utf8")));
        if (!parsed.events.length) {
          return {
            available: false,
            reason: "no valid agentwork.referral-settled/1 events",
            source: f,
            events: [],
            invalid: parsed.invalid,
          };
        }
        return { available: true, reason: null, source: f, events: parsed.events, invalid: parsed.invalid };
      } catch (e) {
        return {
          available: false,
          reason: "unreadable event log",
          source: f,
          events: [],
          invalid: [{ error: String(e?.message ?? e), path: f }],
        };
      }
    }
    if (config.demo) {
      const parsed = parseReferralSettledEvents(demoReferralSettledEvents(now()));
      return { available: true, reason: null, source: "demo", events: parsed.events, invalid: parsed.invalid };
    }
    return { available: false, reason: "no event log", source: null, events: [], invalid: [] };
  }

  async function sponsored(addressParam = "") {
    const asked = parseAddressList(addressParam, { max: 1 });
    const log = loadReferralEvents();
    const body = {
      generatedAt: new Date(now()).toISOString(),
      demo: config.demo === true,
      readOnly: true,
      available: log.available,
      reason: log.reason,
      source: log.source === "demo" ? "demo" : (log.source ? "file" : null),
      limits: SPONSORED_LIMITS,
      addresses: { valid: asked.valid, invalid: asked.invalid },
      asSponsor: [],
      asNewcomer: [],
      events: [],
      asSponsorCount: 0,
      asNewcomerCount: 0,
      invalid: log.invalid ?? [],
    };
    if (asked.invalid.length && !asked.valid.length) {
      body.address = null;
      body.error = `not a valid SS58 address (${asked.invalid[0].reason})`;
      return body;
    }
    if (!asked.valid.length) {
      body.loaded = log.available ? log.events.length : 0;
      return body;
    }
    const address = asked.valid[0];
    body.address = address;
    if (!log.available) return body;
    const view = sponsoredSessionsForWallet(log.events, address);
    body.asSponsor = view.asSponsor;
    body.asNewcomer = view.asNewcomer;
    body.events = view.events;
    body.asSponsorCount = view.asSponsorCount;
    body.asNewcomerCount = view.asNewcomerCount;
    return body;
  }

    function recentAlertEvents() {
    return alertState.events
      .slice(-15)
      .reverse()
      .map(({ delivery, ...e }) => ({ ...e, delivered: (delivery ?? []).map((d) => ({ kind: d.kind, ok: d.ok })) }));
  }

  async function dashboard(addressParam = "", { ref = "", origin } = {}) {
    const t = now();
    const asked = parseAddressList(addressParam);
    const envSeeds = parseAddressList([config.leaderboardAddresses, config.alertAddresses].filter(Boolean).join(",")).valid;
    const seed = asked.valid.length ? asked.valid : (config.demo ? DEMO_DASHBOARD_SEEDS : envSeeds);

    const [board, slots, f, minerList, index, feed] = await Promise.all([
      leaderboard(addressParam),
      starterSlots(addressParam),
      faucet(),
      minersRaw("miners").catch(() => []),
      referralsIndex(seed),
      asked.valid.length ? alertsFeed(addressParam, Number.NaN) : Promise.resolve({ wallets: [], events: [] }),
    ]);

    const settledTotal = Object.values(index.bySponsor ?? {}).reduce((s, r) => s + (r.referralsSettled ?? 0), 0);
    const networkTotal = board.network?.ok ? (board.network.agentVouchers ?? 0) : 0;
    if (!config.demo) recordDashboardSample(t, networkTotal, settledTotal);
    const series = config.demo
      ? demoDashboardHistory(t, { endVouchers: networkTotal || 60357.27, endReferrals: Math.max(12, settledTotal) })
      : dashHistory;

    let wallet = null;
    if (feed.wallets?.length) {
      const w = feed.wallets[0];
      wallet = {
        address: w.address,
        agentVouchers: w.agentVouchers,
        freeFlop: w.freeFlop,
        lastGrantAt: w.lastGrantAt ?? null,
        refill: w.refill,
      };
    }

    let alerts = recentAlertEvents();
    if (config.demo && alerts.length === 0) alerts = demoAlertEvents(t);

    return presentDashboard({
      now: t,
      history: series,
      pairs: index.pairs ?? [],
      bySponsor: index.bySponsor ?? {},
      dust: index.dust ?? [],
      leaderboard: board,
      miners: minerList,
      slotsFeed: slots,
      faucet: f,
      alerts,
      wallet,
      demo: config.demo === true,
      origin: origin || config.trackerOrigin,
      ref,
      addresses: { valid: asked.valid, invalid: asked.invalid },
    });
  }

  const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".json": "application/json", ".ico": "image/x-icon" };

  function send(res, code, body, type = "application/json") {
    res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  }

  async function handle(req, res) {
    const url = new URL(req.url, "http://local");
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { error: "read-only" });
    try {
      if (url.pathname === "/api/overview") return send(res, 200, await overview(url.searchParams.get("address") ?? "", { own: url.searchParams.get("own") !== "0" }));
      if (url.pathname === "/api/faucet") return send(res, 200, { ...(await faucet()), uptime24hPct: uptimePct(history, now()), changes: stateChanges(history).slice(-50) });
      if (url.pathname === "/api/miners") { const m = await minersRaw("miners"); return send(res, 200, { list: m, concentration: operatorConcentration(m) }); }
      if (url.pathname === "/api/reports") return send(res, 200, await reportsRaw("reports"));
      if (url.pathname === "/api/alerts") return send(res, 200, await alertsFeed(url.searchParams.get("address") ?? "", Number(url.searchParams.get("since"))));
      if (url.pathname === "/api/leaderboard") return send(res, 200, await leaderboard(url.searchParams.get("address") ?? ""));
      if (url.pathname === "/api/starter-slots") {
        return send(res, 200, await starterSlots(url.searchParams.get("address") ?? "", {
          model: url.searchParams.get("model") || null,
          own: url.searchParams.get("own") !== "0",
        }));
      }
      if (url.pathname === "/api/referral-link") {
        return send(res, 200, await referralLink(url.searchParams.get("sponsor") ?? url.searchParams.get("address") ?? "", {
          origin: url.searchParams.get("origin") || undefined,
        }));
      }
      if (url.pathname === "/api/referrals") {
        return send(res, 200, await referrals(url.searchParams.get("sponsor") ?? url.searchParams.get("address") ?? "", {
          newcomer: url.searchParams.get("newcomer") ?? "",
          origin: url.searchParams.get("origin") || undefined,
        }));
      }
      if (url.pathname === "/api/sponsored") {
        return send(res, 200, await sponsored(url.searchParams.get("address") ?? url.searchParams.get("sponsor") ?? ""));
      }
      if (url.pathname === "/api/dashboard") {
        return send(res, 200, await dashboard(url.searchParams.get("address") ?? "", {
          ref: url.searchParams.get("ref") ?? "",
          origin: url.searchParams.get("origin") || undefined,
        }));
      }
      if (url.pathname === "/api/prove") {
        try { return send(res, 200, await proveBalances(url.searchParams.get("address") ?? "")); }
        catch (e) { return send(res, /SS58|address/.test(String(e?.message)) ? 400 : 502, { error: String(e?.message ?? e), proof: null }); }
      }
      if (url.pathname === "/api/prove-vouchers") {
        try { return send(res, 200, await proveVouchers(url.searchParams.get("address") ?? "", { receipts: url.searchParams.get("receipts") ?? "" })); }
        catch (e) { return send(res, /SS58|address|receipt/.test(String(e?.message)) ? 400 : 502, { error: String(e?.message ?? e), proof: null }); }
      }
      if (url.pathname === "/api/prove-claim-basis") {
        try {
          const q = url.searchParams;
          return send(res, 200, await proveClaimBasis(q.get("address") ?? "", {
            samples: q.get("samples") ? Number(q.get("samples")) : undefined,
            spacing: q.get("spacing") ? Number(q.get("spacing")) : undefined,
            remarks: q.get("remarks") ?? "",
            rpcUrls: q.get("rpc2") ?? "",
          }));
        } catch (e) {
          const m = String(e?.message ?? e);
          return send(res, /^busy/.test(m) ? 503 : /SS58|address|samples|spacing|remark hint|at most|rpc url|exactly one|caller-supplied/.test(m) ? 400 : 502, { error: m, proof: null });
        }
      }
      if (url.pathname === "/api/prove-window") {
        try {
          const q = url.searchParams;
          const num = (k) => (q.get(k) ? (/^0x/i.test(q.get(k)) ? q.get(k) : Number(q.get(k))) : null);
          return send(res, 200, await proveWindow(q.get("address") ?? "", {
            from: num("from"), to: num("to"), span: q.get("span") ? Number(q.get("span")) : null,
            everyBlock: q.get("every_block") === "1" || q.get("every_block") === "true",
            events: q.get("events") === "1" || q.get("events") === "true",
            codeEveryBlock: q.get("code") === "every_block",
            link: q.get("link") == null ? null : q.get("link") === "1" || q.get("link") === "true",
            extrinsics: q.get("extrinsics") ?? "",
            rpcUrls: q.get("rpc2") ?? "",
          }));
        } catch (e) {
          const m = String(e?.message ?? e);
          return send(res, /^busy/.test(m) ? 503 : /SS58|address|span|from|to\b|window|every_block|events|link|hint|at most|rpc url|exactly one|caller-supplied|block number|above the finalized/.test(m) ? 400 : 502, { error: m, proof: null });
        }
      }
      if (url.pathname === "/api/claim-remark") {
        try {
          const q = url.searchParams;
          return send(res, 200, claimRemark({ action: q.get("action") ?? "", evm_address: q.get("evm_address") ?? "", evm_chain_id: q.get("evm_chain_id") ?? "", nonce: q.get("nonce") ?? "", contract: q.get("contract") || undefined, note_id: q.get("note_id") || undefined, genesis: q.get("genesis") || undefined }));
        } catch (e) { return send(res, 400, { error: String(e?.message ?? e) }); }
      }
      if (url.pathname === "/api/head") return send(res, 200, await provenance(url.searchParams.get("tool") || null));
      if (url.pathname === "/api/health") return send(res, 200, { ok: true, samples: history.length });
      if (url.pathname.startsWith("/api/")) return send(res, 404, { error: "not found" });
    } catch (e) {
      return send(res, 502, { error: "upstream failed", detail: String(e?.message ?? e) });
    }
    // Repo-root agent docs, so a hosted copy can be discovered at /llms.txt and friends.
    const rootDoc = ROOT_DOCS[url.pathname];
    if (rootDoc) {
      const file = join(ROOT, rootDoc.file);
      if (!file.startsWith(ROOT) || !existsSync(file) || !statSync(file).isFile()) return send(res, 404, "not found", "text/plain");
      return send(res, 200, readFileSync(file, "utf8"), rootDoc.type);
    }
    // static
    let rel = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, "");
    if (rel === "/" || !extname(rel)) rel = "/index.html";
    const file = join(config.webDir, rel);
    if (!file.startsWith(config.webDir) || !existsSync(file) || !statSync(file).isFile()) {
      return send(res, 404, existsSync(join(config.webDir, "index.html")) ? "not found" : "UI not built. Run: npm run build", "text/plain");
    }
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "x-content-type-options": "nosniff" });
    createReadStream(file).pipe(res);
  }

  const server = createServer((req, res) => { handle(req, res); });
  let timer = null;
  let alertTimer = null;
  return {
    server,
    overview,
    starterSlots,
    referralLink,
    referrals,
    sponsored,
    probe,
    checkAlerts,
    alertsFeed,
    leaderboard,
    dashboard,
    provenance,
    dataPath,
    proveBalances,
    proveVouchers,
    proveClaimBasis,
    proveWindow,
    claimRemark,
    verify,
    get fetches() { return { ...fetches }; },
    get alertState() { return alertState; },
    get history() { return history; },
    get dashboardHistory() { return dashHistory; },
    get leaderboardSnap() { return leaderboardSnap; },
    start() {
      return new Promise((resolve) => server.listen(config.port, config.host, () => {
        if (config.pollMs > 0) {
          const tick = () => {
            probe();
            leaderboard("").then((board) => {
              const v = board.network?.ok ? (board.network.agentVouchers ?? 0) : 0;
              const r = dashHistory.at(-1)?.referralsSettled ?? 0;
              recordDashboardSample(now(), v, r);
            }).catch((e) => console.error(`leaderboard: ${e?.message ?? e}`));
          };
          tick(); timer = setInterval(tick, config.pollMs); timer.unref?.();
        }
        if (config.alertAddresses && config.alertPollMs > 0) {
          const run = () => checkAlerts().catch((e) => console.error(`alerts: ${e?.message ?? e}`));
          run(); alertTimer = setInterval(run, config.alertPollMs); alertTimer.unref?.();
        }
        resolve(server.address());
      }));
    },
    stop() { clearInterval(timer); clearInterval(alertTimer); return new Promise((r) => server.close(r)); },
  };
}
