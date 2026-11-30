# Referral claim record

The tracker attributes settled referrals from public Testnet data. An optional claim record can name the `channel_id` and `settle_tx` that the public explorer often omits (the miner sends `computeChannel.settle` and it usually does not name the paying agent).

Place a JSON file at `DATA_DIR/referral-claims.json`, or set `REFERRAL_CLAIMS` to a path. The file is either one object, an array, or `{ "claims": [ ... ] }`. The server only reads it; there is no POST.

## Shape (`flop-referral-claim/v1`)

```json
{
  "schema": "flop-referral-claim/v1",
  "sponsor": "<ss58>",
  "newcomer": "<ss58>",
  "channel_id": "<compute channel id>",
  "settle_tx": "<extrinsic hash of the settlement>",
  "transfer_tx": "<optional hash of the sponsor-to-newcomer transfer>",
  "issued_at": "<optional ISO time or unix ms>",
  "signature": "<optional; reserved for a sponsored-sessions profile>"
}
```

Required fields: `sponsor`, `newcomer`, `channel_id`, `settle_tx`. `sponsor` and `newcomer` must be valid SS58 addresses.

## What a claim can and cannot do

- A well-formed claim can confirm settlement when public data already shows a FLOP transfer from the sponsor and the newcomer's first session open inside the window.
- A claim cannot override a public-data rejection (same address, mutual funding, a shared first funder, or a prior session).
- A claim with no matching public transfer is stored as `claimed_unverified` and does not increment **referrals settled**.
- Signatures, if present, are kept as fields. This release does not verify them. Verification is reserved for when a sponsored-sessions profile publishes a key.

This is the shape a later profile can emit so the tracker can read those events without a wire change here.
