#!/usr/bin/env bash
# AnyJob — free-tier usage / quota report.
#
# Shows, for every service this project uses, how much of the free quota is
# used vs remaining. Data comes from the services' own APIs/CLIs where they
# expose it (Surge revisions + stats, GitHub API, optional Render API key,
# Solana Devnet RPC probe); quotas are the published free-tier limits.
#
# Usage:
#   ./usage.sh
#   SURGE_DOMAINS="anyjob-pro.surge.sh" GH_REPO=anyjob-pro/anyjob ./usage.sh
#   RENDER_API_KEY=rnd_... ./usage.sh        # adds live Render service status
#
# Quota sources (checked 2026-12-12):
#   Surge   https://surge.sh/docs/cli/publishing#publishing-limits
#           https://surge.sh/docs/platform/plans  (10,100 files / 450 MB per project;
#           Free plan has NO bandwidth cap and no overage charges)
#   GitHub  https://docs.github.com/en/pages/getting-started-with-github-pages/github-pages-limits
#           (1 GB published site, soft 100 GB/mo bandwidth, soft 10 builds/hour)
#   Render  https://render.com/docs/free + https://render.com/pricing
#           (750 free instance-hours/mo per workspace, 5 GB bandwidth/mo included,
#            ~500 build-pipeline minutes/mo on the Hobby workspace)
#   Solana  public Devnet RPC — no account/quota key; community-operated and
#           rate-limited per IP. Reported as a live probe, not a metered quota.

set -u
export LC_ALL=C

# ---------- config (env-overridable) ----------
SURGE_DOMAINS="${SURGE_DOMAINS:-anyjob-pro.surge.sh}"
GH_REPO="${GH_REPO:-anyjob-pro/anyjob}"
GH_PAGES_BRANCH="${GH_PAGES_BRANCH:-gh-pages}"
RENDER_SERVICE_NAME="${RENDER_SERVICE_NAME:-anyjob-api}"
RENDER_HEALTH_URL="${RENDER_HEALTH_URL:-https://anyjob-api.onrender.com/v1/health}"
SOLANA_RPC="${SOLANA_RPC:-https://api.devnet.solana.com}"

NOW=$(date +%s)
strip_ansi() { sed 's/\x1b\[[0-9;]*[A-Za-z]//g'; }
pct() { # used total -> "12.3%"
  awk -v u="$1" -v t="$2" 'BEGIN{ if(t<=0){print "n/a"} else printf "%s%%", (u/t*100<0.005 && u>0)?"0.01":sprintf("%.2f", u/t*100) }'
}
remaining_pct() { awk -v u="$1" -v t="$2" 'BEGIN{ if(t<=0){print "n/a"} else printf "%.2f%%", (1-u/t)*100 }'; }
bar() { # used total -> 20-char bar
  awk -v u="$1" -v t="$2" 'BEGIN{
    if(t<=0){print "(no cap)"; exit}
    n=int(u/t*20+0.5); if(n>20)n=20; if(n<0)n=0;
    s=""; for(i=0;i<n;i++)s=s"█"; for(i=n;i<20;i++)s=s"░"; print s
  }'
}
row() { # label used total unit
  printf "  %-46s %8s / %-8s %-3s %s  used %s · left %s\n" \
    "$1" "$2" "$3" "$4" "$(bar "$2" "$3")" "$(pct "$2" "$3")" "$(remaining_pct "$2" "$3")"
}
human_bytes() { # bytes -> "1.23 MB"
  awk -v b="$1" 'BEGIN{
    if(b>=1073741824)printf "%.2f GB", b/1073741824;
    else if(b>=1048576)printf "%.2f MB", b/1048576;
    else if(b>=1024)printf "%.2f KB", b/1024;
    else printf "%d B", b}'
}
size_to_bytes() { # "36.7KB" | "1.2MB" | "600B" | "2GB" -> bytes (approx, Surge uses decimal-ish units)
  awk -v s="$1" 'BEGIN{
    mult=1;
    if(s~/GB$/)mult=1000000000; else if(s~/MB$/)mult=1000000; else if(s~/KB$/)mult=1000;
    v=s; sub(/[A-Za-z]+$/,"",v); printf "%d", v*mult }'
}
section() { printf "\n=== %s ===\n" "$1"; }

