---
name: flop-voucher-tracker
description: Use when checking FLOP Testnet Agent vouchers, faucet refill status, starter-session slots, referral links, or sponsored sessions for an SS58 wallet; or when running or configuring the keyless flop-voucher-tracker CLI, HTTP API, or MCP server. Do not use it to claim faucet funds, open sessions, or handle keys.
---

# FLOP Voucher Tracker

Read-only, keyless tracker for FLOP Testnet Agent vouchers. Needs Node.js 22.15 or later. It never signs, claims, spends, or handles a seed or private key.

Examples use the public Substrate development key Alice: `5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY`.

From a checkout you can substitute `node src/cli.mjs` for the `npx` commands below. See the repo-root `AGENTS.md` for the HTTP API, safety rules and failure modes.

## MCP server

Start the stdio server with:

```sh
npx -y github:HuKiFl1/flop-voucher-tracker mcp
```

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

From a checkout, use `"command": "node"` and `"args": ["./bin/flop-voucher-tracker-mcp.mjs"]`, with the checkout as the working directory. Optional `DEMO=1` serves invented demo data (public dev keys only).

Prefer the `check_wallet` tool for a one-shot view (vouchers, idle FLOP, refill state, next step, sponsored sessions). Other read-only tools: `get_vouchers`, `refill_status`, `recent_alerts`, `sponsored_sessions`, `starter_slots`, `leaderboard`, `referral_link`, `referrals`. None of them sign, claim, or spend.

### Hosted remote MCP (no install)

If the free public instance is up, skip `npx` and point a URL-based client at it: `claude mcp add --transport http flop-voucher-tracker https://flop-voucher-tracker.onrender.com/mcp`, or in Cursor `{ "mcpServers": { "flop-voucher-tracker": { "url": "https://flop-voucher-tracker.onrender.com/mcp" } } }`. Same read-only tools. `GET https://flop-voucher-tracker.onrender.com/api/health` checks it; it sleeps when idle, so retry once after about a minute. On HTTP 429 wait `Retry-After`. History resets on restart. If it is down, use the `npx` config above.

## 1. Check a wallet

```sh
npx -y github:HuKiFl1/flop-voucher-tracker check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

The JSON includes faucet state, `freeFlop`, `agentVouchers`, a spend `nudge` (`spend`, `starter`, `below_min`, `claim`, `no_miner`, or `is_miner`), `refill`, a recommended `nextStep`, and `sponsored` sessions. Pass several addresses as a comma-separated list. Add `--others` if the addresses are not yours, so the self-pay check between them is skipped.

Or call the MCP tool `check_wallet` with the same address.

## 2. Find a starter slot

```sh
npx -y github:HuKiFl1/flop-voucher-tracker starter-slots 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

Lists independent miners that still advertise a starter session (size, model, load, remaining capacity when published). A 200 from `/pick` is not a reservation; HTTP 402 at session open usually means today's places are taken. This tool never opens a session or spends FLOP.

## 3. Get a refill status

```sh
npx -y github:HuKiFl1/flop-voucher-tracker alerts 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

Or call the MCP tool `refill_status` with the same address. Refill state is `cooldown`, `open`, `awaiting_settlement`, `needs_spend`, or `no_grant`. The 10 FLOP refill opens 24 hours after the last grant only if that grant was spent on a settled session; otherwise the next claim can be refused with `agent_spend_missing`.

The first `alerts` run only records a baseline; later runs report what changed.

## 4. Make a referral link

```sh
npx -y github:HuKiFl1/flop-voucher-tracker ref 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY --origin https://tracker.example
```

Returns a keyless `?ref=<sponsor>` URL and the four first-session steps (claim, pick a miner or starter slot, open as `channel.agent`, settle). The link is only a guide. A referral settles from a public FLOP transfer plus the newcomer's first settled session, never from the click alone, and never for a self-referral.

## 5. Counted sponsored sessions

```sh
npx -y github:HuKiFl1/flop-voucher-tracker sponsored 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

Or call the MCP tool `sponsored_sessions`. This reads an optional `agentwork.referral-settled/1` event log (`REFERRAL_EVENTS` or `DATA_DIR/referral-settled.json`). If no log is present or an event is not well-formed, the result is `available: false` and empty lists — it does not invent sessions from transfers. See `docs/sponsored-sessions.md`.

## 6. Cite what you read (provenance)

