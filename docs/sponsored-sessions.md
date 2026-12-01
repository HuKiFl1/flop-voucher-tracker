# Sponsored sessions (`agentwork.referral-settled/1`)

After xbtMelchizedek/agentwork merged sponsored sessions, a counted sponsorship exposes a stable event from `referral_events(board)`:

```json
{
  "v": "agentwork.referral-settled/1",
  "sponsor": "<AccountId32 0x + 64 hex, or SS58>",
  "newcomer": "<AccountId32 0x + 64 hex, or SS58>",
  "sponsor_did": "<optional DID>",
  "newcomer_did": "<optional DID>",
  "channel": "<compute-channel id>",
  "settleTx": "<session releaseRef>",
  "net": "flop-testnet",
  "ask": "<ask cid>",
  "final_at": 1795000000000,
  "referral_settled": true
}
```

This tracker reads those events and lists the ones that name a given wallet as sponsor or newcomer. It never signs, posts, or moves funds. `channel` / `settleTx` are the same ids a voucher index can join without trusting the log alone.

## How to supply a log

Place a JSON file at `DATA_DIR/referral-settled.json`, or set `REFERRAL_EVENTS` (or `REFERRAL_EVENTS_PATH`) to a path. The file may be:

- an array of events
- `{ "referral_events": [ ... ] }` (the shape `agentwork sponsor` prints)
- `{ "events": [ ... ] }`
- a single event object

The server only reads the file; there is no POST.

`DEMO=1` with no file on disk serves one invented event for the public Substrate development keys Alice and eight, marked `source: "demo"`.

## Fail closed

A counted session is shown only when all of these hold:

- `v` is exactly `agentwork.referral-settled/1`
- `referral_settled` is the boolean `true` (the string `"true"` is rejected)
- `counted`, if present, is `true`
- `net`, if present, is `flop-testnet`
- `sponsor` and `newcomer` are a valid SS58 address or AccountId32, and are not the same account
- `channel` and `settleTx` are non-empty

If no log is configured, the file is unreadable, or no event in the file passes those checks, the API returns `available: false` and empty lists. Transfers, claim records, and the existing `referrals` attribution never fill this view.

## CLI, HTTP and MCP

```sh
npx -y github:HuKiFl1/flop-voucher-tracker sponsored <ss58>
```

`GET /api/sponsored?address=<ss58>` and the MCP tools `sponsored_sessions` and `check_wallet` return the same fail-closed view (`asSponsor`, `asNewcomer`).
