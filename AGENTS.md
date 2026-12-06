# FLOP Voucher Tracker

A read-only, keyless dashboard, CLI and MCP server for FLOP Testnet Agent vouchers. It looks up public faucet, explorer and miner data; it never holds a key, never signs, and never claims or spends. Give it SS58 wallet addresses and it returns vouchers, idle FLOP, refill status, a recommended next step, starter-session slots, a public leaderboard, referral links and counted sponsored sessions when an event log is present.

Unofficial community tool, not affiliated with Flop Labs. Testnet FLOP has no monetary value.

## When an agent should use this

- Check Agent vouchers, idle FLOP and a fair-spend nudge for one or more wallets.
- See whether the faucet is open and when a wallet's 10 FLOP refill unlocks.
- List miners that still advertise a starter session before a first-grant spend.
- Build a keyless `?ref=<sponsor>` first-session link, or inspect settled referrals.
- Serve or call the HTTP API, or attach the stdio MCP server to an MCP client (`npx -y github:HuKiFl1/flop-voucher-tracker mcp`). Prefer the `check_wallet` tool for a one-shot view.
- Read counted sponsored sessions from an optional `agentwork.referral-settled/1` event log (fails closed if no log is present).

Do not use this tool to claim faucet funds, open compute sessions, broadcast transactions, or handle seeds, private keys or keystore passwords.

## Prerequisites

- Node.js 22.15 or later (`engines.node` is `>=22.15`; local runtime execution uses `zlib.zstdDecompressSync`).
- Network access to the public Testnet faucet, voucher index, explorer and miner lists (not needed for `ref`, or for `DEMO=1` demo data).
- A built UI (`npm run build`) only if you will run the HTTP dashboard (`npm start` / `npm run demo`). The CLI and MCP server do not need a UI build.

Examples below use the public Substrate development key **Alice**: `5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY`.

## Commands

From a checkout:

```sh
npm ci
npm run build        # Arc UI page into web/dist (dashboard only)
npm start            # http://127.0.0.1:8787  (live data)
npm run demo         # demo data, no live wallet numbers needed
```

One-liner, no checkout (CLI and MCP). Omit devDependencies to skip the UI toolchain:

```sh
npx -y github:HuKiFl1/flop-voucher-tracker check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
NPM_CONFIG_OMIT=dev npx -y github:HuKiFl1/flop-voucher-tracker check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

Equivalent forms, once the package is installed:

```sh
npx -y -p github:HuKiFl1/flop-voucher-tracker flop-voucher-tracker check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
flop-voucher-tracker check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
node src/cli.mjs check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

`npx github:HuKiFl1/flop-voucher-tracker <subcommand>` runs the `flop-voucher-tracker` bin. Pass the address after the subcommand, the same as the CLI.

### CLI subcommands

All subcommands print JSON on stdout (except `mcp`, which is stdio MCP or help). Exit `0` on success, `2` on usage or a bad address for `ref`; `verify` exits `0` valid, `1` invalid, `3` retry. Read-only: none of them open a session or spend FLOP.

```
flop-voucher-tracker check <ss58>[,<ss58>...] [--others]
flop-voucher-tracker alerts <ss58>[,<ss58>...]
flop-voucher-tracker starter-slots [ss58][,<ss58>...] [--model <slug>] [--others]
flop-voucher-tracker leaderboard [ss58][,<ss58>...]
flop-voucher-tracker ref <ss58> [--origin <url>]
flop-voucher-tracker referrals <ss58> [--newcomer <ss58>]
flop-voucher-tracker sponsored <ss58>
flop-voucher-tracker prove <ss58>[,<ss58>...]
flop-voucher-tracker prove-vouchers <ss58> [--receipts <0xid,0xid...>]
flop-voucher-tracker prove-claim-basis <ss58> [--samples K] [--spacing M] [--remark <block:index>]... [--rpc2 <https url>]
flop-voucher-tracker prove-window <ss58> [--from <n|0x..>] [--to <n|0x..>] [--span N] [--every-block] [--events] [--link|--no-link] [--extrinsic <block:index>]... [--rpc2 <https url>]
flop-voucher-tracker claim-remark --action bind|pledge --evm <0x..> --evm-chain-id <n> --nonce <n> [--contract <0x..>] [--note <0x..>]
flop-voucher-tracker verify <citation.json|-> [--offline] [--metadata <file>] [--code <file>] [--chain-spec <file>] [--rpc <https url>] [--rpc2 <https url>] [--require-sources <n>]
flop-voucher-tracker mcp [--serve]
```