Every MCP tool result and CLI JSON output has a `provenance` object: `block_number`, `block_hash` and `block_time` of the chain head (always the finalized head; `head` is `finalized`), its `state_root`, `read_at`, `source` (`live-rpc`, `cache` with `cache_age_s` and `refresh_interval_s`, or `none`), `status`, and `rpc` (default `https://testnet.flop.network`). When you report a verdict, cite `block_hash` and `read_at` so it can be rerun. If `status` is `stale` or `unknown`, say so and do not cite a block; the tracker never invents one.

`provenance.data_path` says where the payload came from, because the payload is not read from the RPC: `refill_status` uses the stored alert snapshot for a watched wallet (refreshed every `ALERT_POLL_MS`, 300 s, by a polling server; the stdio MCP server never polls) and a live faucet + voucher index + explorer preview otherwise (cached 15 s / 30 s / 60 s). `sponsored_sessions` re-reads a local event log on every call and makes no network calls. AGENTS.md has the table for every tool.


## 7. Prove a balance and verify a citation

Only finalized heads are read: FLOP Testnet finalizes with AlephBFT (not GRANDPA), so the reorg depth assumed is 0, and there is no best-head fallback. `provenance.state_root` is bound to `block_hash` by hashing the header locally.

A block hash alone does not prove what was read. For a balance you need to prove, call `prove_balance` (or `npx -y github:HuKiFl1/flop-voucher-tracker prove <ss58> > citation.json`). It returns a citation with the header, `state_root`, storage keys, values and the `state_getReadProof` nodes for `System::Account` and `Timestamp::Now`. Anyone can check it with `verify_citation` (or `verify citation.json`): `valid` and `invalid` are final; `proof_valid_finality_unchecked` and `not_finalized_on_node` mean retry. The verdict is about that block only, not the balance now.

For vouchers you need to prove, call `prove_vouchers` (or `prove-vouchers <ss58> > vouchers.json`). It proves the account's voucher balance under every Ledger instrument (`Assets::Account`, per leg: agent, miner fee, block reward), holds, network supply, and the instrument set against its on-chain counter, so the **balance is complete**. Pass `receipts` (pending `Ledger::Credits` ids, e.g. from an indexer) to prove pending credits one by one; each must pay this account and is counted once. Say receipts are complete only when `vouchers.receipts.complete` is true; otherwise report `unlisted_credits_in_state`. `verify_citation` recomputes the summary from the proven items.

To size a claim on an account's future voucher proceeds (sizing input only), call `prove_claim_basis` (or `prove-claim-basis <ss58> > basis.json`). It returns a claim-basis citation: voucher samples at several FINALIZED blocks (AlephBFT, reorg depth 0), a `basis` recomputed from them (the sizing figure is the MINIMUM Agent balance over the window; holds are reported, never added) and, for any `<block>:<index>` hints you pass, proven `FLOPCLAIM` remarks signed by the account (`bind`: an EVM address speaks for it; `pledge`: a note id) with the resulting `binding` and `liens`. Build a remark payload with `claim_remark` (it never signs; the account holder submits it from their own wallet). Check it with `verify_citation` or `verify basis.json --rpc2 <other node> --require-sources 2`: `valid` needs that many distinct nodes to confirm every cited block, any contradiction is `invalid`, and `proof_valid_finality_unchecked` / `not_finalized_on_node` mean retry. Say plainly that nothing on FLOP locks a voucher, so this proves a quantity and control, not that the proceeds are unpledged elsewhere.

To show that nothing touched an account's vouchers between two blocks (absence, not just presence at one block), call `prove_window` (or `prove-window <ss58> --span 600 > window.json`; add `every_block` / `--every-block` for windows of at most 120 blocks). It returns a window-proof citation: Merkle range proofs of the whole `Ledger::Credits` map plus the account's voucher, hold, nonce and runtime entries at two (or every) FINALIZED state roots, the headers between them linked by parent hash, and optional signed-extrinsic hints counted against the account nonce. Report `result.gap`: `empty` (every block proven, nothing found, every signed extrinsic accounted for), `not_empty` (cite the block-dated `findings`), or `empty_at_proven_blocks_only` (say what `result.open` lists as not ruled out). A credit created and settled inside one block is never in a state root, so it is not covered. Verify with `verify_citation`; `proof_valid_finality_unchecked` and `not_finalized_on_node` mean retry.

