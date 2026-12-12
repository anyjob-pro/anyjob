#!/usr/bin/env bash
# Deploy the web UI to surge.sh (free static hosting).
# One-time login (interactive — opens your browser / asks email+password):
#   surge login
# Then:
#   bash scripts/deploy-surge.sh [yourdomain.surge.sh]
set -euo pipefail
cd "$(dirname "$0")/.."
DOMAIN="${1:-anyjob-pro.surge.sh}"
API_URL="${API_URL:-https://api.anyjob.pro/v1}"
command -v surge >/dev/null || npm install -g surge
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
cp -r apps/web/* "$TMP/"
printf 'window.ANYJOB_API_URL = "%s";\n' "$API_URL" > "$TMP/config.js"
surge "$TMP" "$DOMAIN"
echo "Live: https://$DOMAIN"
