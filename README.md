# FLOP Voucher Tracker

A read-only dashboard and CLI for FLOP Testnet agents. It shows:

- **A public dashboard.** Network Agent vouchers and settled referrals over time, top earners and sponsors, pending vs rejected referral reasons, live miner and starter-slot availability with minimum escrow, faucet refill status for a looked-up wallet, a recent alerts feed, and a **Get your first voucher** CTA into the `?ref=` first-session flow. Default tab; also at `/dashboard`. Keyless: no wallet connect. Feed: `/api/dashboard`.
- **Agent vouchers per wallet.** Track up to 50 SS58 addresses at once: idle FLOP, Agent vouchers, share of the network total, and miner-fee vouchers.
- **Faucet health.** Live `/limits` and `/health` from the Testnet faucet, folded into one state (`open`, `degraded`, `closed`, `unreachable`) with plain reasons, the agent-lane rules, the rolling 24h cap, and a timeline of state changes from a probe every minute.
- **Stuck-claim reports.** Open faucet issues on `flop-labs/network` that match stuck-claim signals (503 busy, pending, unknown outcome, refused, `agent_spend_missing`). The faucet can say `open` while claims still stick, so the two are shown side by side.
- **A nudge to spend idle FLOP fairly.** Holding Testnet FLOP earns nothing. For each wallet the tracker says what to do next and picks the least-loaded miner that passes an independence check (no self-pay, no paying your own operator, no wash loops). It hands you a CLI command *template* to run yourself.
- **Wallet alerts.** Tells you when a wallet's faucet refill opens (24h after its last grant, once that grant was spent on a settled session), when a session settles and new Agent vouchers appear, and when a session times out instead. Sends to the console, a webhook, or an ntfy-style topic, and serves a feed at `/api/alerts`. Still keyless.
- **Public voucher leaderboard.** Ranks wallets by Agent vouchers, observed settled sessions, referrals settled and recent movement. A wallet is listed only if it is opted in or already visible on the public Testnet explorer. No wallet is highlighted. Feed: `/api/leaderboard`.
- **Starter-slot finder.** Before committing a first-grant spend, it lists which independent miners currently advertise starter sessions: size, model, usual min escrow, load, and remaining capacity when the operator publishes a count. Keyless and read-only.
- **Referral links.** A keyless `?ref=<sponsor>` landing (or `ref` on the CLI) walks a newcomer through a first session: claim the faucet, pick a 3.5 FLOP miner or an open starter slot, open as their own wallet, settle. Attribution is separate: a referral is settled only from public transfers plus a first settled session, never from the link alone, and never for a self-referral.
- **MCP server.** A stdio MCP server so an agent can call `check_wallet`, `get_vouchers`, `refill_status`, `recent_alerts`, `sponsored_sessions`, `starter_slots`, `leaderboard`, `referral_link` and `referrals`. Start it with `npx -y github:HuKiFl1/flop-voucher-tracker mcp`. Read-only and keyless, same rules as the rest of the tracker.

![Dashboard](docs/screenshots/dashboard-light.png)

![Dashboard, mobile](docs/screenshots/dashboard-mobile-light.png)

![Wallets](docs/screenshots/wallets-light.png)

![Leaderboard](docs/screenshots/leaderboard-light.png)

> Unofficial community tool, not affiliated with Flop Labs. Testnet FLOP has no monetary value. Vouchers record Testnet activity; any future Mainnet rewards need separate terms. Screenshots use demo data: public Substrate development keys and invented numbers.

## For agents

This repo ships machine-readable guides so an agent can discover and run the tracker without reading the whole README:

- [AGENTS.md](AGENTS.md) — commands, HTTP API, MCP config, safety rules and failure modes
- [SKILL.md](SKILL.md) — a short step-by-step skill (also at `skills/flop-voucher-tracker/SKILL.md`)
- [llms.txt](llms.txt) — a brief index of those docs

One-liner (Node 22.15+), using the public Substrate development key Alice as an example:

```sh
npx -y github:HuKiFl1/flop-voucher-tracker check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

To skip devDependencies (Vite, Playwright, and the rest of the UI toolchain):

```sh
NPM_CONFIG_OMIT=dev npx -y github:HuKiFl1/flop-voucher-tracker check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

### Hosted copy (no install)

A free public instance runs on Render at **https://flop-voucher-tracker.onrender.com** (dashboard, `/api/*`, `/llms.txt`, `/AGENTS.md`, `/SKILL.md`). It is read-only and keyless, sleeps after 15 minutes idle (the first request can take about a minute), and resets its history on restart.

Remote MCP, no setup: `claude mcp add --transport http flop-voucher-tracker https://flop-voucher-tracker.onrender.com/mcp`, or `{ "mcpServers": { "flop-voucher-tracker": { "url": "https://flop-voucher-tracker.onrender.com/mcp" } } }` in Cursor. If the instance is not answering, use `npx` above.

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/HuKiFl1/flop-voucher-tracker)

## Deploy your own

The button above deploys `render.yaml` as a free Render web service in a few clicks. It sets a 10 s finalized-head cache, a 30 requests/min per-client limit on `/mcp` and `/api/prove` (the public RPC answers 429 under load), and `REMOTE_MCP=1`. Details, limits and other hosts: [docs/hosting.md](docs/hosting.md).


## Why another FLOP tool

Several good community tools already exist. This one fills a different gap:

| Tool | What it does | Where this tracker differs |
| --- | --- | --- |
| `Blindripper/flop-inference-dashboard` | Single-wallet autopilot: creates a server-side wallet, claims and spends for you | Keyless and multi-wallet. Never holds a key; you keep your own claim and spend tooling |
| `0xnurrabby/flop-faucet-tracker` | Telegram alerts on faucet `/health` and `/limits` state changes | Adds stuck-claim issue reports next to the health state, per-wallet vouchers and spend nudges |
| `johnson2000888-bot/flop-agent-monitor`, `vivekpulukuri/flop-pilot` | Preflight or autopilot for one agent | A shared, read-only view of many wallets, plus a fairness checker |
| `joachimber/flop-testnet-miners`, `Tayadesu/flop-testnet-miners` | Miner lists and pick endpoints from one operator each | Merges several miner lists and shows operator concentration, so spend spreads across operators |
| `Makabeez/flop-devnet-board`, `tarikcaykara/flop-watch` | Devnet miner board; RPC and finality observability | Focused on the Testnet voucher campaign: vouchers, faucet lane and fair spend |

Things it does that we did not find elsewhere:

1. **Below-min-escrow detection and starter-slot discovery.** The agent lane's first grant is 1 FLOP, but most miners ask for 3.5–8.5 FLOP (or more), and the 10 FLOP refills need a finalized spend of the last grant. The tracker spots this deadlock, lists operators that advertise a one-off starter session (for example 0.9 FLOP for a new wallet that holds less than 3.5 FLOP), and will not point a wallet at a source that reports today's places are already taken.
2. **Fairness checks** (`checkSpend` in `src/core.mjs`): refuses self-pay, paying between your own tracked wallets, paying an operator you run, and paying back a miner that paid you in the last 7 days.
3. **Operator concentration** across merged miner lists, so agents do not all pile onto one fleet.

## Quick start

Needs Node.js 22.15 or later (local runtime execution uses `zlib.zstdDecompressSync`).

```sh
npm ci
npm run build        # builds the Arc UI page into web/dist
npm start            # http://127.0.0.1:8787  (live data)
npm run demo         # demo data, no network needed for the wallet numbers
```

Open the page, paste one or more SS58 addresses, press **Track**. Addresses stay in your browser and in the page URL (`?a=...`), so a link can be shared.

### CLI for agents and cron

```sh
node src/cli.mjs check 5F...,5G...          # JSON: faucet state, vouchers, refill, next step, sponsored sessions
node src/cli.mjs check 5F... --others       # addresses are not yours: skip the self-pay check between them
node src/cli.mjs alerts 5F...,5G...         # one alert pass (for cron): prints new events and refill status
node src/cli.mjs starter-slots              # which miners advertise starter sessions right now
node src/cli.mjs starter-slots 5F... --model qwen/qwen3-1.7b   # also choose a miner for this wallet
node src/cli.mjs leaderboard                # public board (opt-in env + explorer-visible wallets)
node src/cli.mjs leaderboard 5F...,5G...    # same, plus these opt-in addresses
node src/cli.mjs ref 5F... --origin https://host   # emit a ?ref=<sponsor> first-session link
node src/cli.mjs referrals 5F...            # settled and pending referrals for a sponsor
node src/cli.mjs sponsored 5F...            # counted sponsored sessions (fail closed if no event log)
node src/cli.mjs prove 5F... > citation.json # on-chain balance with a storage proof at the finalized block
node src/cli.mjs prove-vouchers 5F... > vouchers.json # voucher balances per leg with a storage proof (instrument set proven complete)
node src/cli.mjs prove-claim-basis 5F... --samples 5 --spacing 600 > basis.json # claim basis: window-minimum voucher sizing + proven FLOPCLAIM remarks
node src/cli.mjs prove-window 5F... --span 600 > window.json # proven absence across a block window (add --every-block for <= 120 blocks)
node src/cli.mjs prove-window 5F... --events --span 16 > events.json # plus System::Events at every block (credits that land and settle between samples)
node src/cli.mjs claim-remark --action bind --evm 0x... --evm-chain-id 998 --nonce 1   # build a remark payload to submit yourself (no network)
node src/cli.mjs verify citation.json       # exit 0 valid, 1 invalid, 3 retry (finality unchecked / not finalized)
node src/cli.mjs mcp                        # stdio MCP server (prints help on a terminal)
```

### HTTP API

All `GET`, JSON, cached for 15–30 s (issue search for 15 min).