`--others` treats the addresses as not yours (skips the self-pay check between them). `TRACKER_ORIGIN` (or `--origin`) is the public origin used by `ref` (default `http://127.0.0.1:8787`).

#### `check`

Vouchers, idle FLOP, faucet state, a spend nudge, refill status, a recommended `nextStep`, and any counted sponsored sessions per wallet.

```sh
node src/cli.mjs check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

```json
{
  "faucet": {
    "state": "open",
    "reasons": [],
    "agent": {
      "firstGrantFlop": 1,
      "refillFlop": 10,
      "rolling24hCapFlop": 10,
      "cooldownSeconds": 86400,
      "rolloverRequiresSpend": true,
      "claimPath": "/v1/testnet/agent-claims"
    },
    "pendingGrants": 14
  },
  "accounts": [
    {
      "address": "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      "freeFlop": 9.81,
      "agentVouchers": 38,
      "nudge": {
        "kind": "spend",
        "message": "Spend on an independent miner; holding idle FLOP earns nothing.",
        "maxFlop": 9.5,
        "miner": "example-miner"
      }
    }
  ],
  "invalid": [],
  "openStuckReports": 1
}
```

Nudge `kind` is one of: `spend`, `starter`, `below_min`, `claim`, `no_miner`, `is_miner`.

Each account also includes `refill` (same states as `alerts` / `refill_status`), `nextStep` (`action` plus a message; this tool never claims or opens a session), and `sponsored` (fail-closed: `available: false` and empty lists when no `agentwork.referral-settled/1` log is present).

#### `alerts`

One alert pass, cron-friendly. The first run records a baseline and later runs report what changed. Optional `ALERT_OUTPUTS=console,webhook=https://...,ntfy=https://ntfy.sh/<topic>`.

```sh
node src/cli.mjs alerts 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

```json
{
  "newEvents": [
    {
      "type": "refill_open",
      "address": "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      "title": "Refill open",
      "delivered": [{ "kind": "console", "ok": true }]
    }
  ],
  "wallets": [
    {
      "address": "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      "agentVouchers": 38,
      "freeFlop": 0.31,
      "refill": {
        "state": "open",
        "label": "Refill open",
        "opensAt": "2026-11-30T22:00:00.000Z",
        "spend": "settled"
      }
    }
  ]
}
```

Refill `state` is one of: `cooldown`, `open`, `awaiting_settlement`, `needs_spend`, `no_grant`. Event types include `vouchers_minted`, `grant_received`, `session_timed_out`, `refill_open`, `refill_blocked`, `referral_settled`.

#### `starter-slots`

Which independent miners currently advertise a starter session. Optional address chooses a miner this wallet can cover. Never opens a session.

```sh
node src/cli.mjs starter-slots 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY --model qwen/qwen3-1.7b
```

```json
{
  "summary": { "advertised": 1, "recommended": 1 },
  "notes": [],
  "slots": [
    {
      "name": "example-starter",
      "miner": "5FAKESECRET_q1r2s3t4u5v6w7x8y9z0",
      "endpoint": "https://miner.example",
      "model": "qwen/qwen3-1.7b",
      "operator": "example.com",
      "ready": true,
      "waiting": 0,
      "inProgress": 0,
      "minEscrowFlop": 3.5,
      "offerMinEscrowFlop": 3.5,
      "starterMaxFlop": 0.9,
      "status": "advertised",
      "remainingCapacity": null,
      "capacityPublished": false,
      "recommended": true,
      "note": null
    }
  ],
  "accounts": []
}
```

A 200 from an operator `/pick` is not a reservation. HTTP 402 at session open usually means today's places are taken (refunded in full at expiry).

#### `leaderboard`

Public Agent-voucher board: opt-in addresses plus wallets already visible on the Testnet explorer. Addresses are optional.

```sh
node src/cli.mjs leaderboard 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