echo "AnyJob free-tier usage — $(date -u '+%Y-%m-%d %H:%M UTC')  (window resets are rolling/monthly per service, see notes)"

# =====================================================================
section "Surge (surge@anyjob.pro, Free plan — static hosting)"
# =====================================================================
if ! command -v surge >/dev/null 2>&1; then
  echo "  surge CLI not installed (npm i -g surge) — skipping live data"
else
  WHO=$(surge whoami 2>/dev/null | strip_ansi | grep '@' | head -1 || true)
  echo "  account: ${WHO:-unknown (run: surge login)}"
  ACCT_15=0; ACCT_24=0
  for DOMAIN in $SURGE_DOMAINS; do
    echo "  domain: https://$DOMAIN"
    REVS=$(surge "$DOMAIN" revs 2>/dev/null | strip_ansi || true)
    # revision ids start with epoch-ms, e.g. 1797109797817--anyjob-pro.surge.sh
    EPOCHS=$(printf '%s\n' "$REVS" | grep -Eo '[0-9]{13}--' | tr -d '-' || true)
    NREV=$(printf '%s\n' "$EPOCHS" | grep -c '[0-9]' || true)
    C15=0; C24=0
    for ms in $EPOCHS; do
      s=$((ms / 1000))
      [ "$s" -gt $((NOW - 900)) ] && C15=$((C15 + 1))
      [ "$s" -gt $((NOW - 86400)) ] && C24=$((C24 + 1))
    done
    ACCT_15=$((ACCT_15 + C15)); ACCT_24=$((ACCT_24 + C24))
    row "publishes / 15 min (domain limit 30)" "$C15" 30 ""
    row "publishes / 24 h (domain limit 200)" "$C24" 200 ""
    # latest revision size + file count, e.g. "... 4 files  36.7KB"
    LATEST=$(printf '%s\n' "$REVS" | grep -E '[0-9]{13}--' | head -1 || true)
    FILES=$(printf '%s' "$LATEST" | grep -Eo '[0-9]+ files' | grep -Eo '[0-9]+' | head -1 || true)
    SIZE=$(printf '%s' "$LATEST" | grep -Eo '[0-9.]+(B|KB|MB|GB)' | tail -1 || true)
    if [ -n "${FILES:-}" ]; then row "files in live project (cap 10,100)" "$FILES" 10100 ""; fi
    if [ -n "${SIZE:-}" ]; then
      BYTES=$(size_to_bytes "$SIZE")
      row "live project size (cap 450 MB)" "$BYTES" 450000000 "B"
    fi
    row "revisions retained (last 100 kept)" "$NREV" 100 ""
    # bandwidth: stats usage gives an estimated monthly total; Free plan has no cap
    USAGE=$(surge "$DOMAIN" stats usage 2>/dev/null | strip_ansi || true)
    EST=$(printf '%s\n' "$USAGE" | grep -i 'ESTIMATED MONTHLY BANDWIDTH' | grep -Eo '[0-9.]+ ?(B|KB|MB|GB)' | head -1 || true)
    if [ -n "${EST:-}" ]; then
      printf "  %-46s %12s   (Free plan: no bandwidth cap, no overage charges)\n" \
        "est. monthly bandwidth (surge stats)" "$EST"
    fi
  done
  row "publishes / 15 min (ACCOUNT limit 60)" "$ACCT_15" 60 ""
  row "publishes / 24 h (ACCOUNT limit 500)" "$ACCT_24" 500 ""
  echo "  notes: rolling windows; counts derived from revision history (last 100/domain kept)."
  echo "         unverified-email accounts get half limits — ours is verified. IP limit 240/15min (not shown per-IP)."
fi

# =====================================================================
section "GitHub Pages ($GH_REPO, branch $GH_PAGES_BRANCH)"
# =====================================================================
if ! command -v gh >/dev/null 2>&1; then
  echo "  gh CLI not found — skipping live data"