| Route | Returns |
| --- | --- |
| `/api/overview?address=a,b&own=1` | everything the page shows |
| `/api/faucet` | faucet state, reasons, agent lane, cap, history of state changes |
| `/api/miners` | merged miner list and operator concentration |
| `/api/reports` | stuck-claim issue reports |
| `/api/alerts?address=a,b&since=<ms>` | refill status per wallet and recent alert events (newest first). Hook and topic URLs are masked |
| `/api/starter-slots?address=a&model=` | advertised starter sessions, load, remaining capacity when published, and an optional per-wallet choice. Never opens a session |
| `/api/leaderboard?address=a,b` | public Agent-voucher leaderboard (opt-in addresses unioned with explorer-visible wallets) |
| `/api/referral-link?sponsor=a&origin=` | keyless `?ref=` URL and first-session steps for one sponsor |
| `/api/referrals?sponsor=a&newcomer=b` | settled and pending referrals attributed from public transfers and optional claim records |
| `/api/sponsored?address=a` | counted sponsored sessions from an optional `agentwork.referral-settled/1` log (fail closed if no log) |
| `/api/dashboard?address=a&ref=` | public dashboard snapshot: voucher and referral series, leaderboards, miner and slot availability, faucet refill for a looked-up wallet, recent alerts, and a first-session CTA |
| `/api/prove?address=a,b` | storage-proof citation of on-chain balances (`System::Account`) at the finalized block; 400 for a bad address, 502 if the RPC fails (`proof: null`) |
| `/api/prove-vouchers?address=a&receipts=0x..,0x..` | voucher citation for one address: per-leg `Assets::Account` balances, holds, supply and optional pending receipts, proven at the finalized block; 400 for a bad address or receipt id, 502 if the RPC fails (`proof: null`) |
| `/api/prove-claim-basis?address=a&samples=&spacing=&remarks=<block:index,...>&rpc2=` | claim-basis citation for one address (0.9.0): K finalized voucher samples, window-minimum sizing, proven FLOPCLAIM remarks, binding and liens. 400 bad input, 503 busy (retry), 502 RPC failure (`proof: null`) |
| `/api/prove-window?address=a&from=&to=&span=&every_block=1&events=1&link=&extrinsics=<block:index,...>&rpc2=` | window citation for one address (0.10.0; `events=1` adds per-block `System::Events` proofs, 0.11.0, `window-proof@2`): proven absence across blocks (from, to] with Merkle range proofs at two or every finalized state root, linked headers, nonce-counted signed extrinsics. 400 bad input, 503 busy (retry), 502 RPC failure (`proof: null`) |
| `/api/claim-remark?action=&evm_address=&evm_chain_id=&nonce=&contract=&note_id=` | builds a FLOPCLAIM remark payload for you to submit yourself; no network, never signs. 400 bad input |
| `/api/head?tool=<name>` | finalized chain head (with `state_root`) and the tool's data path, the same `provenance` object MCP tools and the CLI attach |
| `/api/health` | `{ ok, samples }` liveness probe |
| `/llms.txt`, `/AGENTS.md`, `/SKILL.md` | agent docs from the repo root |

### Referral links

A sponsor shares `?ref=<their SS58>` (or the URL from `node src/cli.mjs ref`). The **First session** tab shows the newcomer the steps: claim the public agent faucet, pick a 3.5 FLOP miner or an open starter slot, open the session as their own wallet (`channel.agent`), and wait for settlement. The page never connects a wallet.

The link is only a guide. A referral is **settled** when public Testnet data shows:

1. A FLOP transfer of at least 0.5 FLOP from the sponsor to the newcomer.
2. The newcomer's first `computeChannel` open after that transfer, inside 7 days.
3. That session settled (Agent vouchers rose, or a claim record names a `settle_tx` that public data does not contradict).
4. The newcomer had no earlier sessions, and the pair is not a self-referral (same address, mutual funding, or the same first non-faucet funder).

One newcomer credits at most one sponsor. Counts are what this tracker has observed, not a lifetime total. Optional claim records live in `DATA_DIR/referral-claims.json` or `REFERRAL_CLAIMS`; see [docs/referral-claim.md](docs/referral-claim.md). Counted sponsored sessions from `agentwork.referral-settled/1` are a separate, fail-closed path (`REFERRAL_EVENTS` or `DATA_DIR/referral-settled.json`); see [docs/sponsored-sessions.md](docs/sponsored-sessions.md).

### MCP server

A stdio MCP server, built with the official TypeScript SDK, exposes the same read-only lookups to any MCP client. Tools:

| Tool | Arguments | Returns |
| --- | --- | --- |
| `check_wallet` | `address` | One-shot view: Agent vouchers, idle FLOP, faucet refill state, recommended next step, and sponsored sessions (fail closed if no log) |
| `get_vouchers` | `address` | Agent vouchers, idle FLOP and miner-fee vouchers for one SS58 address |
| `refill_status` | `address` | Faucet refill state: `cooldown`, `open`, `awaiting_settlement`, `needs_spend`, or `no_grant` |
| `recent_alerts` | `address`, `since?` | Alerts this tracker has already recorded for that wallet (unix ms or ISO time). Same source as `GET /api/alerts` |
| `sponsored_sessions` | `address` | Counted sponsored sessions from an optional `agentwork.referral-settled/1` log. Fail closed if no log is present |
| `prove_balance` | `address` | **Proven** on-chain balance and nonce: a storage-proof citation at the finalized block |
| `prove_vouchers` | `address`, `receipts?` | **Proven** voucher balances per leg (agent, miner fee, block reward), holds and network supply, plus optional pending receipts, as a voucher citation at the finalized block |
| `prove_claim_basis` | `address`, `samples?`, `spacing?`, `remarks?`, `rpc_urls?` | **Proven** claim basis (0.9.0): K voucher citations at K finalized blocks, the window-minimum Agent balance as the sizing figure, optional proven `FLOPCLAIM` remarks (bind / pledge) with binding and liens. Sizing input only: nothing on FLOP locks a voucher |
| `prove_window` | `address`, `from?`, `to?`, `span?`, `every_block?`, `events?`, `code_every_block?` (0.12.0), `link?`, `extrinsics?`, `rpc_urls?` | **Proven** absence across a block window (0.10.0; `events` adds per-block `System::Events` proofs decoded with pinned metadata, 0.11.0): Merkle range proofs at two (or every) finalized state roots, linked headers, nonce-counted signed extrinsics; `result.gap` is `empty`, `not_empty` or `empty_at_proven_blocks_only` |
| `claim_remark` | `action`, `evm_address`, `evm_chain_id`, `nonce`, `contract?`, `note_id?`, `genesis?` | Builds a `FLOPCLAIM` remark payload and call data for you to submit yourself from your own wallet. No network; never signs |
| `verify_citation` | `citation`, `offline?`, `rpc_url?`, `rpc_urls?`, `require_sources?` | Checks a citation (header hash, trie proof, then finality over RPC) and names every check |

This release also registers `starter_slots`, `leaderboard`, `referral_link` and `referrals`, wired to the matching `app` methods. All fifteen tools are read-only. Prefer `check_wallet` for a one-shot view.

| Tool | Arguments | Returns |
| --- | --- | --- |
| `starter_slots` | `address?`, `model?` | Which independent miners currently advertise a starter session, and an optional per-wallet choice. Never opens a session |
| `leaderboard` | `address?`, `limit?` | Public ranking of wallets by Agent vouchers, observed settled sessions and referrals settled (opt-in or explorer-visible wallets) |
| `referral_link` | `address`, `origin?` | A keyless `?ref=<sponsor>` first-session URL and the four newcomer steps |
| `referrals` | `address`, `newcomer?` | Settled and pending referrals for a sponsor, attributed from public transfers and optional claim records |

The MCP server never starts the HTTP listener, never signs, claims or spends, and never asks for a key. On a terminal, `flop-voucher-tracker-mcp` prints help and exits; pass `--serve` to force stdio. MCP clients that pipe stdin get the server automatically.

```sh
npx -y github:HuKiFl1/flop-voucher-tracker mcp
# equivalent:
npx -y -p github:HuKiFl1/flop-voucher-tracker flop-voucher-tracker-mcp
# or, from a checkout:
node bin/flop-voucher-tracker-mcp.mjs
```

#### Claude Desktop

Add this to the `mcpServers` object in Claude Desktop's config (`Claude → Settings → Developer → Edit Config`):

```json
{
  "mcpServers": {
    "flop-voucher-tracker": {
      "command": "npx",
      "args": ["-y", "github:HuKiFl1/flop-voucher-tracker", "mcp"]
    }
  }
}
```

From a local checkout, use `"command": "node"` and `"args": ["./bin/flop-voucher-tracker-mcp.mjs"]` instead, with the checkout as the command's working directory. The older `npx -y -p github:HuKiFl1/flop-voucher-tracker flop-voucher-tracker-mcp` form still works.

#### Cursor

In Cursor, open **Settings → MCP** and add the same server. A project-level `.cursor/mcp.json` looks like this:

```json
{
  "mcpServers": {
    "flop-voucher-tracker": {
      "command": "npx",
      "args": ["-y", "github:HuKiFl1/flop-voucher-tracker", "mcp"]
    }
  }
}
```


### Provenance (every tool and CLI output)

Every MCP tool result and every CLI JSON output carries a `provenance` object, so a verdict can be cited and rerun by block hash and time. Reading it:

```json
"provenance": {
  "read_at": "2026-12-01T15:19:01.219Z",
  "attempted_at": "2026-12-01T15:19:01.219Z",
  "block_number": 531321,
  "block_hash": "0xf777d3d4fc18b141a1001f63823c9651b6b5615460d4e05b8ef6db32b2c5860c",
  "state_root": "0x…",
  "block_time": "2026-12-01T15:18:52.000Z",
  "head": "finalized",
  "finality": { "rule": "finalized-only", "gadget": "AlephBFT", "reorg_depth_assumed": 0 },
  "source": "live-rpc",
  "status": "fresh",
  "cache_age_s": null,
  "refresh_interval_s": 6,
  "rpc": "https://testnet.flop.network",
  "error": null,
  "data_path": {
    "tool": "get_vouchers",
    "live": true,
    "sources": [
      { "name": "vouchers", "kind": "indexer", "what": "voucher index", "proven": false, "proof": null,
        "proof_reason": "voucher index (flopmesh /api/vouchers): …", "url": "https://flopmesh.com/api/vouchers",
        "refresh_interval_s": 30, "fetched_at": "2026-12-01T15:18:54.969Z", "age_s": 6.3 }
    ],
    "index_head": 531246,
    "index_lag_blocks": 75
  }
}
```

