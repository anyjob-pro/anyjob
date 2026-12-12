#!/usr/bin/env bash
# Deploy the AnyJob API to Cloudflare Workers + D1 (free tier, no card).
#
# One-time authorization (browser, ~2 min):
#   1. Create a free Cloudflare account (no card) at https://dash.cloudflare.com/sign-up
#   2. My Profile → API Tokens → Create Token → Custom token with:
#        Account · Workers Scripts · Edit
#        Account · D1 · Edit
#   3. Copy your Account ID (Workers & Pages page, right sidebar) and save both:
#        mkdir -p ~/.config/anyjob
#        cat > ~/.config/anyjob/cloudflare.env <<'EOF'
#        CLOUDFLARE_API_TOKEN=<paste-token>
#        CLOUDFLARE_ACCOUNT_ID=<paste-account-id>
#        EOF
#        chmod 600 ~/.config/anyjob/cloudflare.env
# Then:  bash scripts/deploy-worker.sh
#
# The script creates the D1 database (idempotent), applies schema.sql remotely,
# patches wrangler.toml with the real database_id, deploys, and prints the
# workers.dev URL. Afterwards seed + point frontends at it:
#   ANYJOB_API_URL=https://<your-worker>.workers.dev/v1 node services/api/scripts/seed-demo.mjs
#   API_URL=https://<your-worker>.workers.dev/v1 bash scripts/deploy-surge.sh anyjob-pro.surge.sh
#   API_URL=https://<your-worker>.workers.dev/v1 bash scripts/deploy-pages.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ENV_FILE="${CLOUDFLARE_ENV_FILE:-$HOME/.config/anyjob/cloudflare.env}"
if [ -f "$ENV_FILE" ]; then set -a; . "$ENV_FILE"; set +a; fi
cd services/api-worker
[ -d node_modules ] || npm install --no-audit --no-fund
if [ -z "${CLOUDFLARE_API_TOKEN:-}" ] || [ -z "${CLOUDFLARE_ACCOUNT_ID:-}" ]; then
  # Fall back to an interactive `wrangler login` OAuth session stored by wrangler itself.
  if npx wrangler whoami >/dev/null 2>&1; then
    echo "No API token env — using existing wrangler login session."
    unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID
  else
    echo "Missing CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID and no wrangler login session." >&2
    echo "Create them per the steps at the top of this script ($ENV_FILE), or run: cd services/api-worker && npx wrangler login" >&2
    exit 1
  fi
fi

DB_ID=$(npx wrangler d1 list --json 2>/dev/null | python3 -c 'import json,sys
try:
    for d in json.load(sys.stdin):
        if d.get("name")=="anyjob-db": print(d.get("uuid","")); break
except Exception: pass')
if [ -z "$DB_ID" ]; then
  echo "Creating D1 database anyjob-db…"
  npx wrangler d1 create anyjob-db >/dev/null 2>&1 || true
  DB_ID=$(npx wrangler d1 list --json 2>/dev/null | python3 -c 'import json,sys
try:
    for d in json.load(sys.stdin):
        if d.get("name")=="anyjob-db": print(d.get("uuid","")); break
except Exception: pass')
fi
if [ -z "$DB_ID" ]; then echo "ERROR: could not create/find D1 database anyjob-db" >&2; exit 1; fi
echo "D1 database_id: $DB_ID"
python3 - "$DB_ID" <<'PY'
import re, sys
p = "wrangler.toml"
s = open(p).read()
s2 = re.sub(r'database_id = "[0-9a-fA-F-]{36}"', f'database_id = "{sys.argv[1]}"', s)
open(p, "w").write(s2)
PY

echo "Applying schema (remote)…"
npx wrangler d1 execute anyjob-db --remote --file=./schema.sql

echo "Deploying Worker…"
OUT=$(npx wrangler deploy 2>&1)
echo "$OUT" | tail -6
URL=$(printf '%s' "$OUT" | grep -Eo 'https://[a-zA-Z0-9._-]+\.workers\.dev' | head -1 || true)
if [ -n "$URL" ]; then
  echo ""
  echo "Live API: $URL/v1"
  echo "Health check: curl $URL/v1/health"
  echo "Next: ANYJOB_API_URL=$URL/v1 node ../api/scripts/seed-demo.mjs"
else
  echo "Deployed — find the URL in the output above (or: wrangler deployments list)."
fi
