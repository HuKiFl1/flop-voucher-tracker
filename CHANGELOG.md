# Changelog

## 0.11.1

- Executing runtime per block, from the Technocore builders review (42193, confirmed in 42194): on a `set_code` block, `state_getRuntimeVersion(N)` names the new spec one block early, because it reads N's own state, which already holds the new `:code`. Each block's event decoder is now chosen only by the `System::LastRuntimeUpgrade` proven in that block's events proof. Checked on FLOP Testnet at the `set_code` block 745004: `LastRuntimeUpgrade` 1014042 (the executing spec), node runtime version 1014047.
- Cross-check for upgrade boundaries (42195): for each block N, `LastRuntimeUpgrade` at N is compared with the proven value at parent(N), with the `RuntimeEnvironmentUpdated` digest item (`0x08`) in the headers of N and parent(N) (part of the block hash), and with the node's `state_getRuntimeVersion` at N and parent(N). A block is flagged in `result.events.missing` and not decoded when `LastRuntimeUpgrade` is missing at N or proven absent at parent(N), its spec_version went down, it changed from the parent without a digest in the parent header, it changed in a block whose own header signals a code change, the parent signals a code change but it is unchanged, or the node reports a different runtime away from a `set_code` block. The expected one-block-early node answer on a `set_code` block is not flagged.
- `events.node_runtime_versions[]` records the node's `state_getRuntimeVersion` at `from`..`to` (the node's word, not proven) so offline verify replays the same cross-check; online verify returns `invalid` if the node contradicts a recorded value. 0.11.0 citations without it still verify; offline they get the proven checks only.
- Assumption documented (README, AGENTS.md): stock FRAME executive, `:code` written directly (`system_version` <= 2; FLOP Testnet reports 1). `set_heap_pages` also emits the digest, so it flags conservatively. The `:code` blob is not proven.
- Tests: the live set_code boundary fixture, synthetic set_code and unusual-path windows, missing `LastRuntimeUpgrade`, node disagreement, offline replay and order independence.

## 0.11.0

