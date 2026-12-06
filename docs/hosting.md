# Hosting the tracker

The tracker is a long-running Node.js 22 HTTP server. It serves the built Arc UI from `web/dist`, proxies and caches public FLOP APIs, and writes faucet, dashboard and alert history under `DATA_DIR` (default `./data`). It is read-only and keyless.

## Public instance

Intended public URL (the Render default for this Blueprint's service name): **https://flop-voucher-tracker.onrender.com**

- Dashboard: `/`. Agent docs: `/llms.txt`, `/AGENTS.md`, `/SKILL.md`.
- HTTP API (GET, keyless, read-only): `/api/head`, `/api/prove?address=`, `/api/overview?address=`, `/api/faucet`, `/api/leaderboard`, and the rest listed in [AGENTS.md](../AGENTS.md).
- Remote MCP (no install): `POST https://flop-voucher-tracker.onrender.com/mcp`, streamable HTTP, stateless, same read-only tools as the stdio server (including `prove_balance`, `prove_vouchers`, `verify_citation`, and since 0.9.0 `prove_claim_basis` and `claim_remark`).
- Health: `/api/health`.
- Hosted limits (0.9.0): the per-client limiter also fronts `/api/prove-vouchers` and `/api/prove-claim-basis` (a claim-basis proof costs 5 hits), at most `CLAIM_BASIS_MAX_CONCURRENT` (2) claim-basis proofs run at once (HTTP 503 when busy), and the hosted copy refuses caller-supplied RPC urls (`rpc_url`, `rpc_urls`, `?rpc2=`) unless `ALLOW_USER_RPC_URLS=1`. To get two independent sources for claim-basis verification, set `FLOP_CROSS_RPC_URLS` to another operator's public https node.
- Hosted limits (0.10.0): `/api/prove-window` costs 10 limiter hits, shares the claim-basis concurrency cap, and `WINDOW_MAX_DENSE_BLOCKS` (16 in `render.yaml`) caps how many blocks one `every_block` window proof reads one by one.
- Hosted limits (0.11.0): `/api/prove-window?events=1` reads one `System::Events` proof per block (2 to 55 KB each, about 10 KB typical) plus the runtime metadata (about 0.5 MB, cached by hash); `WINDOW_MAX_EVENT_BLOCKS` (16 in `render.yaml`) caps the window and `EVENTS_RPC_TIMEOUT_MS` (30000 in `render.yaml`) is the timeout for those reads. Verifying an events citation online also reads the pinned metadata from the node (cached per node and block hash); `EVENTS_VERIFY_MAX_CONCURRENT` (default 2) caps how many run at once, and each `/mcp` request is already metered by the per-client limiter.
- Hosted limits (0.12.0): an events window also reads the runtime `:code` hash (a storage proof of the leaf, about 700 bytes cited, but the node sends the whole 2.6 MB value): one read at the window start and one per `RuntimeEnvironmentUpdated` block by default, so about 2.6 MB per window; `code=every_block` reads one per block (up to `WINDOW_MAX_EVENT_BLOCKS` x 2.6 MB, about 42 MB at 16) and counts against the same events concurrency and timeout. Reads are cached per node and block hash. A pruned node cannot serve `:code` for old blocks; those blocks come back named `missing`.

If it does not answer, the instance is not deployed or is waking up (see limits below). Everything also runs locally: `npx -y github:HuKiFl1/flop-voucher-tracker mcp`.

### Use the remote MCP

Claude Code:

```sh
claude mcp add --transport http flop-voucher-tracker https://flop-voucher-tracker.onrender.com/mcp
```

Cursor (`.cursor/mcp.json`) and other clients that take a URL:

```json
{ "mcpServers": { "flop-voucher-tracker": { "url": "https://flop-voucher-tracker.onrender.com/mcp" } } }
```

Claude Desktop (stdio-only clients) can bridge it with `npx -y mcp-remote https://flop-voucher-tracker.onrender.com/mcp`.

Raw check:

```sh
curl -s -X POST https://flop-voucher-tracker.onrender.com/mcp \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

The endpoint is stateless (no sessions, no event stream): `GET /mcp` answers 405. It is enabled by `REMOTE_MCP=1` and is off by default, so a local `npm start` stays GET-only. Every tool is read-only and keyless; none signs, claims or spends.

## Recommended host: Render (free web service)

[Render](https://render.com/docs/free) runs this process as a free Node web service with a public `*.onrender.com` URL and TLS, and no credit card is required to start. `render.yaml` in the repo root is a Blueprint for it.

**One click:** <https://render.com/deploy?repo=https://github.com/HuKiFl1/flop-voucher-tracker>. Sign in to Render (GitHub login works), accept the Blueprint, and click **Apply**. The first build takes a few minutes.

Why Render, and not the other free options:

| Host | Fit |
| --- | --- |
| **Render free web service** | Native Node, no rewrite, `render.yaml` Blueprint, health check, TLS, sets `RENDER_EXTERNAL_URL`. Best drop-in. |
| Fly.io or Railway | Also fine with the included `Dockerfile`. Accounts usually need a card even for the free allowance. |
| Vercel / Netlify | Not a drop-in. Functions are short-lived and static hosting has no server, so the in-process caches, the faucet probe and `DATA_DIR` history would need a rewrite. |
| Cloudflare Pages / Workers | Pages is static. Workers have no durable local filesystem without a port to KV or D1. |
| Deno Deploy | Needs a port off Node. |

### How the hosted copy protects the RPC

`https://testnet.flop.network` answers `429 Too many connections` under load, and a public URL must not make that worse:

- One finalized-head read per `HEAD_CACHE_MS` (Blueprint: 10 s), shared by every request in the process, with a `RPC_TIMEOUT_MS` (5 s) timeout and no retry. A failed read is held for the same interval and answers `status: "stale"` or `"unknown"`, never an invented block.
- `/api/prove` and `/mcp` make several RPC calls per request, so they are limited per client to `RATE_LIMIT_PER_MIN` (Blueprint: 30) and answer `429` with `Retry-After` beyond that. The client is the right-most `X-Forwarded-For` entry (the address Render's proxy saw); set `TRUST_PROXY=0` if you run without a proxy.
- Indexer data (vouchers, faucet, explorer, miners, leaderboard) is cached in memory for 15-60 s and polled at most every `POLL_MS` (60 s).

### Free-tier limits to expect

- The service spins down after 15 minutes idle and takes about a minute to wake. The first request after idle may time out; retry. An uptime pinger on `/api/health` every 10 minutes keeps it awake (about 744 of the 750 free instance hours in a 31-day month).
- The filesystem is ephemeral. Faucet history, dashboard series and alert baselines reset on spin-down, restart or redeploy. Live APIs still work; charts start over.
- Render may restart free services at any time.

### Deploy by hand instead of the Blueprint

In the Render dashboard choose **New, Web Service**, connect the repo, and set:

- Runtime: Node. Instance type: **Free**. Health check path: `/api/health`.
- Build command: `npm ci --include=dev && npm run build` (`NODE_ENV=production` would otherwise skip the Vite toolchain).
- Start command: `node server/index.mjs`.
- Environment: copy the values from `render.yaml` (`NODE_VERSION=22`, `NODE_ENV=production`, `HOST=0.0.0.0`, `REMOTE_MCP=1`, `RATE_LIMIT_PER_MIN=30`, `HEAD_CACHE_MS=10000`, `RPC_TIMEOUT_MS=5000`, `POLL_MS=60000`). Render sets `PORT`.

Referral links (`?ref=`) use `TRACKER_ORIGIN` if set, else Render's `RENDER_EXTERNAL_URL`, else `http://127.0.0.1:8787`. Set `TRACKER_ORIGIN` only for a custom domain.

Do not put keys, seeds or wallet material in environment variables. This process needs none.

## Docker (Fly, Railway, or any container host)

```sh
docker build -t flop-voucher-tracker .
docker run --rm -p 8787:8787 -e TRACKER_ORIGIN=https://your.example flop-voucher-tracker
# Behind no proxy, add: -e TRUST_PROXY=0
```

The image binds `0.0.0.0:8787` by default and enables `REMOTE_MCP=1`, a 30/min per-client limit on `/mcp` and `/api/prove`, and a 10 s head cache. Override `PORT`, `HOST`, `DATA_DIR` and `TRACKER_ORIGIN` as needed. Mount a volume at `DATA_DIR` if you want history to survive restarts (paid persistent disks on most hosts).

## Local production-mode check

```sh
npm ci
npm run build
NODE_ENV=production HOST=127.0.0.1 PORT=8787 node server/index.mjs
```

Then open `/` and `GET /api/health`. Use `HOST=0.0.0.0` only when you intend to accept connections beyond the local machine.
- Runtime execution (0.13.0): each distinct executing `:code` hash is executed once per process (about 1.5 s at spec 1014047, in a worker thread with the module's minimum memory plus 128 MiB; cached by code hash, 32 entries). The blob is the same 2.6 MB value the `:code` read already transfers. Needs Node.js 22.15+. `FVT_CHAIN_SPEC` points at a raw chain spec for a genesis other than the pinned FLOP Testnet one; a spec with `codeSubstitutes` stops the server at start.
