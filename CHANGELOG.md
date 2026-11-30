# Changelog

## 0.2.0

- Wallet alerts: refill open (24h after the last grant, once it was spent on a settled session), refill blocked (cooldown over but no settled spend), grant received, session timed out (refunded), and new Agent vouchers.
- Outputs: console, webhook (JSON `POST`) and ntfy-style topics, set with `ALERT_OUTPUTS`. Watch wallets with `ALERT_ADDRESSES`; check interval `ALERT_POLL_MS`.
- `GET /api/alerts?address=&since=`: refill status per wallet and recent events. Hook and topic URLs are masked.
- `node src/cli.mjs alerts <addresses>`: one alert pass for cron.
- New **Alerts** tab (Arc UI): refill state, cooldown progress, spend since grant, event timeline, outputs.
- Still read-only and keyless: no claims, spends or signing.

## 0.1.0

- First release: Agent vouchers per wallet, faucet health and history, stuck-claim reports, merged miner lists with operator concentration, fair-spend checks and spend nudges.
