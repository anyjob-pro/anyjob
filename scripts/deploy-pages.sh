#!/usr/bin/env bash
# Redeploy the web UI to GitHub Pages (branch gh-pages, site root = apps/web).
# Usage: API_URL=https://<your-api-host>/v1 bash scripts/deploy-pages.sh
# Requires: git + gh authenticated with push access to anyjob-pro/anyjob.
set -euo pipefail
cd "$(dirname "$0")/.."
API_URL="${API_URL:-https://api.anyjob.pro/v1}"
TMP=$(mktemp -d)
trap 'git worktree remove --force "$TMP/pages" 2>/dev/null || true; rm -rf "$TMP"' EXIT
git worktree add -b gh-pages "$TMP/pages" HEAD >/dev/null 2>&1 || git worktree add "$TMP/pages" gh-pages >/dev/null 2>&1
cp apps/web/index.html apps/web/styles.css apps/web/app.js "$TMP/pages/"
printf 'window.ANYJOB_API_URL = "%s";\n' "$API_URL" > "$TMP/pages/config.js"
touch "$TMP/pages/.nojekyll"
cd "$TMP/pages"
git add index.html styles.css app.js config.js .nojekyll
git commit -m "Deploy web UI (API: $API_URL)" >/dev/null
git push origin gh-pages
echo "Pages: https://anyjob-pro.github.io/anyjob/ (rebuilds in ~1 min)"
