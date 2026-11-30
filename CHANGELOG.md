# Changelog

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
