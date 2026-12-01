# Security

- The tracker is **read-only**. It never asks for, stores, or handles a private key, seed, keystore or password. It never signs, claims, or broadcasts anything. The MCP server is the same: every tool is annotated `readOnlyHint`, and none of them take a key.
- The spend command it shows is a template with placeholders (`<your keystore password>`, `./agent.json`). You run it yourself, with your own tooling.
- The server only accepts `GET`/`HEAD`. It proxies public endpoints (faucet `/limits` and `/health`, public miner lists, a public voucher index and the public GitHub issue search) and serves the built UI. By default it binds to `127.0.0.1`. When `NODE_ENV=production` and `HOST` is unset, it binds to `0.0.0.0` so a hosted copy can accept public requests.
- Wallet addresses you track stay in your browser (`localStorage` and the page URL). The server sees them only to forward them to the voucher index.
- Storage proofs (`prove`, `verify`) use only public JSON-RPC reads (`chain_getFinalizedHead`, `chain_getHeader`, `chain_getBlockHash`, `state_getReadProof`, `state_getRuntimeVersion`). `verify` never follows a URL written inside a citation; it uses `FLOP_RPC_URL` or the https `--rpc` you pass. A citation is untrusted input: every key is re-derived and every value is re-checked against the proof.
- `npm run check:secrets` scans the repo for keys, tokens, seeds and personal data before every release.

Please report problems through a GitHub issue. Do not paste keys, seeds or keystore files into issues.