- `block_number`, `block_hash`: the chain head from the public FLOP Testnet JSON-RPC (`FLOP_RPC_URL`, default `https://testnet.flop.network`). `head` is always `finalized` (from `chain_getFinalizedHead`); since 0.7.0 there is no best-head fallback. `state_root` is that block's state root, bound to `block_hash` by hashing the header locally. `block_time` is the on-chain `Timestamp::Now` at that block, or `null` if it could not be read. `finality` states the rule (AlephBFT, reorg depth 0); see Storage proofs and finality.
- `read_at`: when that head was read (ISO UTC). `attempted_at`: when this answer tried to read it.
- `source`: `live-rpc` (read for this answer), `cache` (a head read within `refresh_interval_s`, `HEAD_CACHE_MS`, default 6 s; `cache_age_s` says how old), or `none`.
- `status`: `fresh`, `cached`, `stale` (the RPC failed; this is the last good head, with `error` and its age), `unknown` (the RPC failed and no head was ever read; every block field is `null`), or `not-read` (CLI `ref`, which makes no network calls). A head is never invented. A failed read is held for the refresh interval so a struggling node is not hammered, and a timeout (`RPC_TIMEOUT_MS`, default 5 s) does not trigger a second attempt.
- `data_path`: where the payload itself came from. The payload is **not** read from the RPC. It comes from public indexers, this tracker's stored state, or a local file. For each indexer source, `fetched_at` and `age_s` give the last good fetch in this process, and `refresh_interval_s` is the in-memory cache. When the payload carries the voucher index's own head, `index_head` and `index_lag_blocks` show how far the index trails the chain head.
- Input validation errors (a bad address) return before any read and carry no provenance. Tool errors after a read still include it.

### Storage proofs and finality (0.7.0)

**Finality rule.** FLOP Testnet authors blocks with BABE and finalizes them with **AlephBFT** (`pallet_aleph`); it does not run GRANDPA. The tracker reads only the node's **finalized** head (`chain_getFinalizedHead`) and never falls back to the best head. A finalized AlephBFT block is not reverted, so the **reorg depth assumed is 0** and no extra confirmations are added. If the node has no finalized head, `provenance.status` is `unknown` and no proof is issued. Every `provenance` carries `finality: { rule: "finalized-only", gadget: "AlephBFT", reorg_depth_assumed: 0 }`.

**What a block hash pins.** `provenance` now includes `state_root`. The header the node returns is SCALE-encoded and hashed (blake2-256) locally; it must equal the finalized hash, so `state_root` is bound to `block_hash`. A block hash and time alone do not prove what was read; the storage proof below does.

**Proven (on-chain storage):** `prove_balance` (MCP), `prove <ss58>` (CLI) and `GET /api/prove?address=` read `System::Account` (free, reserved, frozen, nonce) and `Timestamp::Now` with `state_getReadProof` at the finalized hash. The values are taken out of the proof itself (no separate `state_getStorage`), checked against the header's `state_root` before the citation is returned, and an account with no entry is **proven absent**. The citation is self-contained:

```json
{
  "schema": "flop-voucher-tracker/citation@1",
  "claim": "Storage values below are the state of finalized block #539549 (0x4d91…075a).",
  "chain": { "genesis_hash": "0x918a…d800", "spec_name": "flop-testnet", "spec_version": 1014042, "state_version": 1, "rpc": "https://testnet.flop.network" },
  "finality": { "rule": "finalized-only", "head": "finalized", "gadget": "AlephBFT (pallet_aleph); blocks are authored by BABE", "reorg_depth_assumed": 0, "note": "…" },
  "block": { "hash": "0x4d91…075a", "number": 539549, "parent_hash": "0x…", "state_root": "0x4c54…e2e1", "extrinsics_root": "0x…", "digest_logs": ["0x…"], "time": "2026-12-01T18:04:07.003Z" },
  "items": [
    { "kind": "timestamp_now", "storage": "Timestamp::Now", "key": "0xf0c3…fcbb", "value": "0x…", "decoded": { "ms": 1796148247003, "iso": "2026-12-01T18:04:07.003Z" } },
    { "kind": "system_account", "storage": "System::Account", "address": "5C…", "account_id": "0x…", "key": "0x26aa…", "value": "0x…", "decoded": { "nonce": 39576, "free": "66304501259975893459555830", "free_flop": "66304501.25997589345955583", "reserved": "0", "frozen": "0", "…": "…" } }
  ],
  "proof": ["0x…", "…"]
}
```

**Verify:** `verify_citation` (MCP) or `verify <citation.json|-> [--offline] [--metadata <file>] [--code <file>] [--chain-spec <file>] [--rpc <https url>]` (CLI).

1. Offline: the header fields must hash to `block.hash`; every storage key is re-derived from the item (`twox128` pallet/item prefix plus `blake2_128_concat(account_id)`, and the address must decode to `account_id`), never taken from the citation; the trie proof must give exactly `value` (or absence) under `block.state_root`; `decoded` must match the proven bytes; `block.time` must be the proven `Timestamp::Now`. Proof-node order, duplicates and extra nodes do not matter, but a missing node is an incomplete proof, never "absent".
2. Online (unless `--offline`): re-fetch the header **by hash** and compare its `state_root`, check genesis, check that the canonical hash at that height is the cited hash, and check the node's finalized head is at or above it. The RPC is the one you choose (`FLOP_RPC_URL` or `--rpc`), never the `chain.rpc` written inside the citation.

Verdicts: `valid` (terminal), `invalid` (terminal; names the failed check), `proof_valid_finality_unchecked` (offline, or the RPC failed or answered 429; retry), `not_finalized_on_node` (that node is behind; retry or ask another), `runtime_unavailable` (no node served the `:code` blob for re-execution; retry or pass `--code`), `chain_spec_unavailable` (no checked chain spec for that genesis; pass `--chain-spec`). CLI exit codes: 0 valid, 1 invalid, 3 retry. A verdict is about the cited block only. A citation of block N says nothing about the balance now; to cite now, prove again.

