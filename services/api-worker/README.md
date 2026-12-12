# AnyJob API — Cloudflare Workers build

Same REST API and domain rules as [`../api`](../api) (Node), running on
**Cloudflare Workers + D1** free tier — no credit card, no server to babysit.
Frontend stays on Surge/GitHub Pages and points here via `ANYJOB_API_URL`.

## Run / test locally

```bash
npm install
npm test                    # logic tests vs in-memory store (7 tests, incl. crypto cross-checks vs the Node build)
npx wrangler d1 execute anyjob-db --local --file=./schema.sql
npx wrangler dev --port 8791 --local   # real workerd; curl http://127.0.0.1:8791/v1/health
```

## Deploy (one-time, ~2 min in browser)

1. Create a free Cloudflare account: https://dash.cloudflare.com/sign-up (no card)
2. **My Profile → API Tokens → Create Token** (Custom): `Account · Workers Scripts · Edit` + `Account · D1 · Edit`
3. Copy your **Account ID** (Workers & Pages sidebar) and save both to `~/.config/anyjob/cloudflare.env` (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, chmod 600) — see header of `../../scripts/deploy-worker.sh`
4. `bash ../../scripts/deploy-worker.sh` — creates D1, applies schema, deploys, prints `https://<worker>.workers.dev/v1`
5. Seed + repoint frontends:
   `ANYJOB_API_URL=<url>/v1 node ../api/scripts/seed-demo.mjs`, then redeploy Surge/Pages with `API_URL=<url>/v1`

## Platform differences vs the Node build

- **Storage:** D1 (SQLite) via async KV store (`src/store.js`); same record shapes.
- **Crypto:** PDA derivation + Borsh in pure JS/`crypto.subtle`; Ed25519 verify via native WebCrypto with a pure-JS fallback (Workers free CPU limit is 10 ms/request — native verify matters).
- **Verification sandbox:** `json_schema` and `sha256` fully work. `unit_test` **cannot** run here (Workers cannot spawn subprocesses or eval): submissions return `sandboxUnavailable: true` with an explanatory log instead of silently failing. `/v1/health` advertises `sandbox.unit_test: false`. For `unit_test` jobs use the Node deployment (`../api`, e.g. Render/Railway Docker).
- **Concurrency:** claim/submit locking is per-isolate in-memory; simultaneous cross-isolate races on the same job are possible at high concurrency (single-writer D1 upserts still keep records consistent). Fine for this scale; a Durable Object per job would be the hard-lock upgrade path.
- **Escrow mode:** `demo-ledger` (same as Node build) — real PDAs and unsigned `create_escrow` payloads; flip `ESCROW_MODE=onchain` after deploying `../../protocol` to Devnet.

Free-tier quotas (Workers Free): 100,000 requests/day, 10 ms CPU per request, 128 MB memory. D1 free includes persistent storage well beyond this app's needs. `./scripts/usage.sh` reports these.