- Events completeness, from the Technocore builders review: a credit that lands and settles between two samples nets to zero in state, and `Ledger::Credits` is keyed by receipt hash, so a range proof over it can say "nothing pending at these roots" but never "nothing happened in this window". `prove_window` with `events: true`, CLI `prove-window <ss58> --events` and `GET /api/prove-window?...&events=1` now add a `System::Events` storage proof (with `System::EventCount` and `System::LastRuntimeUpgrade`) at EVERY block in (from, to], against that block's `state_root`, with the headers from..to linked by `parent_hash`. Stock FRAME clears `System::Events` each block, so this covers what every block emitted with no gap, and needs no runtime change. Schema `flop-voucher-tracker/window-proof@2`; `@1` citations verify exactly as before.
- Decoding pinned to the spec version: a dependency-free metadata V14 parser and fail-closed SCALE decoder (`src/scale-metadata.mjs`). Each citation pins the `blake2_256` of the runtime metadata per spec version, read at the block whose state holds the code that ran the window; each block's spec version is proven by its own `LastRuntimeUpgrade`. Unknown pallet or event index, `BitSequence`, a length past the end, a trailing byte, an `EventCount` mismatch, a missing pin or metadata without the expected `Ledger` / `Assets` / `Holder` event shapes make that block `missing`, never empty. Only V14 is accepted. Release pin: `flop-testnet/1014042` = `0x885c58cb1af02943a4b45c727c0b2f1ca21000aacd5e814aa83f9d2c81cbc57c`.
- Event names read live from the FLOP Testnet metadata (spec 1014042): `Ledger.Credited(instrument, beneficiary, units, replay_key)`, `Ledger.Issued(instrument, beneficiary, units)`, `Ledger.Transferred(instrument, from, to, units)`, `Ledger.Reserved / Increased / Exited(hold, ...)`, plus `Assets.*` under the instrument id and `Holder.Held / Released / Burned`. A settled session emits `Ledger.Issued` and `Assets.Issued` of the same amount in the same extrinsic.
- `result.events`: `verdict` (`complete_empty` | `not_empty` | `incomplete_proof`), `missing[]` naming each block without a verified, decodable proof, block-dated `findings[]` (`credit_pending`, `credit_issued`, `voucher_transfer_in` / `_out`, `asset_*` with balance delta, `hold_*`), `mentions[]` (other events naming the account), and per-leg `reconcile` of the `Assets::Account` change between the ends against the event deltas (`unreconciled` fails the verdict). With events, `gap` is `empty` only when the events are `complete_empty` and the nonce accounts for every signed extrinsic; `empty_of_voucher_events` when only the latter is open.
- Verify: re-checks every events proof, reads the pinned metadata from the node at the pinned block (hash and runtime version must match, else `invalid`), re-decodes and recomputes. Offline: `verify <file> --offline --metadata <file>` (raw, hex, JSON reply or `.gz`); without it the verdict is `metadata_unavailable` (retry). Cross-check nodes (`--rpc2`) that serve different metadata for the pinned block make citing refuse.
- Caps: at most 120 event blocks locally, `WINDOW_MAX_EVENT_BLOCKS` (16 in `render.yaml`) hosted; default events span 16; events need linked headers. Per-block proof 2 to 55 KB on FLOP Testnet, about 10 KB typical. `EVENTS_RPC_TIMEOUT_MS` (default 60000, 30000 hosted) for those reads. Online events verifications are capped by `EVENTS_VERIFY_MAX_CONCURRENT` (default 2); the node metadata read is cached per node and block hash.
- Limits: events are what the runtime emits (a write without an event is caught only by the endpoint reconciliation); metadata comes from the node, pinned by hash, and the runtime code is not proven; Ledger hold events are keyed by hold id and count only through `Holder` events; finality is still the node's answer (finalized heads only).
- Tests: the real FLOP Testnet metadata and one real block's `System::Events` read proof as fixtures (decode, `EventCount`, `Ledger.Issued` + `Assets.Issued` pairing, dropped node, truncated and padded values), decoder fail-closed cases, and a synthetic runtime for events windows: issue-and-transfer-out inside one block that 0.10 `every_block` calls empty, credit pending then settled between samples, a block the node will not prove, undecodable events, `EventCount` mismatch, unreconciled balance, holds, mentions, tampering, lying metadata, wrong runtime, offline metadata, spec change, cross-node metadata disagreement, shuffles, monotone and terminal folds, caps, and MCP / HTTP / CLI wiring. Opt-in live smoke: `FVT_LIVE=1 node --test test/live-events.test.mjs`. No new dependencies. Still read-only and keyless.

## 0.10.0