**Unproven (off-chain or indexer data):** the voucher index (an indexer's copy of the `Assets::Account` voucher balances; since 0.8.0 `prove_vouchers` proves the same numbers, see Voucher proofs), faucet `/limits` and `/health`, explorer transactions and sessions, miner lists, the leaderboard, stored alert state and local event logs. Each of these sources appears in `provenance.data_path.sources[]` with `proven: false`, `proof: null` and a `proof_reason`. `data_path.proven` is `true` only for `prove_balance`, `prove_vouchers` and `verify_citation`.

**Trust that remains.** Finality is taken from the RPC node you verify against; AlephBFT justifications are not checked by this tool. Decoding of `System::Account` is the 80-byte `AccountInfo` layout (nonce, consumers, providers, sufficients, then free, reserved, frozen, flags as u128), pinned to the executing `:code` hash proven at the cited state; since 0.13.0 that code is executed locally and its metadata must declare this layout (`storage_layout: verified_by_execution`, see Executed runtime and chain spec). A layout that does not match or parse, a cited state whose `:code` cannot be proven, or a chain spec with `codeSubstitutes` is refused.


### Voucher proofs (0.8.0)

**What the chain stores.** Vouchers are a Ledger "instrument" per earning leg (`agent`, `miner_inference_fee`, `miner_block_reward`), each minted into the Assets pallet under the same id. So an account's voucher balance is one storage entry, `Assets::Account(instrument, account)`, and it can be proven directly. 0.7.0 said credits are stored only per receipt, which was incomplete: `Ledger::Credits` holds *pending* per-receipt credits (it was empty at the blocks checked for this release), and settled credits are already in the balance.

**Prove:** `prove_vouchers` (MCP), `prove-vouchers <ss58> [--receipts 0xid,0xid]` (CLI) or `GET /api/prove-vouchers?address=&receipts=` returns a voucher citation (`schema: flop-voucher-tracker/voucher-citation@1`) from one `state_getReadProof` at the finalized block. It proves:

| Storage | Why |
| --- | --- |
| `Ledger::CounterForInstruments` and every `Ledger::Instruments(id)` | the leg set. Each descriptor must name this chain's genesis, legs must be distinct, and the number listed must equal the proven counter, so no leg can be left out |
| `Assets::Account(id, account)` per instrument | the account's voucher balance per leg; no entry is **proven absent**, i.e. 0 |
| `Holder::BalancesOnHold(id, account)` per instrument | vouchers on hold (escrow), reported separately, not added to the balance |
| `Assets::Asset(id)` per instrument | network supply and holder count per leg |
| `Ledger::CounterForCredits` | how many pending per-receipt credits exist chain-wide |
| `Ledger::Credits(id)` per listed receipt (optional, up to 64) | each pending credit: receipt hash, earning event, leg, instrument, beneficiary, units |

`vouchers` in the citation holds the answer: `agent_vouchers`, `legs.<leg>.{balance, balance_vouchers, balance_proof, on_hold, network_supply, network_holders}`, `receipts.{pending_by_leg, credits_in_state, unlisted_credits_in_state, complete}` and `completeness`. Amounts are base units (strings) and 18-decimal vouchers.

**Receipts.** Receipt ids are hints, for example from an indexer's `Ledger::Credited` events. A hint is never trusted: each is proven against the state root. A credit that pays another account, names an instrument that is not proven, claims a leg its instrument does not have, or repeats a receipt hash or earning event already counted is left out of the sum and listed in `hints_rejected` (informational). A hint with no entry is proven absent and counts 0.

**Completeness, stated honestly.**
- *Balance: complete.* `Assets::Account` is the runtime's own per-account balance, and the instrument set is proven complete by its counter. An indexer cannot leave a credit out of it.
- *Receipts: complete only when `receipts.complete` is true*, meaning the proven `Ledger::CounterForCredits` equals the number of listed credits proven present (for example 0 and 0). Otherwise `unlisted_credits_in_state` says how many pending credits were not listed. The counter is chain-wide, so the citation cannot say whose they are; an indexer could have omitted some of this account's.
- *Not covered:* the balance is a snapshot at one finalized block. Vouchers earned and later transferred away, and credits already folded into the balance, are not itemised. That the Assets entry under an instrument id is that instrument's voucher balance follows from the runtime layout (`Assets::Asset` exists under each `Ledger::Instruments` id, owned by the voucher pallet account) and matches the public voucher index to the last digit; it is not a separate proof.

**Verify:** `verify_citation` / `verify` accept voucher citations too. On top of the 0.7.0 checks (header hash, re-derived keys, trie proof, decoded bytes, finality), the verifier re-derives every key from the item's `instrument`, `account_id` and `credit_id` (the address must decode to `account_id`), recomputes `vouchers` from the proven items only, and rejects the citation (`invalid`, with the failed check named, e.g. `vouchers: receipt_owner`, `vouchers: receipt_distinct`, `vouchers: instruments_complete`, `vouchers: summary`) if anything differs. A voucher item under the balance schema, a citation with no `vouchers`, or a best-head citation is rejected by shape.

### Claim basis (0.9.0)

**What it is for.** A read-only sizing input for anything that wants to claim against an account's *future voucher proceeds* (a claim market, a lender, an agent): how many Agent vouchers can this account stand behind, which EVM address speaks for it, and which note ids it pledged. It does **not** create, lock or move anything. FLOP has no contracts today and `ledger.transfer` is the only voucher move, so vouchers stay on the earning account; nothing on FLOP can lock one.

**Prove:** `prove_claim_basis` (MCP), `prove-claim-basis <ss58> [--samples K] [--spacing M] [--remark <block:index>]... [--rpc2 <https url>]` (CLI) or `GET /api/prove-claim-basis?address=&samples=&spacing=&remarks=&rpc2=` returns a claim-basis citation (`schema: flop-voucher-tracker/claim-basis@1`):

| Field | Meaning |
| --- | --- |
| `samples[]` | K voucher citations (`prove_vouchers`) at K distinct **finalized** blocks, `spacing` blocks apart (defaults 5 and 600, about 10 minutes). Each is checked on its own: header hash, trie proof against `state_root` |
| `basis` | recomputed from the samples only. Per leg `latest`, `min`, `max` and whether it never decreased. `basis.sizing.basis_vouchers` is the **minimum** Agent balance over the window, so one block of borrowed or transient balance cannot raise it; vouchers on hold are reported, never added. `confidence` is `windowed` for 2 or more samples, `single_block` for one |
| `remarks[]` | optional finalized `system.remark` / `remark_with_event` extrinsics **signed by this account** that carry a `FLOPCLAIM` payload: `bind` (an EVM address speaks for the account) or `pledge` (a note id). Each is proven by an `extrinsics_root` inclusion proof; the signer is read from the extrinsic. Build the payload with `claim_remark` (MCP), `claim-remark` (CLI) or `GET /api/claim-remark`; you submit it from your own wallet, this tool never signs |
| `binding` | the bind history and the binding in force at the newest sample (the latest bind at or before that block) |
| `liens` | pledges in block-dated priority: (block number, extrinsic index). A note id pledged twice keeps its earliest pledge; later ones are listed in `duplicate_note_ids` |
| `remark_hints_rejected[]` | hints (`<block>:<index>`) that did not prove: wrong account, not a remark, not in the block, not finalized. A hint is never trusted |
| `sources[]` | the prover's own record of which nodes confirmed each block. Informational: the verifier asks the nodes itself |

**Verify:** `verify_citation` / `verify <file>` detect the schema. They check every sample, recompute `basis`, prove every remark's inclusion and signer, recompute `binding` and `liens`, then ask each node about **every** cited block (canonical hash, finalized head). Give a second, independent node (`FLOP_CROSS_RPC_URLS`, `rpc_urls`, `--rpc2`) and `require_sources` / `--require-sources 2`: the verdict is `valid` only when that many **distinct hosts** confirm every block; any node that contradicts a block makes it `invalid`. The output has `finality_sources: { required, confirmed, nodes[] }`. Verdicts as for the other citations: `valid` and `invalid` are terminal; `proof_valid_finality_unchecked` and `not_finalized_on_node` mean retry later. CLI exit codes: 0 valid, 1 invalid, 3 retry, 2 bad input.

**Rules it follows.** Finalized blocks only (AlephBFT, reorg depth assumed 0, never the best head); every read pinned to a block hash and its roots; block-dated; order independent (samples and remarks are sets: shuffle them and the basis, binding and liens do not change; two different blocks at one height are `invalid`, never an ordering); terminal verdicts never downgrade; fails closed on a runtime `spec_version` change inside the window, a different instrument set between samples, a genesis or account mismatch, non-increasing block time, or anything that does not recompute exactly.

**Limits, stated plainly.**
- It proves a quantity and control, not exclusivity. Nothing on FLOP locks a voucher, so the account could pledge the same proceeds to someone else on another venue. Treat `basis` as a proxy for what the account can stand behind, not a promise; the airdrop may be scored on something other than vouchers.
- Finality is the node's answer (`chain_getFinalizedHead`), not an AlephBFT justification checked here.
- Remarks cannot be discovered from this tool; you pass `<block>:<index>` hints. A remark proves the account's key signed an extrinsic that was included (a signature is checked before inclusion; the extrinsic need not succeed). It does not prove what the airdrop will pay.
- Whether `system.remark` is call-filtered on the live runtime, and how the airdrop will use `tokenClaim` / `airdropVesting`, are not verified. It is heavier than `prove_vouchers`: about 5 RPC requests per sample, at most `CLAIM_BASIS_MAX_CONCURRENT` (default 2) at a time; a further call is told to retry (HTTP 503).
- A server run with `ALLOW_USER_RPC_URLS=0` (the hosted default) refuses caller-supplied RPC urls and uses only its configured nodes. Extra RPC URLs and `rpc_url` must be public https (no credentials, no IP literals, no private or local hosts, port 443). That cannot stop DNS rebinding: do not run this server with network access to private services you would not expose.

### Window proofs (0.10.0)

**What it is for.** A claim-basis sample pins one block hash and state root, so it shows what was there *at that block*. It does not show what happened *between* two samples: an empty gap and a gap nobody read look the same. A window proof answers "did anything touch this account's voucher position in blocks (from, to]?" with proven absence, not just presence.

**Prove:** `prove_window` (MCP), `prove-window <ss58> [--from <n|0x..>] [--to <n|0x..>] [--span N] [--every-block] [--link|--no-link] [--extrinsic <block:index>]... [--rpc2 <https url>]` (CLI) or `GET /api/prove-window?address=&from=&to=&span=&every_block=1&link=&extrinsics=<block:index,...>&rpc2=` returns a window citation (`schema: flop-voucher-tracker/window-proof@1`). `to` defaults to the finalized head and `from` to `to - span` (span default 600, one claim-basis sample gap).

| Field | Meaning |
| --- | --- |
| `anchors[]` | one `state_getReadProof` per proven block (the two ends, or every block with `every_block`, at most 120). Each holds a **Merkle range proof** of the whole `Ledger::Credits` map (every pending credit, proven complete; an empty map is proven empty) and of `Ledger::Instruments` (the leg set, cross-checked with its counter), plus point proofs of the account's `Assets::Account` and `Holder::BalancesOnHold` per leg, its `System::Account` (nonce) and `System::LastRuntimeUpgrade` |
| `headers[]` | the headers from..to, each hashing to the next one's `parent_hash` (`linked: true`), so no block in the window is missing or swapped and `from` is provably an ancestor of `to` offline. On by default up to 128 blocks, `link=true` up to 4096; `link=false` carries only the ends |
| `extrinsics[]` | optional signed extrinsics **from this account** in the window (`<block>:<index>` hints), each proven against `extrinsics_root`. Hints that do not prove are in `extrinsic_hints_rejected` |
| `result.gap` | `empty`: every block in the window is proven, nothing touched the account, and every signed extrinsic from it is accounted for. `not_empty`: something did (see `findings`). `empty_at_proven_blocks_only`: nothing at the proven blocks, but something is not ruled out (see `open`) |
| `result.findings[]` | block-dated: `pending_credit` (a credit naming the account), `balance_change` / `hold_change` (per leg, with the two blocks it lies between), `claim_remark` (a proven FLOPCLAIM bind or pledge), `signed_extrinsic`, `nonce_reset` |
| `result.signed_extrinsics` | `nonce_to - nonce_from` is the exact number of signed extrinsics the account got included in the window. `none` (0: no FLOPCLAIM remark can exist in the window), `all_accounted` (every one is proven, so its remarks are all of them), `unaccounted`, or `unknown_nonce_reset` (the account was reaped and recreated) |
| `result.open[]` | what the proof does not rule out, in plain words |

**Why two roots are not enough on their own, and what covers the rest.** Two roots anchor the ends. Transitions in between are covered three ways: `every_block` proves the same range and point set at every block in the window (a credit or balance change that comes and goes between two samples is caught at block level); the monotone account nonce counts signed extrinsics across the window from the two ends alone; and an equal `System::LastRuntimeUpgrade` at both ends shows there was no runtime upgrade in between (spec versions only go up), so storage layout is the same at every block. A runtime change inside the window fails closed.

**Verify:** `verify_citation` / `verify <file>` detect the schema. They re-hash every header, re-walk every range and point proof against its `state_root` with keys derived locally (a node missing from a range proof is `incomplete_proof`, never "empty"), prove each extrinsic's inclusion and signer, recompute `result` exactly, then ask each node about the newest block (enough when linked: a finalized block's ancestors are finalized) or both ends when unlinked. `require_sources` / `--require-sources 2` and `rpc_urls` / `--rpc2` work as for claim basis. Verdicts: `valid` and `invalid` are terminal; `proof_valid_finality_unchecked` and `not_finalized_on_node` mean retry.

**Rules it follows.** Finalized only (AlephBFT, reorg depth assumed 0, never the best head); every read pinned to a block hash and its `state_root`; block-dated (height, then extrinsic index); order independent (anchors, headers and extrinsics are sets: shuffle or duplicate them and the result does not change; two blocks at one height are `invalid`); terminal verdicts never downgrade, and more evidence only moves `empty_at_proven_blocks_only` to `empty` or `not_empty`, never `not_empty` back to empty.

**Limits, stated plainly.**
- State exists per block. A credit created and settled inside one block's execution never appears in any state root; ruling that out needs a per-block `System::Events` proof: use events mode (0.11.0, below). Window citations without events (`window-proof@1`) keep their 0.10.0 wording in `open` so they still verify. At the blocks checked for this release `Ledger::Credits` was always empty, so in practice a voucher arrival shows up as a `balance_change`.
- Endpoint mode (no `every_block`) does not rule out a balance that moved and came back between the ends; `gap` says `empty_at_proven_blocks_only` and `open` says why.
- Nonce counting assumes `CheckNonce` (one increment per included signed extrinsic) and no reaping; a nonce that goes down is reported and makes the count unknown. Remarks dispatched through a proxy or multisig are not signed by the account and are not FLOPCLAIM remarks.
- More than 256 pending credits at a proven block is refused rather than truncated. Finality is the node's answer, not an AlephBFT justification checked here. Each proven block costs one read proof (about 19 KB, a few seconds on the public node); the hosted copy caps `every_block` with `WINDOW_MAX_DENSE_BLOCKS` (16) and a window proof costs 10 limiter hits.


### Events completeness (0.11.0)

**What it is for.** A range proof over `Ledger::Credits` says what was pending *at* a state root. `Ledger::Credits` is keyed by receipt hash (trie order is hash order) and the live counter falls when a credit settles, so a credit that lands and settles between two samples nets to zero and no set of state roots can say "none in this window". `--events` / `events=true` adds what happened *inside* each block: stock FRAME clears `System::Events` at the start of every block, so the `System::Events` value in block N's state is exactly what block N emitted. A storage proof of that value against N's `state_root`, for **every** N in (from, to], plus the headers linked by `parent_hash` from `from` to `to`, covers every block with no gap. No runtime change is needed.