To show what happened INSIDE each block of a short window (a credit that lands and settles between two samples nets to zero in state, so state roots alone cannot rule it out), add `events: true` to `prove_window` (or `prove-window <ss58> --events --span 16 > events.json`; at most 120 blocks, 16 on the hosted copy). It adds a `System::Events` storage proof at every block in (from, to], decoded with runtime metadata pinned by hash to each block's proven spec version, and returns `schema: flop-voucher-tracker/window-proof@2`. Report `result.events.verdict`: `complete_empty` (every block proven and decoded, nothing names the account, balances reconcile), `not_empty` (cite `result.events.findings`: block, event index, kind such as `credit_issued` or `voucher_transfer_out`), or `incomplete_proof` (name the blocks in `result.events.missing`; never call that empty). Verify with `verify_citation` online; offline it needs `verify events.json --offline --metadata <file>` and otherwise answers `metadata_unavailable` (retry). Since 0.11.1 each block's spec version is its proven `System::LastRuntimeUpgrade`, never `state_getRuntimeVersion(N)` (one block early on a `set_code` block), cross-checked against the parent's proven `LastRuntimeUpgrade`, the `RuntimeEnvironmentUpdated` digest (`0x08`) in the headers and the node's recorded runtime version; a block that fails the cross-check is listed in `result.events.missing` and not decoded (README: Executing runtime per block).

Decoder provenance (0.12.0): each block's events are decoded with the metadata of the runtime `:code` that executed it, keyed by `blake2_256(:code)` read with a storage proof at the parent state (never by spec_version, which stays a label: `set_code_without_checks` can swap code at an unchanged spec). Read `result.events.code`: `mode` (`digest` reads `:code` at the window start and at every `RuntimeEnvironmentUpdated` block; add `code_every_block: true` / `--code-every-block` to read it at every block and catch a write with no digest, about 2.6 MB per block), `swaps[]` (`silent_code_swap`, `spec_upgrade`, `code_swap_spec_unobserved`, `undeclared_code_change`, `noop_code_write`), `executing_code_hashes` and `storage_layout`. Start a window one block before a suspected swap, and use an archive node (a pruned node cannot serve `:code` for old blocks; the blocks are then named `missing`, never guessed). Storage citations (`prove_balance`, `prove_vouchers`, `prove_claim_basis`, windows without events) pin the same executing `:code` hash at each cited state, use it for `storage_layout`, record a same-spec swap, and refuse a layout-changing swap or a pruned `:code`. Pre-0.12 citations still verify.

Executed runtime (0.13.0): the metadata is no longer the node's word. For each executing `:code` hash the tracker fetches the blob (from the node, or `verify --code <file>`), requires `blake2_256(blob)` to equal the proven leaf, decompresses it (zstd, 50 MiB bomb limit), runs `Core_version` and `Metadata_metadata` in a local wasm executor (allocator and logging only; any other host function fails closed with `missing_host_function`), checks the executed metadata declares the storage layouts, hashers and remark call the decoders assume (else `layout_changed`), and uses it for event decoding and the chain label. The node's `state_getMetadata` / `state_getRuntimeVersion` are cross-checks: a disagreement refuses the cite (`node_disagrees`) and makes verify `invalid`. Read `code.runtime` / `code.runtimes[]` / `events.metadata[].runtime` (`metadata_source: "local_execution"`) and `storage_layout: "verified_by_execution"`. The chain spec's `codeSubstitutes` must be empty: the FLOP Testnet release spec is pinned by sha256 and recomputed to the genesis hash; for another genesis pass `--chain-spec <file>` / `FVT_CHAIN_SPEC`. New retry verdicts: `runtime_unavailable` (no node served the blob; retry or pass `--code`) and `chain_spec_unavailable`. Out of scope, stated: V8 executor and allocator-copy determinism; `:heappages` not read (fixed 2048 extra pages, OOM fails closed); the chain-spec source (the FLOP Labs release; `codeSubstitutes` is not covered by the genesis hash; local node overrides are invisible over RPC); finality is the node's word; signatures are trusted to finalized inclusion; `digest` mode assumes a digest per `:code` write; windows without `events` execute only at snapshots; MCP/HTTP verify re-execute from the node (offline re-execution is CLI `--code` only). Needs Node.js 22.15+.

Voucher totals from `get_vouchers` / `check_wallet`, and faucet, explorer and miner data, are **unproven** indexer or off-chain data: `provenance.data_path.sources[]` says `proven: false` with a `proof_reason`. Say so when you cite them.

## Safety

Keyless and read-only. Do not paste seeds, private keys, or keystore passwords into this tool. Fair-spend checks refuse self-pay, paying an operator you run, and wash loops.