```json
{
  "network": { "ok": true, "agentVouchers": 1234.5 },
  "coverage": { "optIn": 1, "public": 20, "listed": 21 },
  "movementWindow": { "from": "2026-11-29T22:00:00.000Z", "to": "2026-11-30T22:00:00.000Z" },
  "warnings": [],
  "rows": [
    {
      "rank": 1,
      "rankDelta": 0,
      "address": "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      "agentVouchers": 38,
      "agentVouchersDelta": 9.5,
      "settledSessions": 3,
      "settledSessionsDelta": 1,
      "referralsSettled": 2,
      "referralsSettledDelta": 1,
      "openSessions": 1,
      "movement": "up",
      "sources": ["opt-in", "explorer"],
      "lastActivityAt": "2026-11-30T20:00:00.000Z"
    }
  ]
}
```

#### `ref`

Emit a `?ref=<sponsor>` first-session link. No network call.

```sh
node src/cli.mjs ref 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY --origin https://tracker.example
```

```json
{
  "ok": true,
  "sponsor": "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
  "link": "https://tracker.example/?ref=5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY&tab=first-session",
  "origin": "https://tracker.example",
  "steps": [
    { "n": 1, "title": "Claim the Testnet faucet grant", "body": "…" },
    { "n": 2, "title": "Pick a 3.5 FLOP miner, or an open starter slot", "body": "…" },
    { "n": 3, "title": "Open the session as your own wallet", "body": "…" },
    { "n": 4, "title": "Settle and earn the first voucher", "body": "…" }
  ],
  "readOnly": true
}
```

The link is only a guide. A referral is settled from public transfers plus a first settled session, never from the click alone, and never for a self-referral.

#### `referrals`

Settled and pending referrals for a sponsor. Optional `--newcomer` inspects one pair.

```sh
node src/cli.mjs referrals 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

```json
{
  "readOnly": true,
  "sponsor": "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
  "link": { "ok": true, "link": "http://127.0.0.1:8787/?ref=5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY&tab=first-session" },
  "windowMs": 604800000,
  "minTransferFlop": 0.5,
  "claims": [],
  "bySponsor": { "settled": 1, "pending": 0, "rejected": 0 },
  "pairs": [
    {
      "sponsor": "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
      "newcomer": "5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty",
      "state": "settled",
      "reason": null,
      "source": "public",
      "channel_id": null,
      "settle_tx": null,
      "transfer": { "at": "2026-11-30T20:00:00.000Z", "hash": "0xdemo", "amountFlop": 3.5 }
    }
  ]
}
```

The newcomer in this invented example is the public Substrate development key **Bob**: `5FHneW46xGXgs5mUiveU4sbTyGBzmstUspZC92UhjJM694ty`.

#### `sponsored`

Counted sponsored / referral sessions for one wallet, read from an optional `agentwork.referral-settled/1` event log (`REFERRAL_EVENTS` or `DATA_DIR/referral-settled.json`). Fail closed: if the log is missing, unreadable, or an event is not well-formed, `available` is `false` and the lists are empty. Never invented from transfers or claims alone.

```sh
node src/cli.mjs sponsored 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

```json
{
  "readOnly": true,
  "available": false,
  "reason": "no event log",
  "address": "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY",
  "asSponsorCount": 0,
  "asNewcomerCount": 0,
  "asSponsor": [],
  "asNewcomer": []
}
```

See [docs/sponsored-sessions.md](docs/sponsored-sessions.md).

#### `prove`

Storage-proof citation of on-chain balances (`System::Account`) and the block time (`Timestamp::Now`) at the **finalized** block. Up to 16 addresses. Exits 1 if the RPC fails, 2 for a bad address.