**Prove:** `prove_window` with `events: true` (MCP; add `code_every_block: true` to read `:code` at every block, 0.12.0), `prove-window <ss58> --events [--code-every-block] [--from <n|0x..>] [--to <n|0x..>] [--span N]` (CLI) or `GET /api/prove-window?address=&events=1[&code=every_block]&from=&to=&span=` returns `schema: flop-voucher-tracker/window-proof@2`. Default span 16 blocks; at most 120 locally and `WINDOW_MAX_EVENT_BLOCKS` (16) on the hosted copy. Events need linked headers (`link=false` is refused). Combine with `every_block` when you also want the 0.10 state at every block.

| Field | Meaning |
| --- | --- |
| `events.proofs[]` | one `state_getReadProof` per block in (from, to] for `System::Events`, `System::EventCount` and `System::LastRuntimeUpgrade` (the spec version that executed that block). 2 to 55 KB per block on FLOP Testnet, about 10 KB typical (9 trie nodes) |
| `events.metadata[]` | one pin per runtime: `spec_name`, `spec_version`, the `blake2_256` of the runtime metadata (V14) and `at`, the block whose state holds the code that ran the window (the parent of its first block). `known_release_pin` says whether it equals the hash shipped in this release (`flop-testnet/1014042`: `0x885c58cb…c57c`) |
| `events.failed[]` | blocks the node would not prove (informational; the fold names them anyway) |
| `result.events.verdict` | `complete_empty`: every block in the window has a verified, decodable `System::Events` proof, the headers link, nothing names the account, and the voucher balance at both ends reconciles with the events. `not_empty`: block-dated `findings`. `incomplete_proof`: `missing[]` names each block without a verified, decodable proof (or `unreconciled_legs` says the balance moved by an amount the events do not add up to) |
| `result.events.findings[]` | `{block, event_index, extrinsic, phase, kind, ...}` for every event naming the account: `credit_pending` (`Ledger.Credited`, with `replay_key`), `credit_issued` (`Ledger.Issued`, a settled session), `voucher_transfer_in` / `voucher_transfer_out` (`Ledger.Transferred`, with `counterparty`), `asset_*` (`Assets` events under a voucher instrument, with the balance `delta`), `hold_*` (`Holder.Held` / `Released` / `Burned`) |
| `result.events.mentions[]` | other events naming the account (fees, channel opens, `System.NewAccount`): listed, not voucher findings |
| `result.events.reconcile` | per leg: `Assets::Account` at `to` minus at `from` against the sum of the `Assets` event deltas. `reconciled`, `unreconciled` (fails the verdict), or `not_checked` (holds moved, or an `Assets` event with no known balance effect) |

The live runtime (`flop-testnet` spec 1014042, metadata V14, read 2 Dec 2026) emits `Ledger.Credited(instrument, beneficiary, units, replay_key)`, `Ledger.Issued(instrument, beneficiary, units)`, `Ledger.Transferred(instrument, from, to, units)` and `Ledger.Reserved / Increased / Exited(hold, …)`; a settled session emits `Ledger.Issued` plus `Assets.Issued` of the same amount in the same extrinsic.

With events, `result.gap` is `empty` only when `events.verdict` is `complete_empty` **and** every signed extrinsic from the account is accounted for by the nonce (a plain `system.remark` emits no event, so FLOPCLAIM remarks still need the nonce count); `empty_of_voucher_events` when the events are complete and empty but signed extrinsics are unaccounted; otherwise `not_empty` or `empty_at_proven_blocks_only`. Events mode supersedes the nonce-counted extrinsic set for **credit** coverage: same-block credits, third-party transfers in and out, and calls made through a proxy, multisig or sudo all emit events whoever signed them.

