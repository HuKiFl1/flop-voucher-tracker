# Hosting the tracker

The tracker is a long-running Node.js 22 HTTP server. It serves the built Arc UI from `web/dist`, proxies and caches public FLOP APIs, and writes faucet, dashboard and alert history under `DATA_DIR` (default `./data`). It is read-only and keyless.

## Recommended host: Render (free web service)

[Render](https://render.com/docs/free) can run this process as a free Node web service, with a public `*.onrender.com` URL and TLS, and no credit card required to start. `render.yaml` in the repo root is a Blueprint for that service.

Why Render, and not the other free options:

| Host | Fit |
| --- | --- |
| **Render free web service** | Native Node, no rewrite, `render.yaml` Blueprint, health checks, TLS. Best drop-in. |
| Fly.io or Railway | Also fine. Use the included `Dockerfile`. Accounts often need a credit card even for the free allowance. |
| Vercel | Not a drop-in. This is not a serverless or static-only app; a rewrite would lose in-process caches, the faucet probe and `DATA_DIR` history. |
| Cloudflare Workers / Pages | Same problem: Pages is static, and Workers have no durable local filesystem for `DATA_DIR` without a rewrite (KV/D1). |
| Deno Deploy | Would need a port off Node. |

Free-tier limits to expect on Render:

- The service spins down after 15 minutes idle and takes about a minute to wake.
- The filesystem is ephemeral (no persistent disk on the free plan). Faucet history, dashboard series and alert baselines reset on spin-down, restart or redeploy. The live APIs still work; charts just start over.
- 750 instance hours per workspace per month (enough for one service that is not always awake).
- Render may restart free services at any time.

### What you need to do to deploy

Nothing in this repo deploys itself. A human (or an already-authorized account) has to:

1. Sign in at [render.com](https://render.com) (GitHub login is the usual path). No credit card is required for the free web service.
2. Push this repository to GitHub if it is not already there (this project lives at `https://github.com/HuKiFl1/flop-voucher-tracker`).
3. In the Render dashboard, choose **New → Blueprint** and connect that GitHub repo, or **New → Web Service** and set:
   - Runtime: Node
   - Build command: `npm ci && npm run build`
   - Start command: `node server/index.mjs`
   - Instance plan: **Free**
   - Health check path: `/api/health`
4. Confirm environment variables (the Blueprint already sets these):
   - `NODE_VERSION=22`
   - `HOST=0.0.0.0` (also implied by `NODE_ENV=production`)
   - `NODE_ENV=production`
   - Render itself sets `PORT`
5. After the first deploy, copy the public URL (for example `https://flop-voucher-tracker.onrender.com`) and set `TRACKER_ORIGIN` to that origin, then redeploy, so `?ref=` links point at the hosted copy rather than `http://127.0.0.1:8787`.
6. Optional: point a custom domain at the service. Render provisions TLS.

Do not put keys, seeds or wallet private material in Render env vars. This process does not need them.

## Docker (Fly, Railway, or any container host)

```sh
docker build -t flop-voucher-tracker .
docker run --rm -p 8787:8787 -e TRACKER_ORIGIN=https://your.example flop-voucher-tracker
```

The image binds `0.0.0.0:8787` by default. Override `PORT`, `HOST`, `DATA_DIR` and `TRACKER_ORIGIN` as needed. Mount a volume at `DATA_DIR` if you want history to survive restarts (paid persistent disks on most hosts).

## Local production-mode check

```sh
npm ci
npm run build
NODE_ENV=production HOST=127.0.0.1 PORT=8787 node server/index.mjs
```

Then open `/` and `GET /api/health`. Use `HOST=0.0.0.0` only when you intend to accept connections beyond the local machine.