- Window proofs: proven absence across a block window, not just presence at one block. New MCP tool `prove_window`, CLI `prove-window <ss58> [--from <n|0x..>] [--to <n|0x..>] [--span N] [--every-block] [--link|--no-link] [--extrinsic <block:index>]... [--rpc2 <https url>]` and `GET /api/prove-window?address=&from=&to=&span=&every_block=1&link=&extrinsics=&rpc2=`, returning `flop-voucher-tracker/window-proof@1`. `verify_citation` / `verify` detect the schema.
- Merkle range proofs (`src/trie-range.mjs`). A range proof proves the COMPLETE set of keys in `[start, end)` under a state root: every key with its value, and that no other key exists there. The verifier enters every subtree that overlaps the range; a node it needs and does not have is `incomplete_proof`, never "empty". The prover gets exactly those nodes from one `state_getReadProof` over the range's two boundary keys plus every key in it. Checked live: `Ledger::Instruments` (3), `Ledger::Credits` (0) and `Assets::Asset` (3) prove complete, and leaving any listed key out of the proof makes it fail.
- What a window proof carries: at two finalized state roots (or every block with `every_block`, at most 120) a range proof of the whole `Ledger::Credits` map and of `Ledger::Instruments`, plus the account's `Assets::Account` and `Holder::BalancesOnHold` per leg, `System::Account` (nonce) and `System::LastRuntimeUpgrade`; the headers between the ends linked by `parent_hash` (default up to 128 blocks, `link=true` up to 4096); optional signed extrinsics from the account proven against `extrinsics_root`.
- Transition evidence (what two endpoint roots cannot show on their own): `every_block` catches a credit or balance change that appears and disappears between samples; `nonce(to) - nonce(from)` is the exact number of signed extrinsics the account got included, so 0 rules out any FLOPCLAIM remark in the window and a fully proven set is complete; equal `LastRuntimeUpgrade` at both ends rules out a runtime upgrade in between (a change fails closed).
- `result.gap` is `empty`, `not_empty` (block-dated `findings`) or `empty_at_proven_blocks_only`; `result.open` lists what is not ruled out. Order independent (anchors, headers and extrinsics are sets), block-dated, finalized only, and more evidence never turns `not_empty` back into empty.
- Hosting: `/api/prove-window` costs 10 limiter hits and shares the claim-basis concurrency cap; `WINDOW_MAX_DENSE_BLOCKS` (default 120, 16 in `render.yaml`) caps `every_block`.
- Limits: a credit created and settled inside one block's execution is never in a state root (needs per-block `System::Events` proofs; not in this release); more than 256 pending credits at one block is refused; finality is the node's answer, not a checked AlephBFT justification.
- Tests: range proofs against brute force on random tries (prefix and arbitrary ranges, empty ranges, every proof node dropped in turn, wrong root, oversize), a synthetic linked chain with minimal read proofs (transient credit and balance caught only by `every_block`, nonce accounting and contradiction, reaped account, runtime upgrade, a node hiding a credit from its key listing, tampering, broken linkage, shuffles, monotone evidence, finality and cross-node checks) and MCP / HTTP / hosted / CLI wiring. No new dependencies. Still read-only and keyless.

## 0.9.0

- Claim basis. New MCP tool `prove_claim_basis`, CLI `prove-claim-basis <ss58> [--samples K] [--spacing M] [--remark <block:index>]... [--rpc2 <https url>]` and `GET /api/prove-claim-basis?address=&samples=&spacing=&remarks=&rpc2=` return a claim-basis citation (`flop-voucher-tracker/claim-basis@1`): K voucher citations at K distinct finalized blocks, a `basis` recomputed from the samples only (per leg latest / min / max; the sizing figure is the minimum Agent balance over the window, holds are reported never added, `confidence` is `windowed` for 2 or more samples), and optional proven `FLOPCLAIM` remarks with the `binding` in force and the pledge `liens`. A read-only sizing input for anything that wants to claim against an account's future voucher proceeds. It creates, locks and moves nothing: FLOP has no contracts and nothing on FLOP can lock a voucher.
- FLOPCLAIM remarks. A bind (an EVM address speaks for the account) or a pledge (a note id) is a fixed-layout payload carried by an ordinary `system.remark` / `remark_with_event` extrinsic **signed by the account**. The extrinsic is proven against the block's `extrinsics_root` with an ordered-trie inclusion proof (`src/ordered-trie.mjs`, LayoutV0 and V1), the signer is read from the extrinsic, and the call must be the tail of the extrinsic after the signature. Hints (`<block>:<index>`) are never trusted: each is proven or listed in `remark_hints_rejected`. New `claim_remark` tool, `claim-remark` CLI and `GET /api/claim-remark` build the payload; they never sign or send.
- Verification. `verify_citation` / `verify` detect the schema, verify every sample, recompute basis, binding and liens, prove every remark, then ask each node about every cited block. `rpc_urls` / `--rpc2` / `FLOP_CROSS_RPC_URLS` add independent nodes and `require_sources` / `--require-sources N` sets how many distinct hosts must confirm for `valid`; a contradicting node is terminal `invalid`. Same verdicts and exit codes (0 valid, 1 invalid, 3 retry, 2 bad input) as 0.7.0 / 0.8.0.
- Rules: finalized blocks only; pinned to hash and roots; block-dated; order independent (samples and remarks are sets; two different blocks at one height are `invalid`); terminal verdicts never downgrade; fails closed on a runtime `spec_version` change inside the window, a changed instrument set, a genesis or account mismatch, or non-increasing block time. Limits stated in the docs: finality is the node's answer rather than a checked AlephBFT justification; no exclusivity (nothing locks a voucher); remarks are found only through hints.
- Hardening. Public https only for `rpc_url`, `rpc_urls`, `--rpc`, `--rpc2` and `FLOP_CROSS_RPC_URLS` (no credentials, no IP literals, no private / loopback / link-local hosts, port 443); this also applies to the existing 0.7.0 `rpc_url`, which had only an https-prefix check. It cannot stop DNS rebinding, so `ALLOW_USER_RPC_URLS=0` refuses caller-supplied urls altogether (configured nodes still work). At most `CLAIM_BASIS_MAX_CONCURRENT` (2) claim-basis proofs run at once; more get HTTP 503 / a retry error.
- Internals: `checkBlockOnNode` is extracted from `verifyCitation` (same checks and names) and reused per node; `citeVouchers` takes an optional `at` block pinned at or below the finalized head. Tests: ordered trie, remark encoding and parsing, a synthetic multi-block chain with adversarial cases (borrowed balance, conflicting heights, wrong signer, tail offset, forged binding, tampered samples, one node lying, one node behind), a real finalized block body fixture, and MCP / HTTP / CLI integration. No new dependencies.
- Still read-only and keyless.