**Verify:** `verify_citation` / `verify <file>` re-check every events proof against its header's `state_root` (keys fixed in code), re-execute each pin's runtime from its `:code` blob (0.13.0; the metadata must equal the pin and the node's must agree, else `invalid`), re-decode every block and recompute `result` exactly. Offline, pass the metadata with `--metadata <file>` (raw SCALE, `0x` hex, a `state_getMetadata` JSON reply, or `.gz` of any; it must hash to the pin) or the verdict is `metadata_unavailable` (retry, never a guess). Get it with `curl -s -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"state_getMetadata","params":["<at>"]}' https://testnet.flop.network > metadata.json`.

**Fail closed.** Each of these makes that block `missing` (so the verdict is `incomplete_proof`, never `complete_empty`): no proof from the node, a proof that does not verify (in a citation: `invalid`), events the pinned metadata cannot decode exactly (unknown pallet or event index, `BitSequence`, a length past the end, one trailing byte), `EventCount` different from the decoded count, no `LastRuntimeUpgrade`, a failed executing-runtime cross-check (0.11.1, below), no metadata pin for the block's spec version, or metadata that lacks the `Ledger`, `Assets` and `Holder` event shapes the classifier relies on. Only metadata V14 is accepted. A runtime upgrade inside the window fails closed as in 0.10.

**Limits, stated plainly.**
- Events are what the runtime chooses to emit. A storage write with no event is caught only by the balance reconciliation at the two ends (and by `every_block` state, if asked for).
- The metadata is the node's (pinned by hash and cross-checked on `--rpc2` nodes); the runtime code itself is not proven here (the wasm is megabytes).
- `Ledger.Reserved / Increased / Exited` are keyed by hold id only; they count for the account only through `Holder` events naming it (`ledger_hold_events_unattributed` counts the rest).
- Finality is still the node's answer, not an AlephBFT justification checked here; only finalized blocks are read.
- Long windows are slow on the public node (10 to 20 s per read proof); use several short windows.

### Executing runtime per block (0.11.1)

**The edge (Technocore builders 42193, confirmed in 42194).** Block N's events are encoded by the runtime that executed N, which is the `:code` in parent(N)'s state. `state_getRuntimeVersion(N)` is a runtime API call against N's own state. On a `set_code` block that state already holds the new `:code`, so the node names the new spec one block early. `System::LastRuntimeUpgrade` in N's state is written by the runtime that executed N (stock FRAME `frame_executive` compares it with its own `RuntimeVersion` at the start of the block, before extrinsics, and updates it when `spec_version` went up or `spec_name` changed). So the decoder for block N is chosen by the `System::LastRuntimeUpgrade` proven in N's events proof, never by `state_getRuntimeVersion(N)`.

Checked on FLOP Testnet: block 745004 is a `set_code` block (its header carries the `RuntimeEnvironmentUpdated` digest item, `0x08`). `System::LastRuntimeUpgrade` at 745004 is `flop-testnet/1014042`; `state_getRuntimeVersion(745004)` is `flop-testnet/1014047`. At 745005 both say 1014047. Fixture: `test/fixtures/set-code-boundary-live.json`.

**Upgrade-boundary caveat (42195): is `LastRuntimeUpgrade` the executing spec on migrations or unusual upgrade paths?** On stock FRAME, yes: the executive writes it in `initialize_block`, before extrinsics, and only the new runtime writes it. It is not guaranteed for a runtime with a custom executive, a migration that rewrites `LastRuntimeUpgrade`, a code change that keeps `spec_version` and `spec_name` (FRAME only updates it on a spec_version increase or spec_name change), a spec_version downgrade, or pending-code enactment (`system_version` >= 3 moves the digest away from the block where `:code` changes). So 0.11.1 does not rely on it alone. For every block N in (from, to] it cross-checks:

| Check | Evidence | Proven? |
| --- | --- | --- |
| `System::LastRuntimeUpgrade` at N | N's events proof against N's `state_root` | yes |
| `System::LastRuntimeUpgrade` at parent(N) | parent(N)'s events proof, or the window-start anchor at `from` | yes |
| `set_code` in N or parent(N) | digest item `0x08` (`RuntimeEnvironmentUpdated`) in the header, which is part of the block hash | yes (header re-hashed) |
| node's runtime at N and parent(N) | `state_getRuntimeVersion`, recorded in `events.node_runtime_versions` | no, the node's word |

Block N is **flagged** (named in `result.events.missing`, verdict `incomplete_proof`, never decoded) when:
- `LastRuntimeUpgrade` is missing at N, or proven absent at parent(N);
- `LastRuntimeUpgrade` spec_version went down from parent(N) to N;
- it changed from parent(N) but parent(N)'s header has no `RuntimeEnvironmentUpdated` digest (parent/child disagreement);
- it changed in N and N's own header signals a runtime environment update (stock FRAME writes it one block later);
- parent(N) signals a runtime environment update but `LastRuntimeUpgrade` is unchanged and the `:code` hash was not read there (0.12.0 reads it: see Executing code per block, so a silent swap is decoded, not flagged);
- the node reports a different runtime at parent(N), unless parent(N) is itself a `set_code` block (there the node's runtime is the next one, so it is not used);
- the node reports a different runtime at N and N is not a `set_code` block.

Expected, not flagged: on a `set_code` block N the node's `state_getRuntimeVersion(N)` names the new spec while `LastRuntimeUpgrade` names the old one. N is decoded with the old spec.

**Assumption, stated.** The chain runs the stock FRAME executive and writes `:code` directly (`system_version` <= 2; FLOP Testnet reports `system_version` 1). The `RuntimeEnvironmentUpdated` digest is also emitted by `set_heap_pages`, so a heap-pages change with no code change flags the next block too (conservative). The `:code` blob itself is not proven, but since 0.12.0 its `blake2_256` is (the leaf hash, see Executing code per block). If the parent's events proof was not obtained, the parent value is not cross-checked unless the parent header signals a code change; that parent block is itself missing, so the window is already `incomplete_proof`.

**Offline vs online.** Citing records the node's `state_getRuntimeVersion` at `from`..`to` in `events.node_runtime_versions`. Offline verify replays the cross-check with those recorded values (the node's word). Online verify asks the node again and returns `invalid` if it contradicts a recorded value. Older 0.11.0 citations have no recorded values; offline they get the proven checks only.

### Executing code per block (0.12.0)

**The edge (Technocore builders 42211, answered in 42214).** `System::LastRuntimeUpgrade` is rewritten by stock FRAME only when `spec_version` rises or `spec_name` changes. `system.set_code_without_checks`, and `system.apply_authorized_upgrade` after `authorize_upgrade_without_checks`, can swap `:code` at an unchanged spec. Then `LastRuntimeUpgrade` and `state_getRuntimeVersion` still agree on both sides of the swap while the encoder changed, and metadata keyed on spec decodes the new events with the old layout. 0.11.1 flagged the block after a `0x08` digest at an unchanged spec as `missing` but could not tell a no-op write from a real swap, and it kept one decoder per spec.

**What 0.12.0 pins.** Block N's events are encoded by the `:code` in parent(N)'s state, which is the state root in header N-1. The decoder cache is keyed by `blake2_256(:code)`, read with a storage proof against that header's `state_root` (key `0x3a636f6465`). `spec_name/spec_version` stays as a label, never as the key. In state version 1 (FLOP Testnet, `system_version` 1) the trie leaf holds the 32-byte hash of the value, so a proof of the leaf is about 700 bytes; the node still sends the multi-megabyte value (2.6 MB at spec 1014047), and the citer drops it after checking that it hashes to the leaf's value hash. A runtime stored inline (state version 0) is refused: a proof of it would carry the code.

| Mode | `:code` is read at | Assumption |
| --- | --- | --- |
| `digest` (default) | the window start state `from`, and every state M in (from, to] whose header carries `RuntimeEnvironmentUpdated` (`0x08`); carried forward between them, never across an unread digest block, an unknown state or a header the citation does not have | `:code` is only written through `update_code_in_storage` (`set_code`, `set_code_without_checks`, `apply_authorized_upgrade[_without_checks]`), which deposits the digest item |
| `every_block` (`--code-every-block`, MCP `code_every_block`, `code=every_block`) | every state in [from, to-1] and every digest state; about 2.6 MB read per block | none: a hash that changes at a state with no `0x08` is recorded as `undeclared_code_change` (a `system.set_storage` on `:code`, a migration, a non-stock executive) |

The mode is in `result.events.code.mode` and in `result.open`. A consumer that needs the no-assumption reading checks that field.

**Detector.** For each block M in (from, to] whose parent state and own state have a known `:code` hash, `result.events.code.swaps[]` records:

| kind | when |
| --- | --- |
| `silent_code_swap` | `0x08` at M, `:code` hash changed, `LastRuntimeUpgrade` unchanged at M+1 |
| `spec_upgrade` | `0x08` at M, hash changed, `LastRuntimeUpgrade` moved at M+1 (the ordinary path; a window crossing it still fails closed, 0.10 rule) |
| `code_swap_spec_unobserved` | `0x08` at M, hash changed, M is the last block of the window, so M+1 is not proven. Counted in `silent_swaps` |
| `undeclared_code_change` | hash changed at a state with no `0x08` (`every_block` only) |
| `noop_code_write` | `0x08` at M, same hash (identical bytes, or `set_heap_pages`). Decodable, not a swap |

A swap at M puts the new code in M's state, so it first executes M+1. The events of M, including events emitted in the swap block itself, are decoded with the old code's metadata. Blocks from M+1 on are decoded with the metadata refetched at the new code hash: one `events.metadata[]` pin per executing `:code` hash (at most 4 per window), read at the header whose state holds that code (the parent of the first block it executes), with `code_hash`, the metadata hash, and the spec label that the node's `state_getRuntimeVersion` must repeat. Verify requires each pin's `at` header to have exactly the pinned proven code hash.

**Fail closed.** A block is `missing` (verdict `incomplete_proof`, never decoded) when its parent state's `:code` hash is unknown (read failed, pruned state, proof dropped, carried across an unread digest block), when a `:code` change is signalled at the parent but the grandparent is outside the window (a swap at the window start: start one block earlier), when `LastRuntimeUpgrade` changed but the proven `:code` hash did not, or when the metadata for its code hash could not be pinned. A recorded swap is never removed by later evidence. Order independent: reads are keyed by height; two proofs for one header, or two headers at one height, make the citation `invalid`.

**Storage decoders.** `result.events.code.storage_layout` (and `code.storage_layout` on a storage citation) is `known_release` when every executing `:code` hash is one the tracker's Assets / Ledger / `System::Account` decoders were checked against (`KNOWN_CODE_HASHES`: `flop-testnet/1014042`, `flop-testnet/1014047`), else `unverified`, with an `open` line. A swap to an unknown hash does not by itself refuse the cite; the exact-length storage decode and the balance reconciliation at the window ends still have to hold. 0.13.0 citations instead record `verified_by_execution`: the layouts are checked against the metadata executed from that code, so an unknown hash with the expected layouts is verified and one without is refused (see Executed runtime and chain spec).

**Storage citations (`prove_balance`, `prove_vouchers`, `prove_claim_basis`, window proofs without `events`).** Each cited state pins `blake2_256(:code)` with a storage proof at the same state it reads. On a block whose header carries a `RuntimeEnvironmentUpdated` (`0x08`) digest, the executing hash is the parent's `:code`: storage in N was written by the runtime that executed N, while N's trie already holds the new `:code`. A same-spec swap that still decodes is recorded as `silent_code_swap`; one that changes a layout (the exact-length decoder fails) is refused. A pruned or unreadable `:code` at a cited state is refused: the layout is not pinned. Pre-0.12 citations with no `code` field still verify.

**Not covered (stated).**
- (0.12.0) The wasm is not executed, so "this metadata is what this code serves" was the node's word. Closed in 0.13.0: see Executed runtime and chain spec.
- (0.12.0) A node running `--wasm-runtime-overrides` or a code substitute served metadata that need not match on-chain `:code`. 0.13.0 executes `:code` locally and checks `codeSubstitutes` in the chain spec.
- `digest` mode misses a `:code` write with no digest item (above); `every_block` covers it. A window needs an archive node: a default node prunes state after about 256 blocks, so older windows cannot be cited (the read is named, never guessed), though an existing citation still verifies offline.
- The `authorize_upgrade` call itself is not read; a swap is detected from the `:code` hash whichever extrinsic wrote it, so the route (`set_code_without_checks` vs `apply_authorized_upgrade`) is not classified.
- Finality is AlephBFT's: only finalized state is read (no reorgs to wait out), and the node's answer is not a checked justification (unchanged).

### Executed runtime and chain spec (0.13.0)

**The gap (Technocore builders 42226).** Through 0.12.0 the `:code` hash was proven but "this metadata is what that code serves" was the node's word: `state_getMetadata` pinned by hash, cross-checked on other nodes. 0.13.0 derives it from the code itself.

**What runs.** For every executing `:code` hash a citation depends on:

1. The `:code` blob is fetched from any source: a blob you supply (`verify --code <file>`, repeatable: raw, `0x` hex, a `state_getStorage` JSON reply, or `.gz`), else `state_getStorage(0x3a636f6465)` at the proven state on each node in turn. It is accepted only if `blake2_256(blob)` equals the proven `:code` leaf hash; a node serving other bytes is named and skipped. At most 16 MiB.
2. The blob is decompressed: the `zstd` wrapper (8-byte prefix `52 bc 53 76 46 db 8e 05`) with a 50 MiB bomb limit, or a raw wasm (`\0asm`). Anything else is `bad_blob`.
3. `Core_version` and `Metadata_metadata` are run in a local wasm executor (V8 `WebAssembly` in a worker thread, 60 s timeout). The host provides only what these two pure calls need: a faithful copy of Substrate's `FreeingBumpHeapAllocator` (`ext_allocator_malloc_version_1` / `ext_allocator_free_version_1`) and the logging functions. Every other `env` import is linked to a stub that throws `missing_host_function` naming the function, so a runtime that needs storage, crypto or anything else for metadata fails closed instead of reading a fake host. Memory is the module's declared minimum plus 2048 pages, the default `:heappages`; allocation past it is `allocator`, not a guess. Traps, timeouts, trailing bytes in the output and metadata without the `meta` magic or not V14 are all refused.
4. The executed metadata must have the layouts the tracker's fixed decoders assume (`runtime-schema.mjs`): for each storage item a citation reads, the pallet and item prefix, the hashers, the key types and a structural fingerprint of the value type (field and variant names, widths, compact flags; Rust type paths are ignored); for remarks also the extrinsic version, address, signature and extension format and `System` call 7 = `remark_with_event(remark: Vec<u8>)`. A mismatch is `layout_changed` and the cite refuses.
5. The node's `state_getMetadata` and `state_getRuntimeVersion` at the same state, and those of every `--rpc2` / `FLOP_CROSS_RPC_URLS` node, are cross-checks only: a different metadata hash, `spec_name`, `spec_version` or `transaction_version` is `node_disagrees` and the cite refuses; at verify it is `invalid`.

The executed metadata is the one used for event decoding (`events.metadata[]` pins, now each with `runtime`), and the chain label (`chain.spec_name`, `spec_version`, `transaction_version`, `state_version`) comes from the executed `Core_version` of the code that executed the cited state, so a `set_code` block is labelled with the old runtime, not the new code in its trie. Citations record `code.runtime` (storage citations), `code.runtimes[]` (window proofs, one per executing hash) or per-pin `runtime` (events), each `{code_hash, wasm_hash, metadata_hash, spec_name, spec_version, transaction_version, metadata_source: "local_execution", schema}`, and `storage_layout` is `verified_by_execution`. Executions are cached by code hash only (32 entries), so a cache never crosses a code swap. Live: spec 1014047 executes in about 1.5 s to metadata `0x5996924a…eb04`, the node's and the release pin; the 1014042 code at block 745003 executes to `0x885c58cb…c57c`.

**Chain spec and `codeSubstitutes`.** A node with a `codeSubstitutes` entry runs wasm that is not in state from a given block while `:code`, `LastRuntimeUpgrade` and `spec_version` all still match. Before citing or verifying, the tracker requires a chain spec for the genesis it reads:

- Source: the FLOP Labs release `flop-labs/network` `testnet/v0.1.0-early.1`, file `flop_testnet-918abd58fb16306b.raw.json`, pinned by sha256 `485ecb44635609ab261ea3002c3c9fdc7a5dab38caf28a86f654cadf443893be`. The genesis block is recomputed from its `genesis.raw.top` (state root `0xfdfae2cd…1a86`, empty extrinsics root) and equals the chain's genesis hash `0x918abd58…cfd800`. `codeSubstitutes` is `{}`.
- `--chain-spec <file>` / `FVT_CHAIN_SPEC` loads another raw spec (it must recompute to its genesis). A non-empty `codeSubstitutes` exits 1 (`code_substitute`); a genesis with no checked spec is `chain_spec_unavailable` (retry, exit 3).
- The node is also asked `sync_state_genSyncSpec(true)`; a spec with substitutes refuses. The public FLOP node does not expose it (`node_sync_spec: "not_exposed"`, recorded in `chain_spec`).

**Verify.** Online, every recorded runtime is re-executed from a blob the node serves (hash-checked), compared field by field with the record, re-checked against the schema and the chain label, and cross-checked with the node (an unanswered cross-check is noted, not a failure; a different answer is `invalid`). A blob nobody serves is `runtime_unavailable` (retry, exit 3). Offline, pass `--code <file>` to re-execute; without it the record is checked for shape and consistency only and the check says "not re-executed offline". Events decode with the re-executed metadata; offline without `--code` they fall back to `--metadata` hashing to the pin, else `metadata_unavailable`. Citations from 0.11 and 0.12 (no `runtime` records) verify on the legacy path with their old `open` lines.

**Out of scope (each with its assumption).**
- Executor determinism: we trust V8's wasm semantics and our copy of the Substrate allocator to give the same `Core_version` / `Metadata_metadata` bytes as the node's executor. Both calls are pure; any host call beyond allocator and logging fails closed.
- `:heappages` is not read: memory is fixed at minimum + 2048 pages. A runtime needing more fails closed (`allocator`); a runtime needing less cannot change the output.
- Chain-spec source: we trust that the FLOP Labs release file is the spec nodes run. `codeSubstitutes` is not covered by the genesis hash, so it rests on the release (sha256-pinned) and on the node's `sync_state_genSyncSpec` where exposed. A local `--wasm-runtime-overrides` directory on a node is not visible over RPC; the executed metadata no longer depends on it, but that node's own block execution would.
- Finality is the node's word (AlephBFT justifications are not checked), unchanged.
- Signature validity is trusted to finalized inclusion: a signed extrinsic in a finalized block is taken as signed by its signer; the signature is not re-checked here (unchanged).
- `digest` mode assumes every `:code` write deposits a `RuntimeEnvironmentUpdated` digest; `every_block` removes that assumption (unchanged).
- Window proofs without `events` pin and execute `:code` at their snapshot states only; blocks between two snapshots are covered by the uniform-runtime rule (a runtime upgrade inside the window fails closed), not by per-block execution.
- Per-block `state_getRuntimeVersion` reads in an events window are a cross-check that flags a block, never a decoder input.
- The MCP and HTTP verify do not take code blobs; they re-execute from the node. Offline re-execution is CLI `--code` only.
- Needs Node.js 22.15 or later (`zlib.zstdDecompressSync`); older Node refuses with `bad_runtime`.

### Data path per tool

| Tool | Payload read from | Refresh |
| --- | --- | --- |
| `check_wallet` | Voucher index, faucet `/limits` + `/health`, explorer account transactions, miner lists and starter probes, GitHub faucet issues (all live HTTP, cached in memory); the stored alert snapshot if the wallet is watched; the sponsored-session log file | Vouchers 30 s, faucet 15 s, explorer 60 s, miners 15 s, issues 15 min; log re-read every call |
| `get_vouchers` | Voucher index (plus faucet, miners and issues for the nudge) | 30 s |
| `refill_status` | A watched wallet (`ALERT_ADDRESSES`): its stored alert snapshot. Any other wallet: a live preview from faucet, voucher index and explorer | Snapshot: every `ALERT_POLL_MS` (default 300 s) by the HTTP server, or each `alerts` cron run. The stdio MCP server never polls. Live preview: 15 s / 30 s / 60 s |
| `recent_alerts` | Stored alert events (`DATA_DIR/alerts.json`) only | Each alert pass (`ALERT_POLL_MS` or an `alerts` cron run) |
| `sponsored_sessions` | Local `agentwork.referral-settled/1` log (`REFERRAL_EVENTS` or `DATA_DIR/referral-settled.json`). No network | Re-read on every call; fail closed |
| `starter_slots` | Miner lists, operator terms, `/pick` probes and session offers; voucher index | 15 s; 30 s |
| `leaderboard` | Network leaderboard API, explorer `/api/sessions` + `/api/transactions` pages, voucher index; stored previous snapshot for deltas | `LEADERBOARD_CACHE_MS` (60 s); the last good page is kept on 429/503 and marked stale |
| `referral_link` | Nothing; built from the arguments | n/a |
| `referrals` | Explorer account transactions, voucher index, optional claim records file | 60 s, 30 s, file every call |
| `prove_balance` | **Proven.** `System::Account` + `Timestamp::Now` with `state_getReadProof` at the finalized head (`FLOP_RPC_URL`) | Live on every call, never cached |
| `prove_vouchers` | **Proven.** `Ledger::Instruments` (+ counter), `Assets::Asset`, `Assets::Account`, `Holder::BalancesOnHold`, `Ledger::CounterForCredits` and any listed `Ledger::Credits` with one `state_getReadProof` at the finalized head; instrument ids are listed with `state_getKeysPaged` and then proven complete | Live on every call, never cached |
| `prove_claim_basis` | **Proven.** K x the `prove_vouchers` storage set at K finalized blocks, plus optional remark extrinsics proven against `extrinsics_root` (`chain_getBlock`), each block confirmed on every configured node | Live on every call, never cached |
| `prove_window` | **Proven.** One `state_getReadProof` per proven block (range proofs of `Ledger::Credits` and `Ledger::Instruments`, point proofs of the account entries), `chain_getHeader` for every linked block, `chain_getBlock` for extrinsic hints; with `events`, one more `state_getReadProof` per block (`System::Events`, `EventCount`, `LastRuntimeUpgrade`) and `state_getMetadata` + `state_getRuntimeVersion` once per runtime at the pinned block | Live on every call, never cached |
| `claim_remark` | None. Built from the arguments; no network | n/a |
| `verify_citation` | The citation you pass in (offline checks), then the RPC: header by hash, canonical hash, finalized head | Live on every call |

A fresh MCP process has an empty cache, so its first call reads every source live. `GET /api/head?tool=<name>` on the HTTP server returns the same provenance object.

### Configuration

| Variable | Default |
| --- | --- |
| `HOST`, `PORT` | `127.0.0.1`, `8787` |
| `REMOTE_MCP` | unset. `1` adds stateless `POST /mcp` (streamable HTTP, read-only tools) |
| `RATE_LIMIT_PER_MIN`, `TRUST_PROXY` | unset (no limiter). A number limits `/api/prove` and `/mcp` per client per minute; `TRUST_PROXY=0` ignores `X-Forwarded-For` |
| `FLOP_FAUCET_URL` | `https://faucet.flop.network` |
| `FLOP_VOUCHER_API` | `https://flopmesh.com/api/vouchers` (community voucher index, up to 50 addresses per call) |
| `FLOP_MINER_SOURCES` | `https://flopmesh.com/api/miners,https://live.138-201-203-184.sslip.io/api/miners#starter=0.9&terms=https://raw.githubusercontent.com/Tayadesu/flop-testnet-miners/main/miners.json` (comma separated; `#starter=0.9` marks a starter size; optional `terms=` and `pick=` point at the operator's policy file and pick endpoint) |
| `FLOP_EXPLORER_URL` | `https://testnet.flopscan.io` |
| `FLOP_ISSUES_REPO` | `flop-labs/network` |
| `OWN_OPERATORS` | empty. Endpoint domains you run, so they are never suggested |
| `POLL_MS` | `60000` faucet probe interval (`0` turns it off) |
| `DATA_DIR` | `./data` (faucet history and alert state, git-ignored) |
| `ALERT_ADDRESSES` | empty. SS58 addresses to watch for alerts (up to 50) |
| `ALERT_OUTPUTS` | `console` when addresses are set. Comma separated: `console`, `webhook=https://...`, `ntfy=https://ntfy.sh/<topic>` |
| `ALERT_POLL_MS` | `300000` alert check interval (`0` turns it off) |
| `FLOP_LEADERBOARD_API` | `https://flopmesh.com/api/leaderboard` (community network totals; publishes miner-fee top 15, not an agent list) |
| `LEADERBOARD_ADDRESSES` | empty. Extra opt-in SS58 addresses always included on the board (up to 50, plus any `?address=` list) |
| `LEADERBOARD_MAX_WALLETS` | `200`. Cap on the board. Opt-in addresses are kept first; remaining slots fill from public explorer wallets |
| `LEADERBOARD_CACHE_MS` | `60000`. Cache and minimum interval for explorer pages and network totals. 429/503 responses honour `Retry-After` |
| `TRACKER_ORIGIN` | `http://127.0.0.1:8787`. Public origin used by referral links |
| `REFERRAL_CLAIMS` | empty. Optional path to `flop-referral-claim/v1` records (else `DATA_DIR/referral-claims.json`) |
| `REFERRAL_EVENTS` | empty. Optional path to an `agentwork.referral-settled/1` log (else `DATA_DIR/referral-settled.json`). Fail closed if missing |
| `FLOP_RPC_URL` | `https://testnet.flop.network`. Public JSON-RPC used to read the finalized head for `provenance`, storage proofs for `prove` and `prove-vouchers`, and finality checks for `verify` |
| `FLOP_CROSS_RPC_URLS` | empty. Comma-separated public https FLOP RPC nodes that claim-basis proofs and `verify` also ask about every cited block (at most 3; anything not public https is dropped). Use a different operator than `FLOP_RPC_URL` for two independent sources |
| `WINDOW_MAX_DENSE_BLOCKS` | 120. How many blocks one `every_block` window proof may prove one by one (each is one read proof); the hosted blueprint sets 16 |
| `ALLOW_USER_RPC_URLS` | `1`. Set `0` to refuse caller-supplied RPC urls (`rpc_url`, `rpc_urls`, `--rpc2`, `?rpc2=`) so a public instance never connects to a host a caller chose; configured `FLOP_RPC_URL` / `FLOP_CROSS_RPC_URLS` still work |
| `CLAIM_BASIS_MAX_CONCURRENT` | `2`. Claim-basis proofs allowed in flight at once (each is about 5 RPC requests per sample); the next call is told to retry (HTTP 503) |
| `HEAD_CACHE_MS` | `6000`. How long one head read is reused (`provenance.refresh_interval_s`) |
| `FVT_CHAIN_SPEC` | empty. Path to a raw chain spec for a genesis the tracker has no pinned spec for (the FLOP Testnet release spec is pinned). Refused at start if its `codeSubstitutes` is non-empty |
| `RPC_TIMEOUT_MS` | `5000`. Head-read timeout; on failure provenance is `stale` or `unknown` |

## How the nudge decides

| Kind | When | What it suggests |
| --- | --- | --- |
| `spend` | idle FLOP covers a miner's min escrow plus ~0.2 FLOP fees | the least-loaded fair miner, `--max-flop` up to the operator's recommended size (9.5 by default) |
| `starter` | idle FLOP is below every normal min escrow, the wallet has no vouchers yet, and a source offers a starter session | one starter session at that source's size |
| `below_min` | idle FLOP is below every min escrow and no starter applies | wait for a larger grant; holding earns nothing |
| `claim` | no idle FLOP | claim the faucet if it is open; otherwise retry the same nonce later, never loop |
| `no_miner` | enough FLOP but no ready miner passes the fairness check | try again later |
| `is_miner` | the address is a listed miner | nothing: it earns miner-fee vouchers from other agents |

Agent vouchers mint 1:1 per FLOP paid on a settled session to an independent miner, from block 448,897 onward. The estimate shown is that 1:1 figure, not a promise.

## Starter-slot finder

A starter session is an operator policy, not a chain or SDK primitive. `@flop-labs/cli` 0.10.5 and `@flop-labs/sdk` 0.14.0 open sessions against a signed offer's `minEscrow` (or a higher force-path floor). Some independent operators also serve a smaller first session so a 1 FLOP faucet grant can settle and unlock the 10 FLOP refill.

How operators advertise this, from public docs and read-only probes (no session was opened):

| Source | What it publishes | Starter sessions |
| --- | --- | --- |
| `GET https://flopmesh.com/api/miners`, `/live`, `/api/session-offers` | Ready miners, model, load, listed `minEscrowFlop`, signed-offer `minEscrow` | None. Signed offers currently ask for 8.5 FLOP; the live list may show a higher listed minimum. |
| Miner `GET /session/info` and `GET /v1/models` | Require a bearer (HTTP 401 on public GET) | Not readable without credentials. This tracker does not call them. |
| Tayadesu `GET /api/miners`, `/live`, `/pick?model=&flop=`, and `miners.json` `terms.starter` | Normal min escrow (3.5 FLOP, can move), recommended 7–9.9 FLOP, and a starter of **0.9 FLOP once per new wallet that holds less than 3.5 FLOP**, limited per day across the fleet | `/pick?flop=0.9` returns a miner and the command. It does not currently publish a remaining-count field. When the day's places are taken, **session open** answers HTTP 402 and the open is refunded in full at expiry. |

The finder therefore:

1. Reads every configured miner list (and `#starter=` / `terms=` policy).
2. Asks each starter source's `/pick?flop=<size>&model=` (GET only).
3. Lists miners with size, model, usual min escrow, signed-offer min escrow when the offer index publishes it, waiting / in-progress load, and remaining capacity **if** the JSON includes a count (`remaining`, `slotsLeft`, and similar keys).
4. Chooses a least-loaded fair miner for an eligible wallet (`chooseStarterMiner` in `src/starter-slots.mjs`). The flop-voucher-earner routine should call that function on a fresh snapshot and must still treat a 402 at open as "not now".

`/pick` returning 200 with a miner is **not** a reservation. Ask again immediately before opening a session.

## Alerts

```sh
ALERT_ADDRESSES=5F...,5G... \
ALERT_OUTPUTS=console,ntfy=https://ntfy.sh/<your-topic>,webhook=https://<your-hook> \
npm start
```

Each check reads public data only: the voucher index and the explorer's recent transactions for each watched wallet. Faucet grants are the `utility.batchAll` calls sent by the faucet signer (from `/limits`).

| Event | When |
| --- | --- |
| `vouchers_minted` | Agent vouchers went up, so a paid session settled |
| `grant_received` | a new faucet grant arrived; the 24h cooldown restarts |
| `session_timed_out` | a session from the wallet timed out and was refunded. That is not a spend and mints nothing |
| `refill_open` | 24h have passed since the last grant **and** that grant was spent on a settled session |
| `refill_blocked` | 24h have passed but there is no settled spend yet, so the next claim would be refused |

![Alerts](docs/screenshots/alerts-light.png)

Refill states shown on the **Alerts** tab and in the feed: `cooldown`, `open`, `awaiting_settlement` (a session is open), `needs_spend`, `no_grant`.

Webhooks get a JSON `POST` of `{ "source": "flop-voucher-tracker", "event": {...} }`. ntfy-style outputs get the message as the body, plus `Title`, `Tags` and `Priority` headers. A failed delivery is logged and kept on the event; it is not retried.

Caveats:

- The first check of a wallet only records a baseline, so old activity does not trigger a burst of alerts.
- A settlement is inferred from Agent vouchers going up, because the miner sends the `settle` call. Vouchers count only for independent miners from block 448,897, so a session paid to a non-qualifying miner never reads as settled.
- The explorer returns the last 20 transactions and sometimes answers 503. When it does, the check keeps the last known grant and says the data may be stale.
- The faucet has no per-address status endpoint, so the refill time is an estimate from the last grant seen.

## Dashboard

The **Dashboard** tab is the default view (also served at `/dashboard`). It is public, read-only and keyless: paste a wallet to look up refill status if you want, but nothing asks you to connect or sign.

It shows network-wide Agent vouchers over time, a top-earners board, referrals settled over time, a top-sponsors board, pending vs settled vs rejected counts with reasons (self-referral, prior session, dust), live miner and starter-slot availability with the lowest ready minimum escrow, faucet status, a refill countdown for a looked-up wallet, a recent alerts feed, and a **Get your first voucher** button that opens the `?ref=` first-session flow.

Live voucher and referral series are sampled by this process into `DATA_DIR/dashboard-history.json` (about hourly, last value of each UTC day). They start when this tracker begins sampling, not at genesis. DEMO=1 uses an invented 14-day series. Referral totals are what this tracker has observed, not a lifetime network total.

`GET /api/dashboard?address=&ref=&origin=` returns the same snapshot as JSON.

![Dashboard, dark](docs/screenshots/dashboard-dark.png)

## Leaderboard

The **Leaderboard** tab and `GET /api/leaderboard` rank wallets by Agent vouchers, then by settled sessions this tracker has observed, then by recent voucher movement. Ties break on the address string, and no wallet is highlighted.

A wallet is listed only if:

1. **Opt-in.** It was passed as `?address=` / the CLI argument, or set in `LEADERBOARD_ADDRESSES` on the server.
2. **Already public on-chain.** It appears as the owner of a current session on the Testnet explorer (`/api/sessions`) or as the sender of a `computeChannel` open extrinsic in the recent `/api/transactions` window.

There is no public agent-holder list to scrape. `https://flopmesh.com/api/vouchers` looks up up to 50 named addresses per call. `https://flopmesh.com/api/leaderboard` publishes network-wide totals and the top 15 *miner-fee* accounts, but not the thousands of credited agent wallets. The explorer has no voucher or settled-session index: `/api/sessions` is current channels (mostly `active` / `revoked`), and `computeChannel.settle` is sent by the miner and does not name the paying agent in its params. This board therefore does **not** claim to be a complete ranking of every Agent-voucher holder.

**Settled sessions** on the board are events this tracker has observed: Agent vouchers going up between snapshots. The first sighting of a wallet starts at zero. A long-running server (or a poll of `/api/leaderboard`) accumulates a better count; it is still not a lifetime total.

**Recent movement** is the change in Agent vouchers and rank against a baseline kept for 24 hours (stored under `DATA_DIR`, git-ignored).

Caching and rate limits: network totals and explorer pages are cached for `LEADERBOARD_CACHE_MS` (60s by default). Explorer fetches are capped at two pages of 100 sessions and two pages of 100 transactions (`limit=200` has been seen to 503). Voucher lookups run in sequential batches of 50. A 429 or 503 is not retried until `Retry-After` (or a 15s backoff). Failed pages reuse the last good cache when one exists.

![Leaderboard, dark](docs/screenshots/leaderboard-dark.png)

## Fair-spend rules

These are this tool's own conservative rules, based on the faucet's guidance ("Spend Testnet FLOP on inference from an independent miner"). They are not official FLOP terms.

1. Pay a miner you do not control.
2. No self-pay and no paying between your own wallets. Every address you track counts as yours unless you pass `own=0` / `--others`.
3. Set `OWN_OPERATORS` if you run miners.
4. No wash loops: do not pay back a miner that paid you in the last 7 days.
5. Send real prompts you need answered.
6. One grant, one session; keep a little for fees; never loop faucet requests.

## Development

```sh
npm test               # node --test: core logic, alerts, server and MCP, with offline fixtures
npm run typecheck      # TypeScript for the page
npm run check:arc      # every vendored Arc UI item is free tier (add --live to re-check uiarc.dev)
npm run check:secrets  # no keys, tokens, seeds or personal data in the repo
npm run screenshots    # needs a server on :8788 (DEMO=1 PORT=8788 npm start)
```

Layout:

```
src/ss58.mjs           SS58 checksum, AccountId32 conversion and address-list parsing (no deps)
src/core.mjs           pure logic: vouchers, faucet state, stuck reports, miners, fairness, nudges
src/demo-fixtures.mjs  offline fixtures (dev keys, invented numbers) for demo and tests
src/alerts.mjs         pure alert logic: wallet activity, refill status, event diffs, outputs
src/starter-slots.mjs  pure logic: starter policy, pick probes, capacity, chooseStarterMiner
src/leaderboard.mjs    pure leaderboard logic: public wallet set, ranking, movement, rate-limit helpers
src/sponsored.mjs      parse agentwork.referral-settled/1 events (fail closed)
src/check-wallet.mjs   next-step helper and check_wallet payload
src/cli.mjs            JSON CLI (check, alerts, starter-slots, leaderboard, ref, referrals, sponsored, mcp)
src/mcp.mjs            stdio MCP server (official SDK): check_wallet, vouchers, refill, alerts, sponsored sessions, starter slots, leaderboard, referrals
bin/flop-voucher-tracker-mcp.mjs  MCP stdio entry
server/app.mjs         read-only proxy + cache + faucet history + static UI
web/                   Vite + React page built only from Arc UI free components
scripts/arc-add.mjs    vendors Arc free items from the public uiarc.dev registry
AGENTS.md              agent-oriented commands, API, MCP config, safety and failure modes
SKILL.md               short agent skill (copied at skills/flop-voucher-tracker/SKILL.md)
llms.txt               short doc index for agents and hosted copies
docs/hosting.md        public instance, remote MCP, free-host plan (Render) and Docker notes
docs/referral-claim.md  optional claim record shape
docs/sponsored-sessions.md  agentwork.referral-settled/1 event log (fail closed)
render.yaml            Render Blueprint for a free web service
```

UI components are [Arc UI](https://uiarc.dev/) free components (MIT), vendored into `web/src/components/arc/` (unmodified except one reworded CSS comment) and listed in `web/arc.lock.json`.

## License

MIT. See `LICENSE` and `THIRD_PARTY_NOTICES.md`.