```sh
npx -y github:HuKiFl1/flop-voucher-tracker prove 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY > citation.json
```

#### `verify`

Checks a citation: header hash and trie proof offline, then (unless `--offline`) the header by hash, canonical hash and finality over `FLOP_RPC_URL` or `--rpc <https url>`. Prints the verdict and every check. Exit 0 `valid`, 1 `invalid`, 3 `proof_valid_finality_unchecked` or `not_finalized_on_node` (retry).

```sh
node src/cli.mjs verify citation.json
node src/cli.mjs verify citation.json --offline
cat citation.json | node src/cli.mjs verify - --rpc https://testnet.flop.network
```

```json
{ "valid": true, "verdict": "valid", "terminal": true,
  "as_of": { "block_number": 539549, "block_hash": "0x4d91…075a", "block_time": "2026-12-01T18:04:07.003Z" },
  "checks": [ { "name": "header_hash", "ok": true }, { "name": "items[1] system_account 5C…: value", "ok": true, "detail": "present" },
              { "name": "canonical", "ok": true }, { "name": "finalized", "ok": true, "detail": "node finalized head #539549 >= #539549" } ],
  "items": [ { "kind": "system_account", "storage": "System::Account", "address": "5C…", "found": true, "decoded": { "free": "…", "nonce": 39576 } } ] }
```

#### `mcp`

Stdio MCP server. On a terminal it prints help and exits; MCP clients that pipe stdin get the server. Pass `--serve` to force stdio.

```sh
npx -y github:HuKiFl1/flop-voucher-tracker mcp
node src/cli.mjs mcp --help
node bin/flop-voucher-tracker-mcp.mjs
```

## HTTP API

The dashboard process (`npm start`) is a Node HTTP server: JSON under `/api/*`, the built Arc UI from `web/dist`, plus `/llms.txt`, `/AGENTS.md` and `/SKILL.md` from the repo root. Only `GET` and `HEAD` are accepted; other methods return `405` `{ "error": "read-only" }`. Responses are cached for 15–30 s (issue search for 15 min). Upstream failures return `502`.

| Route | Returns |
| --- | --- |
| `GET /api/overview?address=a,b&own=1` | Everything the wallets page shows (faucet, vouchers, nudges, miners, reports) |
| `GET /api/faucet` | Faucet state, reasons, agent lane, cap, 24h uptime, recent state changes |
| `GET /api/miners` | Merged miner list and operator concentration |
| `GET /api/reports` | Stuck-claim issue reports from `flop-labs/network` |
| `GET /api/alerts?address=a,b&since=<ms>` | Refill status per wallet and recent alert events (newest first). Hook and topic URLs are masked |
| `GET /api/starter-slots?address=a&model=` | Advertised starter sessions and an optional per-wallet choice. Never opens a session |
| `GET /api/leaderboard?address=a,b` | Public Agent-voucher leaderboard |
| `GET /api/referral-link?sponsor=a&origin=` | Keyless `?ref=` URL and first-session steps |
| `GET /api/referrals?sponsor=a&newcomer=b` | Settled and pending referrals |
| `GET /api/sponsored?address=a` | Counted sponsored sessions from an optional `agentwork.referral-settled/1` log. Fail closed if no log is present |
| `GET /api/dashboard?address=a&ref=&origin=` | Public dashboard snapshot |
| `GET /api/prove?address=a,b` | Storage-proof citation of on-chain balances at the finalized block (up to 16 addresses). 400 bad address, 502 RPC failure (`proof: null`) |
| `GET /api/prove-vouchers?address=a&receipts=0x..,0x..` | Voucher citation for one address at the finalized block (see Voucher proofs). 400 bad address or receipt id, 502 RPC failure (`proof: null`) |
| `GET /api/prove-claim-basis?address=a&samples=&spacing=&remarks=<block:index,...>&rpc2=` | Claim-basis citation for one address (0.9.0, see Claim basis): K finalized voucher samples, window-minimum sizing, proven FLOPCLAIM remarks, binding and liens. 400 bad input, 503 busy (retry), 502 RPC failure (`proof: null`) |
| `GET /api/prove-window?address=a&from=&to=&span=&every_block=1&events=1&link=&extrinsics=<block:index,...>&rpc2=` | Window citation for one address (0.10.0, see Window proofs; `events=1`: see Events completeness, 0.11.0): proven absence across blocks (from, to] with Merkle range proofs at two or every finalized state root, linked headers and nonce-counted signed extrinsics. 400 bad input, 503 busy (retry), 502 RPC failure (`proof: null`) |
| `GET /api/claim-remark?action=&evm_address=&evm_chain_id=&nonce=&contract=&note_id=` | Builds a FLOPCLAIM remark payload for you to submit yourself; no network, never signs. 400 bad input |
| `GET /api/head?tool=<name>` | The finalized chain head (with `state_root`) and data path every tool attaches as `provenance` (omit `tool` for the head only) |
| `GET /api/health` | `{ "ok": true, "samples": <faucet history length> }` |

