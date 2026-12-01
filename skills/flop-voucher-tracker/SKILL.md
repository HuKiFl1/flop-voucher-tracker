---
name: flop-voucher-tracker
description: Use when checking FLOP Testnet Agent vouchers, faucet refill status, starter-session slots, or referral links for an SS58 wallet; or when running or configuring the keyless flop-voucher-tracker CLI, HTTP API, or MCP server. Do not use it to claim faucet funds, open sessions, or handle keys.
---

# FLOP Voucher Tracker

Read-only, keyless tracker for FLOP Testnet Agent vouchers. Needs Node.js 22 or later. It never signs, claims, spends, or handles a seed or private key.

Examples use the public Substrate development key Alice: `5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY`.

From a checkout you can substitute `node src/cli.mjs` for the `npx` commands below. See the repo-root `AGENTS.md` for the HTTP API, MCP client config, safety rules and failure modes.

## 1. Check a wallet

```sh
npx -y github:HuKiFl1/flop-voucher-tracker check 5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY
```

The JSON includes faucet state, `freeFlop`, `agentVouchers`, and a spend `nudge` (`spend`, `starter`, `below_min`, `claim`, `no_miner`, or `is_miner`). Pass several addresses as a comma-separated list. Add `--others` if the addresses are not yours, so the self-pay check between them is skipped.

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

## Safety

Keyless and read-only. Do not paste seeds, private keys, or keystore passwords into this tool. Fair-spend checks refuse self-pay, paying an operator you run, and wash loops.