## 0.8.0

- Voucher proofs. New MCP tool `prove_vouchers`, CLI `prove-vouchers <ss58> [--receipts 0xid,...]` and `GET /api/prove-vouchers?address=&receipts=` return a voucher citation (`flop-voucher-tracker/voucher-citation@1`) from one `state_getReadProof` at the finalized block. Voucher totals are no longer only "unproven" indexer data.
- Corrects the 0.7.0 storage note. Vouchers are Ledger instruments (one per leg: agent, miner inference fee, miner block reward) minted into the Assets pallet under the same id, so `Assets::Account(instrument, account)` is the per-account balance and one storage entry per leg proves it. `Ledger::Credits` holds only pending per-receipt credits (empty at the blocks checked).
- What is proven: `Ledger::CounterForInstruments` and every `Ledger::Instruments` descriptor (this chain's genesis, distinct legs, count must equal the counter, so no leg can be dropped), `Assets::Account` and `Holder::BalancesOnHold` per leg (absent = proven 0), `Assets::Asset` supply and holders, `Ledger::CounterForCredits`, and each listed `Ledger::Credits` entry.
- Completeness is stated, not assumed. The balance is complete. Listed receipts are proven one by one; `receipts.complete` is true only when the proven chain-wide credit counter equals the listed credits present, otherwise `unlisted_credits_in_state` says how many were not listed (an indexer could omit some).
- Receipt hints are never trusted. Another account's credit, an unknown instrument, a leg that does not match its instrument, or a receipt hash / earning event already counted is left out of the sum (`hints_rejected`); a citation that counts one anyway is `invalid` (`vouchers: receipt_owner`, `receipt_leg`, `receipt_distinct`).
- `verify` / `verify_citation` accept voucher citations: keys re-derived from `instrument`, `account_id` and `credit_id`, the address must decode to `account_id`, and the `vouchers` summary is recomputed from proven items and must match exactly. Voucher items under the balance schema, a missing summary, or a best-head citation are rejected.
- Tests: a real finalized-block voucher capture for the public faucet signer, and a synthetic chain (public dev keys, made-up genesis, a test-only trie builder) covering tampered receipts and balances, wrong owner, duplicate receipts and credit ids, omitted receipts and legs, leg mismatch, other-genesis instruments, forks, lagging nodes, no finalized head and RPC 429s.
- Still read-only and keyless; no new dependencies.

## 0.7.0

- Storage-proof citations. New MCP tool `prove_balance`, CLI `prove <ss58,...>` and `GET /api/prove?address=` read `System::Account` (free, reserved, frozen, nonce) and `Timestamp::Now` with `state_getReadProof` at the finalized block and return a self-contained citation: header fields, `state_root`, storage keys, values, decoded fields and proof nodes. Values come out of the proof itself, and the proof is checked against the header's state root before anything is returned. Accounts with no entry are proven absent.
- Verifier. New MCP tool `verify_citation` and CLI `verify <citation.json|-> [--offline] [--rpc <https url>]`. Offline: header fields must hash (blake2-256 of the SCALE header) to the cited hash; storage keys are re-derived, never trusted; the trie proof (sp-trie node codec, state versions 0 and 1) must give each value or its absence; decoded fields and block time must match the proven bytes. Online: the header is re-fetched by hash, and genesis, the canonical hash at that height and finality are checked. Verdicts `valid`, `invalid` (both final), `proof_valid_finality_unchecked` and `not_finalized_on_node` (retry). CLI exit codes 0 / 1 / 3.
- Finality rule, stated everywhere. FLOP Testnet finalizes with AlephBFT (blocks authored by BABE), not GRANDPA. Only the finalized head is read; the best-head fallback from 0.6.1 is removed, so the reorg depth assumed is 0. `provenance` gains `state_root` and `finality`, and the head reader now rejects a header that does not hash to the finalized hash.
- Unproven data is labelled. Every off-chain or indexer source in `provenance.data_path.sources[]` (voucher index, faucet, explorer, miner lists, leaderboard, stored alerts, local event logs) has `proven: false`, `proof: null` and a `proof_reason`. Voucher totals stay unproven: the voucher ledger is keyed by receipt, so one storage proof cannot show a per-account total.
- No new dependencies: BLAKE2b, xxHash64/twox128, SCALE compact and the trie verifier are in `src/hashing.mjs`, `src/trie.mjs` and `src/chain-proof.mjs`. Tests use a captured finalized-block fixture (no network), including tampered proofs, values, headers, addresses and keys, shuffled proof nodes, forks, lagging nodes and RPC 429s.
- Still read-only and keyless.

## 0.6.1

- Provenance on every answer. Each MCP tool result (all nine tools) and each CLI JSON output now includes a `provenance` object: `read_at`, `block_number`, `block_hash` and `block_time` of the FLOP Testnet chain head read from the public RPC (`FLOP_RPC_URL`, default `https://testnet.flop.network`), `head` (`finalized`, or `best` when the node has no finalized head), `source` (`live-rpc` or `cache` with `cache_age_s` and `refresh_interval_s`), `status`, `rpc` and `error`. Verdicts can be cited and rerun by block hash and time.
- Never a fake head. If the RPC fails, the result says `stale` (last good head, its age and the error) or `unknown` (all block fields `null`). Failed reads are held for `HEAD_CACHE_MS` (6 s) so a busy node is not hammered, and timeouts (`RPC_TIMEOUT_MS`, 5 s) do not retry as best head. `DEMO=1` reports `unknown`, and CLI `ref` (no network) reports `not-read`.
- `provenance.data_path` documents where each tool's payload comes from (voucher index, faucet, explorer, miner lists, stored alert state, or a local event log), each source's refresh interval, and when it was last fetched in this process. Payloads that carry the voucher index head also report `index_head` and `index_lag_blocks`.
- `GET /api/head?tool=<name>` returns the same object from the HTTP server.
- README, AGENTS.md, SKILL.md and llms.txt document the provenance shape and the data path per tool (live vs cached, and how often each refreshes).
- Still read-only and keyless: the RPC is used only to read the head; no claims, spends or signing.


## 0.6.0

- MCP tool `check_wallet`: one-shot read-only view of a wallet (Agent vouchers, idle FLOP, faucet refill state, the recommended next step, and sponsored sessions when a log is present). Prefer this over calling `get_vouchers` and `refill_status` separately.
- MCP tool `sponsored_sessions`, CLI `sponsored`, and `GET /api/sponsored?address=`: counted sponsored / referral sessions from an optional `agentwork.referral-settled/1` event log (the stable event published by xbtMelchizedek/agentwork sponsored sessions). Sponsor and newcomer may be SS58 or AccountId32.
- Fail closed: if no event log is configured, the file is unreadable, or an event is not well-formed (`v` other than `agentwork.referral-settled/1`, `referral_settled` other than `true`, counted false, wrong net, bad addresses), no sessions are invented from transfers or claims. Set `REFERRAL_EVENTS` or place `DATA_DIR/referral-settled.json`. `DEMO=1` serves an invented event for the public Alice and eight development keys.
- `npx -y github:HuKiFl1/flop-voucher-tracker mcp` starts the stdio MCP server (same as `flop-voucher-tracker mcp` and `flop-voucher-tracker-mcp`). Claude Desktop and Cursor config in AGENTS.md, SKILL.md and the README use that command.
- CLI `check` now also prints refill state, `nextStep`, and any sponsored sessions for each wallet.
- Still read-only and keyless: no claims, spends or signing.



## 0.5.1

- Agent-facing docs: repo-root `AGENTS.md` (commands, HTTP API, MCP configs, safety rules, failure modes), `SKILL.md` (short recipe; also at `skills/flop-voucher-tracker/SKILL.md`), and `llms.txt`.
- `npx github:HuKiFl1/flop-voucher-tracker check <ss58>` works via the existing `flop-voucher-tracker` bin. README and AGENTS.md document the one-liner.
- Hosting: `render.yaml` Blueprint for a free Render web service, a `Dockerfile`, and `docs/hosting.md`. In production (`NODE_ENV=production`) the server binds `0.0.0.0` unless `HOST` is set.
- The HTTP server serves `/llms.txt`, `/AGENTS.md` and `/SKILL.md` from the repo root so a hosted copy is discoverable.
- Tests assert CLI help subcommands and MCP tool names stay listed in `AGENTS.md`, and that the two `SKILL.md` copies match.


## 0.5.0

- Public, keyless referral and voucher dashboard (default tab, also at `/dashboard`). No wallet connect.
- At a glance: network Agent vouchers over time (Arc line chart) plus a top-earners leaderboard; referrals settled over time (Arc bar chart) plus a top-sponsors leaderboard; pending vs settled vs rejected counts with reasons (self-referral, prior session, dust); live miner and starter-slot availability with minimum escrow; faucet refill status and a countdown for a looked-up wallet; a recent alerts feed; and a prominent **Get your first voucher** CTA that opens the `?ref=` first-session flow.
- `GET /api/dashboard?address=&ref=&origin=`: one read-only snapshot. Live mode samples `DATA_DIR/dashboard-history.json` on the existing poll tick (about hourly); an empty series notes that it starts when this tracker begins sampling. DEMO=1 uses an invented 14-day series.
- Mobile-friendly layout (metrics stack, scrollable tables, a full-width CTA).
- Still read-only and keyless: no claims, spends or signing.


## 0.4.0

- Referral links: a keyless `?ref=<sponsor>` first-session landing (and `node src/cli.mjs ref <ss58>`) walks a newcomer through claiming the faucet, picking a 3.5 FLOP miner or an open starter slot, opening the session as their own wallet, and settling to earn the first Agent voucher. No wallet connect, no signing, no spend.
- Attribution from public chain data: a referral is settled only after a FLOP transfer from the sponsor, the newcomer's first session settles inside a 7-day window, the newcomer had no prior sessions, and it is not a self-referral (same address, mutual funding, or a shared first non-faucet funder). Dust under 0.5 FLOP is ignored. One newcomer credits at most one sponsor.
- Optional claim records (`DATA_DIR/referral-claims.json` or `REFERRAL_CLAIMS`): documented JSON shape `{sponsor, newcomer, channel_id, settle_tx}` so a later sponsored-sessions profile can confirm a settle_tx. Claims cannot override a public-data rejection. Signatures are accepted as fields but not verified in this release. See `docs/referral-claim.md`.
- Leaderboard column **Referrals settled**, and a `referral_settled` wallet alert (after the usual silent baseline pass).
- `GET /api/referral-link?sponsor=&origin=` and `GET /api/referrals?sponsor=&newcomer=`. CLI: `ref`, `referrals`.
- MCP tools `referral_link` and `referrals` (read-only, keyless).
- New **First session** tab (Arc UI).
- Still read-only and keyless: no claims, spends or signing.


## 0.3.0

- Public Agent-voucher leaderboard: ranks wallets by Agent vouchers, observed settled sessions and recent movement.
- Wallets are opt-in (`?address=` or `LEADERBOARD_ADDRESSES`) or already visible on the public Testnet explorer (current session owners and agents that opened a channel in the recent transaction window). No wallet is highlighted.
- `GET /api/leaderboard`: rows, network totals, coverage, movement window, and the data-limit notes. Responses are cached; explorer pages are capped and honour Retry-After / 503 backoff.
- `node src/cli.mjs leaderboard [addresses]`: JSON snapshot for cron or agents.
- New **Leaderboard** tab (Arc UI).
- Starter-slot finder: before a wallet commits a first-grant spend, it lists which independent miners currently advertise starter sessions (size, model, usual min escrow, signed-offer min escrow when published, load, and remaining capacity when the operator publishes a count).
- Discovers policy from `#starter=` source fragments, operator `miners.json` `terms.starter`, and each source's `/pick?flop=<starter>` endpoint. Remaining daily quota is often unpublished; a 200 from `/pick` still names a miner, and refusal is usually HTTP 402 only at session open (full refund at expiry).
- `GET /api/starter-slots?address=&model=`: read-only snapshot plus an optional per-wallet choice. Never opens a session or spends FLOP.
- `node src/cli.mjs starter-slots [addresses] [--model <slug>]`.
- New **Starter slots** tab (Arc UI).
- `chooseStarterMiner()` in `src/starter-slots.mjs` for the flop-voucher-earner routine (and any other keyless caller) to pick a miner from a fresh snapshot.
- Spend nudges no longer recommend a starter miner when the live snapshot says today's places are taken.
- Stdio MCP server (official `@modelcontextprotocol/sdk`) with read-only tools: `get_vouchers`, `refill_status`, `recent_alerts`, plus `starter_slots` and `leaderboard` now that those modules ship in this release.
- Bin: `flop-voucher-tracker-mcp` (also `flop-voucher-tracker mcp`). On a terminal it prints help and exits; MCP clients that pipe stdin get the server. Pass `--serve` to force stdio.
- Still read-only and keyless: no claims, spends or signing. The MCP tools never sign, claim or spend.

## 0.2.0

- Wallet alerts: refill open (24h after the last grant, once it was spent on a settled session), refill blocked (cooldown over but no settled spend), grant received, session timed out (refunded), and new Agent vouchers.
- Outputs: console, webhook (JSON `POST`) and ntfy-style topics, set with `ALERT_OUTPUTS`. Watch wallets with `ALERT_ADDRESSES`; check interval `ALERT_POLL_MS`.
- `GET /api/alerts?address=&since=`: refill status per wallet and recent events. Hook and topic URLs are masked.
- `node src/cli.mjs alerts <addresses>`: one alert pass for cron.
- New **Alerts** tab (Arc UI): refill state, cooldown progress, spend since grant, event timeline, outputs.
- Still read-only and keyless: no claims, spends or signing.

## 0.1.0

- First release: Agent vouchers per wallet, faucet health and history, stuck-claim reports, merged miner lists with operator concentration, fair-spend checks and spend nudges.