`own=0` is the HTTP equivalent of `--others`. Default bind is `127.0.0.1:8787`. In production (`NODE_ENV=production`) the process binds `0.0.0.0` unless `HOST` is set. Platforms such as Render also set `PORT`.

## MCP server

A stdio MCP server built with the official TypeScript SDK. It never starts the HTTP listener, never signs, claims or spends, and never asks for a key. Every tool is annotated `readOnlyHint`.

### Claude Desktop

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

From a local checkout, use `"command": "node"` and `"args": ["./bin/flop-voucher-tracker-mcp.mjs"]`, with the checkout as the command's working directory.

### Cursor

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

### Generic stdio clients

Any MCP client that can spawn a stdio process:

```json
{
  "command": "npx",
  "args": ["-y", "github:HuKiFl1/flop-voucher-tracker", "mcp"]
}
```

Or, from a checkout: `"command": "node"`, `"args": ["bin/flop-voucher-tracker-mcp.mjs"]`, working directory set to the checkout. The older form `npx -y -p github:HuKiFl1/flop-voucher-tracker flop-voucher-tracker-mcp` still works. Optional `DEMO=1` in the environment serves invented demo data (public dev keys only).

### Tools

| Tool | Arguments | Returns |
| --- | --- | --- |
| `check_wallet` | `address` (SS58, required) | One-shot view: vouchers, idle FLOP, faucet refill state, recommended `nextStep`, and sponsored sessions (fail closed if no log) |
| `get_vouchers` | `address` (SS58, required) | Agent vouchers, idle FLOP and miner-fee vouchers for one wallet |
| `refill_status` | `address` (required) | Faucet refill state: `cooldown`, `open`, `awaiting_settlement`, `needs_spend`, or `no_grant` |
| `recent_alerts` | `address` (required), `since?` (unix ms or ISO-8601) | Alerts this tracker has already recorded for that wallet. Same source as `GET /api/alerts` |
| `sponsored_sessions` | `address` (required) | Counted sponsored sessions from an optional `agentwork.referral-settled/1` log. Fail closed if no log is present |
| `prove_balance` | `address` (required) | **Proven** on-chain balance and nonce: a storage-proof citation at the finalized block (see Storage proofs and finality) |
| `prove_vouchers` | `address` (required), `receipts?` (up to 64 `Ledger::Credits` ids) | **Proven** voucher balances per leg, holds, network supply and optional pending receipts: a voucher citation at the finalized block (see Voucher proofs) |
| `prove_claim_basis` | `address` (required), `samples?` (1-8), `spacing?`, `remarks?` (`<block>:<index>` hints), `rpc_urls?` (public https) | **Proven** claim basis (0.9.0): K voucher citations at K finalized blocks, the window-minimum Agent balance as the sizing figure, optional proven `FLOPCLAIM` remarks (bind / pledge) with binding and liens. Sizing input only: nothing on FLOP locks a voucher |
| `prove_window` | `address` (required), `from?`, `to?` (block number or hash), `span?`, `every_block?`, `events?` (0.11.0), `code_every_block?` (0.12.0), `link?`, `extrinsics?` (`<block>:<index>` hints), `rpc_urls?` | **Proven** absence across a window (0.10.0): range proofs of `Ledger::Credits` and the account's voucher, hold, nonce and runtime entries at two (or every) finalized state roots, linked headers, nonce-counted signed extrinsics. `result.gap`: `empty` / `not_empty` / `empty_at_proven_blocks_only` |
| `claim_remark` | `action` (`bind`/`pledge`), `evm_address`, `evm_chain_id`, `nonce` (all required), `contract?`, `note_id?`, `genesis?` | Builds a `FLOPCLAIM` remark payload and call data for you to submit yourself from your own wallet. No network; never signs |
| `verify_citation` | `citation` (object or JSON text, required), `offline?`, `rpc_url?` (public https), `rpc_urls?`, `require_sources?` (claim-basis and window citations: distinct nodes that must confirm every block) | Verdict `valid` / `invalid` / `proof_valid_finality_unchecked` / `not_finalized_on_node`, with every check named |
| `starter_slots` | `address?`, `model?` | Advertised starter sessions and an optional per-wallet choice. Never opens a session |
| `leaderboard` | `address?`, `limit?` (1–100) | Public ranking by Agent vouchers, observed settled sessions and referrals settled |
| `referral_link` | `address` (sponsor, required), `origin?` | A keyless `?ref=<sponsor>` URL and the four newcomer steps |
| `referrals` | `address` (sponsor, required), `newcomer?` | Settled and pending referrals attributed from public transfers |

