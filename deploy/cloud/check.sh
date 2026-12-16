#!/usr/bin/env bash
# Is the deployment working, end to end? Every service up and usable, and GPU data flowing into fleetops.
#
#   deploy/cloud/check.sh vm  [--site NAME] [--wait SECONDS (180)]     the stack up.sh vm installed on this machine
#
# Checks, one row each (PASS, FAIL or WARN), exit 1 on any FAIL:
#   fleetops      answers /healthz, and refuses a request without a token
#   grafana       answers /api/health; every installed plugin supports this Grafana version; the fleetops data source
#                 passes its own health check (it reaches fleetops with its token); the fleetops dashboard is there
#   pages         the landing page, the Inference Sizer (/sizer/) and FleetScope (/fleetscope/)
#   collector     its container is running, not restarting, and its log has no errors (permission, remote_write)
#   gpu exporter  dcgm-exporter (:9400) or AMD's (:5000) answers with GPU series (WARN on a machine without one)
#   data flowing  fleetops has device records from this site from the last 5 minutes (waits up to --wait); and when
#                 vLLM (:8000) or LiteLLM (:4000) answers here, serving and gateway records too (a record covers at
#                 least a minute of their counters)
# Reads ports and tokens from the .env install-docker.sh writes (fleetops/deploy/compose, or ~/.aiinfratools/compose). Changes nothing.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TARGET="${1:-}"; [ $# -gt 0 ] && shift
SITE=""; WAIT=180
while [ $# -gt 0 ]; do case "$1" in --site) SITE="$2"; shift 2;; --wait) WAIT="$2"; shift 2;; -h|--help) sed -n '2,15p' "$0"; exit 0;; *) echo "unknown option $1" >&2; exit 2;; esac; done
[ "$TARGET" = vm ] || { sed -n '2,15p' "$0"; exit 2; }
# the same place install-docker.sh writes: the repository in a clone, ~/.aiinfratools/compose from the npm package
if [ -n "${AIINFRATOOLS_COMPOSE_DIR:-}" ]; then CDIR="$AIINFRATOOLS_COMPOSE_DIR"
elif [ -f "$ROOT/deploy/web/Dockerfile" ]; then CDIR="$ROOT/fleetops/deploy/compose"
else CDIR="${AIINFRATOOLS_STATE:-$HOME/.aiinfratools}/compose"; fi
ENVF="${AIINFRATOOLS_COMPOSE_ENV:-$CDIR/.env}"
[ -r "$ENVF" ] || { echo "no $ENVF: install first (deploy/cloud/up.sh vm)"; exit 1; }
val() { sed -n "s/^$1=//p" "$ENVF"; }
PORT=$(val FLEETOPS_PORT); GPORT=$(val GRAFANA_PORT); WPORT=$(val WEB_PORT); READ=$(val FLEETOPS_READ_TOKEN); GPW=$(val GRAFANA_ADMIN_PASSWORD)
PORT=${PORT:-9400}; GPORT=${GPORT:-3000}; WPORT=${WPORT:-8080}
SITE=$(printf '%s' "${SITE:-$(hostname -s 2>/dev/null || hostname)}" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9._-' '-' | sed 's/^[^a-z0-9]*//' | cut -c1-63)

FAILS=0; ROWS=()
row() { ROWS+=("$(printf '%-6s %-13s %s' "$1" "$2" "$3")"); [ "$1" = FAIL ] && FAILS=$((FAILS + 1)); printf '%-6s %-13s %s\n' "$1" "$2" "$3"; }
code() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$@"; }

# ---- fleetops
if curl -fsS -m 10 "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then row PASS fleetops "answers on :$PORT"; else row FAIL fleetops "nothing answers on :$PORT/healthz"; fi
c=$(code "http://127.0.0.1:$PORT/api/summary")
if [ "$c" = 401 ]; then row PASS fleetops "refuses a request without a token"; else row FAIL fleetops "/api/summary without a token: HTTP $c (want 401)"; fi

# ---- grafana
if curl -fsS -m 10 "http://127.0.0.1:$GPORT/api/health" >/dev/null 2>&1; then
  row PASS grafana "answers on :$GPORT"
  if command -v node >/dev/null 2>&1; then
    if out=$(node "$ROOT/deploy/cloud/grafana-check.mjs" --url "http://127.0.0.1:$GPORT" --user admin --password "$GPW" --datasource fleetops --dashboard fleetops 2>&1); then
      row PASS grafana "plugins support this Grafana, the fleetops data source is healthy, the dashboard is there"
    else row FAIL grafana "$(printf '%s' "$out" | grep -E '✗|HTTP|Error' | tr '\n' ';' | cut -c1-300)"; fi
  else row WARN grafana "node isn't installed: plugins, data source and dashboard not checked"; fi
else row FAIL grafana "nothing answers on :$GPORT/api/health (docker compose … logs grafana)"; fi

# ---- pages
for p in / /sizer/ /fleetscope/; do
  if curl -fsS -m 10 "http://127.0.0.1:$WPORT$p" 2>/dev/null | grep -i '<html' >/dev/null; then row PASS pages "http://localhost:$WPORT$p"; else row FAIL pages "http://localhost:$WPORT$p doesn't answer with a page"; fi
done

# ---- collector
st=$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' aiinfratools-collector 2>/dev/null || true)
if [ -z "$st" ]; then row FAIL collector "no aiinfratools-collector container (up.sh vm starts it)"
elif [ "${st%% *}" != running ]; then row FAIL collector "container is ${st%% *} (docker logs aiinfratools-collector)"
else
  errs=$(docker logs --tail 200 aiinfratools-collector 2>&1 | grep -E 'level=(ERROR|error)|permission denied' | tail -2)
  if [ -n "$errs" ]; then row FAIL collector "$(printf '%s' "$errs" | tr '\n' ' ' | cut -c1-300)"
  elif [ "${st##* }" != 0 ]; then row WARN collector "running, but restarted ${st##* } time(s)"
  else row PASS collector "running, no errors in its log"; fi
fi

# ---- gpu exporter
EXP=""; for p in 9400 5000; do curl -fsS -m 5 "http://127.0.0.1:$p/metrics" 2>/dev/null | grep -E '^(DCGM_FI_|amd_|gpu_)' >/dev/null && { EXP=$p; break; }; done
if [ -n "$EXP" ]; then row PASS "gpu exporter" "GPU series on :$EXP"; else row WARN "gpu exporter" "none on :9400 or :5000, so there is no GPU data to send (see up.sh's hint)"; fi

# ---- data flowing: records of KIND from this site in the last 5 minutes, waiting up to --wait for the first
T0=$(date +%s)
records() {   # KIND FIELD → "count values-of-FIELD"
  curl -fsS -m 10 -H "Authorization: Bearer $READ" "http://127.0.0.1:$PORT/api/query?kind=$1&from=$(( $(date +%s) - 300 ))&limit=100000&where=site=$SITE" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s);console.log(r.length+" "+([...new Set(r.map(x=>x[process.argv[1]]))].sort().join(",")||"-"))}catch{console.log("0 -")}})' "$2" 2>/dev/null || echo "0 -"
}
flowing() {   # KIND FIELD LABEL SOURCE-UP(1/0) WHAT-ANSWERS
  local kind="$1" field="$2" label="$3" up="$4" what="$5" got n vals
  while :; do
    got=$(records "$kind" "$field"); n=${got%% *}; vals=${got#* }
    if [ "${n:-0}" -gt 0 ] || [ "$up" = 0 ] || [ $(( $(date +%s) - T0 )) -ge "$WAIT" ]; then break; fi
    sleep 10
  done
  if [ "${n:-0}" -gt 0 ]; then row PASS "$label" "$n $kind records from site $SITE in the last 5 minutes ($field: $vals)"
  elif [ "$up" = 0 ]; then row WARN "$label" "no $kind records from site $SITE: $what"
  else row FAIL "$label" "no $kind records from site $SITE after ${WAIT}s (docker logs aiinfratools-collector)"; fi
}
answers() { curl -fsS -m 5 "$1" 2>/dev/null | grep -E "$2" >/dev/null && echo 1 || echo 0; }
flowing device vendor "data flowing" "$([ -n "$EXP" ] && echo 1 || echo 0)" "no GPU exporter to read from"
flowing serving pool "vllm" "$(answers http://127.0.0.1:8000/metrics '^vllm:')" "no vLLM answers on :8000 (up.sh vm --vllm HOST:PORT for another)"
flowing gateway model "litellm" "$(answers http://127.0.0.1:4000/metrics '^litellm_')" "no LiteLLM answers on :4000 (up.sh vm --litellm HOST:PORT for another)"

echo; [ "$FAILS" = 0 ] && echo "all good" || echo "$FAILS check(s) failed"
exit $(( FAILS > 0 ))