else
  # published site size = sum of blob sizes on the pages branch
  TREE=$(gh api "repos/$GH_REPO/git/trees/$GH_PAGES_BRANCH?recursive=1" 2>/dev/null || true)
  if [ -n "$TREE" ]; then
    SITE_BYTES=$(printf '%s' "$TREE" | python3 -c 'import json,sys
try:
    d=json.load(sys.stdin); print(sum(t.get("size",0) for t in d.get("tree",[]) if t.get("type")=="blob"))
except Exception: print(0)' 2>/dev/null || echo 0)
    row "published site size (limit 1 GB)" "$SITE_BYTES" 1000000000 "B"
  else
    echo "  could not read branch tree via gh api"
  fi
  # builds in the last hour ≈ commits pushed to the pages branch (legacy builder)
  SINCE=$(date -u -d '1 hour ago' '+%Y-%m-%dT%H:%M:%SZ' 2>/dev/null || date -u -v-1H '+%Y-%m-%dT%H:%M:%SZ')
  BUILDS=$(gh api "repos/$GH_REPO/commits?sha=$GH_PAGES_BRANCH&since=$SINCE&per_page=100" 2>/dev/null \
    | python3 -c 'import json,sys
try: print(len(json.load(sys.stdin)))
except Exception: print(0)' 2>/dev/null || echo 0)
  row "builds last hour (soft limit 10/h)" "$BUILDS" 10 ""
  printf "  %-46s %12s   (soft limit; not exposed via API — see repo Settings → Pages)\n" \
    "bandwidth / month (limit 100 GB)" "n/a"
  # GitHub API core rate limit (what this script itself consumes)
  RL=$(gh api rate_limit 2>/dev/null | python3 -c 'import json,sys
try:
    c=json.load(sys.stdin)["resources"]["core"]; print(c["remaining"], c["limit"])
except Exception: print("0 0")' 2>/dev/null || echo "0 0")
  REMAIN=${RL%% *}; LIMIT=${RL##* }
  if [ "${LIMIT:-0}" != "0" ]; then
    USED=$((LIMIT - REMAIN))
    row "GitHub API core ($USED used of $LIMIT/h)" "$USED" "$LIMIT" ""
  fi
fi

# =====================================================================
section "Render (anyjob-api — free web service)"
# =====================================================================
# Auto-load the locally saved API key (never print it).
if [ -z "${RENDER_API_KEY:-}" ] && [ -f "$HOME/.config/anyjob/render.env" ]; then
  set -a; . "$HOME/.config/anyjob/render.env"; set +a
fi
if command -v curl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1 && [ -n "${RENDER_API_KEY:-}" ]; then
  RENDER_SERVICE_NAME="$RENDER_SERVICE_NAME" python3 - <<'PY'
import json, os, sys, urllib.request, urllib.error, datetime

KEY = os.environ["RENDER_API_KEY"]
NAME = os.environ.get("RENDER_SERVICE_NAME", "anyjob-api")
BASE = "https://api.render.com/v1"

def get(path):
    req = urllib.request.Request(f"{BASE}/{path}", headers={"Authorization": f"Bearer {KEY}", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return r.status, json.loads(r.read().decode() or "null")
    except urllib.error.HTTPError as e:
        try: return e.code, json.loads(e.read().decode() or "null")
        except Exception: return e.code, None
    except Exception as e:
        return 0, {"error": str(e)}

def bar(used, total, width=20):
    if total <= 0: return "(no cap)"
    n = int(used / total * width + 0.5)
    n = max(0, min(width, n))
    return "█" * n + "░" * (width - n)

def row(label, used, total, unit="", decimals=2):
    pct = (used / total * 100) if total > 0 else 0
    print(f"  {label:<46} {used:>10.{decimals}f} / {total:<8g} {unit:<3} {bar(used,total)}  used {pct:.2f}% · left {100-pct:.2f}%")
    return pct

now = datetime.datetime.now(datetime.timezone.utc)
mstart = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
mstart_s = mstart.strftime("%Y-%m-%dT%H:%M:%SZ")
now_s = now.strftime("%Y-%m-%dT%H:%M:%SZ")
days_in_month = (mstart.replace(month=mstart.month % 12 + 1, day=1) - mstart).days if mstart.month < 12 else 31
# (Dec handled: next month is Jan of next year — compute generically)
if mstart.month == 12:
    nm = mstart.replace(year=mstart.year + 1, month=1, day=1)
else:
    nm = mstart.replace(month=mstart.month + 1, day=1)
days_in_month = (nm - mstart).days
elapsed_frac = max((now - mstart).total_seconds(), 1) / (days_in_month * 86400)

code, services = get("services?limit=50")
svc = None
if isinstance(services, list):
    for entry in services:
        s = entry.get("service", entry) if isinstance(entry, dict) else entry
        if isinstance(s, dict) and s.get("name") == NAME:
            svc = s; break
if not svc:
    print(f"  service '{NAME}' NOT FOUND via API — quotas (free): 750 instance-hours/mo · 5 GB bandwidth/mo · ~500 build-min/mo, all at 0% (not provisioned)")
    sys.exit(0)

sd = svc.get("serviceDetails", {}) or {}
print(f"  service: {svc.get('id')}  plan: {sd.get('plan','?')}  url: {sd.get('url','?')}  suspended: {svc.get('suspended','?')}")
created_s = svc.get("createdAt", mstart_s)
window_start = max(mstart_s, created_s[:19] + "Z" if created_s else mstart_s)

# --- bandwidth (sum metric values, converted to GB) ---
code, bw = get(f"metrics/bandwidth?resource={svc['id']}&startTime={window_start}&endTime={now_s}")
bw_gb = 0.0
if isinstance(bw, list):
    for series in bw:
        unit = (series.get("unit") or "gb").lower()
        conv = {"gb": 1, "mb": 1/1000, "kb": 1/1e6, "b": 1/1e9}.get(unit, 1)
        for v in series.get("values", []) or []:
            try: bw_gb += float(v.get("value", 0)) * conv
            except Exception: pass

# --- instance-hours estimate from CPU metric coverage (1 datapoint @60s ≈ 1 min awake) ---
code, cpu = get(f"metrics/cpu?resource={svc['id']}&startTime={window_start}&endTime={now_s}&resolutionSeconds=60")
points = 0
if isinstance(cpu, list):
    for series in cpu:
        points += len(series.get("values", []) or [])
inst_hours = points * 60 / 3600

# --- build minutes from deploy durations this month ---
code, deps = get(f"services/{svc['id']}/deploys?limit=100")
build_min = 0.0; ndeps = 0
if isinstance(deps, list):
    for entry in deps:
        d = entry.get("deploy", entry) if isinstance(entry, dict) else entry
        if not isinstance(d, dict): continue
        c, f = d.get("createdAt"), d.get("finishedAt")
        if c and f:
            try:
                ct = datetime.datetime.fromisoformat(c.replace("Z", "+00:00"))
                ft = datetime.datetime.fromisoformat(f.replace("Z", "+00:00"))
                if ct >= mstart:
                    build_min += max((ft - ct).total_seconds(), 0) / 60; ndeps += 1
            except Exception: pass

print(f"  month-to-date since {window_start} (quota month resets on the 1st, UTC):")
p1 = row("instance-hours est. (free quota)", inst_hours, 750, "h")
if bw_gb < 0.01:
    p2 = row("bandwidth (free quota)", bw_gb * 1000, 5000, "MB")
else:
    p2 = row("bandwidth (free quota)", bw_gb, 5, "GB", decimals=4)
p3 = row(f"build minutes, {ndeps} deploys (free quota)", build_min, 500, "min")
for label, pctv, used, total in [("instance-hours", p1, inst_hours, 750), ("bandwidth", p2, bw_gb, 5), ("build minutes", p3, build_min, 500)]:
    proj = (used / elapsed_frac) if elapsed_frac > 0 else used
    if pctv >= 80:
        print(f"  ⚠️  {label}: {pctv:.1f}% used — approaching free quota ({total}); check dashboard before it suspends services")
    elif elapsed_frac > 0.05 and proj > total:
        print(f"  🔶 {label}: pace projects ~{proj:.1f} by month-end (> {total} quota) at current rate — watch it (usage.sh too often also wakes the service ~15 min each probe)")
print("  notes: instance-hours estimated from CPU-metric coverage (@60s datapoints ÷ 60); bandwidth summed from metrics API (unit-converted).")
print("         free services spin down after 15 min idle — spin-down pauses instance-hours but wipes the local filesystem/DB (re-seed after wake).")
print("         exact figures: Dashboard → Billing → Monthly Included Usage.")
PY
elif command -v curl >/dev/null 2>&1; then
  echo "  quota (Hobby workspace, free): 750 instance-hours/month · 5 GB bandwidth/month · ~500 build-min/month"
  echo "  no RENDER_API_KEY available (checked env + ~/.config/anyjob/render.env) — live metrics unavailable; quotas only."
else
  echo "  curl/python3 not found — cannot query Render API"
fi
if command -v curl >/dev/null 2>&1; then
  CODE=$(curl -sS -m 15 -o /dev/null -w '%{http_code}' "$RENDER_HEALTH_URL" 2>/dev/null || true); [ -z "$CODE" ] && CODE=000
  echo "  health probe $RENDER_HEALTH_URL -> HTTP $CODE (200 = live; note: probing wakes a spun-down free service for ~15 min ≈ 0.25 instance-hour)"
fi


# =====================================================================
section "Cloudflare Workers + D1 (API host — free tier, no card)"
# =====================================================================
CF_HEALTH_URL="${CF_HEALTH_URL:-https://anyjob-api.workers.dev/v1/health}"
echo "  quota (Workers Free): 100,000 requests/day (resets midnight UTC) · 10 ms CPU/request · 128 MB memory"
echo "  D1 (free): persistent SQL storage; live request counts are in the Cloudflare dashboard (Workers → Metrics)."
if command -v curl >/dev/null 2>&1; then
  CODE=$(curl -sS -m 15 -o /tmp/anyjob-cf-health.json -w '%{http_code}' "$CF_HEALTH_URL" 2>/dev/null || true); [ -z "$CODE" ] && CODE=000
  if [ "$CODE" = "200" ]; then
    printf "  health probe %s -> HTTP 200 (live)\n" "$CF_HEALTH_URL"
    grep -o '"runtime":"[^"]*"' /tmp/anyjob-cf-health.json 2>/dev/null | sed 's/^/  /' || true
    grep -o '"jobs":[0-9]*' /tmp/anyjob-cf-health.json 2>/dev/null | sed 's/^/  counts./' || true
  else
    echo "  health probe $CF_HEALTH_URL -> HTTP $CODE (not deployed yet — see services/api-worker/README.md)"
  fi
fi
if [ -f "$HOME/.config/anyjob/cloudflare.env" ]; then echo "  cloudflare.env present (token configured locally)"; else echo "  no ~/.config/anyjob/cloudflare.env yet"; fi

# =====================================================================
section "Solana Devnet public RPC (no account / no API key)"
# =====================================================================
if command -v curl >/dev/null 2>&1; then
  T0=$(date +%s%N 2>/dev/null || date +%s)
  RESP=$(curl -sS -m 10 -X POST -H 'Content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getHealth","params":[]}' "$SOLANA_RPC" 2>/dev/null || true)
  T1=$(date +%s%N 2>/dev/null || date +%s)
  SLOT=$(curl -sS -m 10 -X POST -H 'Content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"getSlot","params":[]}' "$SOLANA_RPC" 2>/dev/null \
    | grep -Eo '"result":[0-9]+' | grep -Eo '[0-9]+' || true)
  MS=$(( (T1 - T0) / 1000000 ))
  if printf '%s' "$RESP" | grep -q '"ok"'; then
    echo "  probe: OK (slot ${SLOT:-?}, health latency ~${MS} ms) — this script used 2 requests"
  else
    echo "  probe: FAILED/unreachable — ${RESP:0:120}"
  fi
  echo "  quota: none metered (no key). Community RPC is rate-limited per IP and best-effort —"
  echo "         for production use a dedicated RPC; for devnet testing this is sufficient."
else
  echo "  curl not found — skipping probe"
fi

# =====================================================================
section "This dev server (must run NO production code)"
# =====================================================================
PROD_RUNNING=0
for unit in anyjob-api anyjob-tunnel; do
  if systemctl is-active "$unit" >/dev/null 2>&1; then PROD_RUNNING=$((PROD_RUNNING + 1)); fi
done
if command -v ss >/dev/null 2>&1 && ss -tln 2>/dev/null | grep -q ':8787 '; then PROD_RUNNING=$((PROD_RUNNING + 1)); fi
printf "  production services running locally: %s (expected: 0)\n" "$PROD_RUNNING"
echo "  npm registry: public packages, unlimited downloads (no quota). Docker Hub: image built locally only, never pushed (no quota used)."

printf "\nDone. Tip: re-run anytime; set RENDER_API_KEY / SURGE_DOMAINS / GH_REPO to tailor output.\n"