This release registers all fifteen tools. Prefer `check_wallet` for a one-shot view. Each tool returns a JSON text payload with a `provenance` object (see below). Invalid addresses fail without hitting the network.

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
| `prove_window` | **Proven.** One `state_getReadProof` per proven block (range proofs of `Ledger::Credits` and `Ledger::Instruments`, keys listed with `state_getKeysPaged` and then proven complete; point proofs of the account entries), `chain_getHeader` for every linked block, `chain_getBlock` for extrinsic hints; with `events`, one more `state_getReadProof` per block (`System::Events`, `EventCount`, `LastRuntimeUpgrade`) and `state_getMetadata` + `state_getRuntimeVersion` once per runtime at the pinned block | Live on every call, never cached |
| `claim_remark` | None. Built from the arguments; no network | n/a |
| `verify_citation` | The citation you pass in (offline checks), then the RPC: header by hash, canonical hash, finalized head | Live on every call |

A fresh MCP process has an empty cache, so its first call reads every source live. `GET /api/head?tool=<name>` on the HTTP server returns the same provenance object.

## Safety rules

- **Keyless.** The tracker never asks for, stores, or handles a private key, seed, mnemonic, keystore or password.
- **Read-only.** It never signs, claims, broadcasts, or opens a compute session. The spend command it may *show* is a template for you to run with your own tooling.
- **HTTP is GET/HEAD only.**
- **Fair-spend checks** (this tool's own conservative rules, not official FLOP terms): no self-pay; no paying between addresses you track (unless `--others` / `own=0`); no paying an operator you run (`OWN_OPERATORS`); no wash loops (do not pay back a miner that paid you in the last 7 days).
- Wallet addresses you type into the page stay in the browser; the server only forwards them to the public voucher index.

## Failure modes

- **Faucet 503s.** `/health` or `/limits` may answer 503 (often `faucet_busy`). The tracker still reads any JSON body and folds it into faucet state (`open`, `degraded`, `closed`, `unreachable`). Open stuck-claim issues on `flop-labs/network` are listed next to that state, because the faucet can report `open` while claims still stick.
- **Explorer 503s.** Testnet explorer pages (`/api/accounts/…/transactions`, `/api/sessions`, `/api/transactions`) sometimes return 503 (for example "Era-T reader unavailable"), especially on large pages. The tracker honours `Retry-After`, reuses the last good cache when one exists, and marks the result stale. It reads only the chain head from the RPC (for `provenance`), not balances or sessions, so refill estimates and explorer-backed boards may lag until the explorer recovers. Compare `provenance.data_path.sources[].age_s` with the head to see how old a payload is. Voucher totals from the community voucher index can still succeed independently.
- **`agent_spend_missing`.** The 10 FLOP refill unlocks only after the previous grant has a settled spend on an independent miner. If the grant is still idle, or a session timed out and refunded, the next claim can be refused with `agent_spend_missing`. Refill state shows `needs_spend`. A settled starter or regular session clears it.
- **Starter 402.** A live `/pick` of 200 is not a reserved slot. Session open may still return HTTP 402 when that day's starter places are taken; the open is refunded in full at expiry. Ask again immediately before opening, with your own tooling.

- **RPC busy.** The public RPC sometimes answers 429 ("Too many connections") or times out. Tools still answer; `provenance.status` is `stale` (last good head, with its age) or `unknown` (all block fields `null`). Never cite a block from an `unknown` provenance. `prove` fails outright (no citation is better than an unproven one); `verify` keeps its offline result and says `proof_valid_finality_unchecked`, so retry later or pass `--rpc` for another node.
- **Voucher totals from `get_vouchers` / `check_wallet` are unproven.** They come from the voucher index. When you need proof, call `prove_vouchers`: the balance per leg is complete; pending receipts are complete only if `receipts.complete` is true.

## Hosted copy

A free public instance is intended at `https://flop-voucher-tracker.onrender.com` (Render free web service from `render.yaml`; see `docs/hosting.md`). It serves the dashboard, the HTTP API above, `/llms.txt`, `/AGENTS.md` and `/SKILL.md`, and a remote MCP endpoint, so an agent needs no install.

- Check it is up: `GET https://flop-voucher-tracker.onrender.com/api/health` returns `{"ok":true,...}`. The free plan sleeps after 15 minutes idle; the first request can take about a minute, so retry once before concluding it is down. If it stays down, run locally with `npx -y github:HuKiFl1/flop-voucher-tracker mcp`.
- Remote MCP: `POST https://flop-voucher-tracker.onrender.com/mcp` (streamable HTTP, stateless, JSON responses, no sessions). Claude Code: `claude mcp add --transport http flop-voucher-tracker https://flop-voucher-tracker.onrender.com/mcp`. Cursor: `{ "mcpServers": { "flop-voucher-tracker": { "url": "https://flop-voucher-tracker.onrender.com/mcp" } } }`. Same read-only tools as stdio, including `prove_balance` and `verify_citation`. `GET /mcp` is 405 by design.
- Limits: `/mcp` and the proof routes are rate limited per client (30/min; a claim-basis proof costs 5 hits and a window proof 10; `every_block` is capped at `WINDOW_MAX_DENSE_BLOCKS` and `events` at `WINDOW_MAX_EVENT_BLOCKS`, both 16 on the hosted copy). On `429`, wait `Retry-After` seconds. The chain head is cached for 10 s and `provenance` says whether it was `live-rpc` or `cache`. If the RPC is rate limiting, `provenance.status` is `stale` or `unknown`: report that, do not cite a block.
- History (faucet uptime, dashboard series, alert baselines) resets whenever the free instance restarts. Live reads are unaffected.
- Verify a hosted citation yourself: pipe it to `verify` locally (`npx -y github:HuKiFl1/flop-voucher-tracker verify -`). Do not trust the host's own word that a citation is valid.
- To run your own copy: `https://render.com/deploy?repo=https://github.com/HuKiFl1/flop-voucher-tracker`. A `Dockerfile` is included for Fly, Railway or any container host. Vercel, Netlify and Cloudflare Pages are not drop-ins: this is a long-running Node server, not a static site or short-lived function. Locally, `REMOTE_MCP` is off and the server is GET-only.
- Set `TRACKER_ORIGIN` only for a custom domain; on Render, referral links use `RENDER_EXTERNAL_URL`.
