#!/usr/bin/env bash
# fleetops + Grafana with Docker Compose in one command (Linux, macOS, or Windows with WSL2).
#   ./fleetops/install/install-docker.sh [--port 9400] [--grafana-port 3000] [--web-port 8080] [--on-prem HOSTS]
#                                        [--image-tag TAG] [--build] [--demo] [--down]
# Makes tokens (hashes in tokens.jsonl, tokens in tokens.txt, 0600), a Grafana admin password, the provisioned Infinity
# data source and dashboard, then starts the stack and waits until it answers. Rerunning keeps the tokens and data.
# --demo loads a synthetic week (load-demo.sh) into an empty store, so there is something to look at.
# --down stops the stack (volumes kept; `docker compose down -v` in fleetops/deploy deletes them).
# Images: from a clone of the repository it builds them (as before); from the npm package, or with --image-tag, it
# pulls the published ones (ghcr.io/hardikashah-eng/aiinfratools-{fleetops,web}:TAG, default this version, and
# aiinfratools-grafana, tagged by its Grafana and plugin versions).
# State (tokens, .env, dashboards): fleetops/deploy/compose in a clone; ~/.aiinfratools/compose from the npm package,
# so clearing npm's cache never loses the tokens. AIINFRATOOLS_COMPOSE_DIR overrides both.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; FO="$(cd "$HERE/.." && pwd)"; REPO="$(cd "$FO/.." && pwd)"
# a clone has the pages' Dockerfile; the npm package does not ship it
CLONE=0; [ -f "$REPO/deploy/web/Dockerfile" ] && CLONE=1
if [ -n "${AIINFRATOOLS_COMPOSE_DIR:-}" ]; then C="$AIINFRATOOLS_COMPOSE_DIR"
elif [ "$CLONE" = 1 ]; then C="$FO/deploy/compose"
else C="${AIINFRATOOLS_STATE:-$HOME/.aiinfratools}/compose"; fi
PORT=9400; GPORT=3000; WPORT=8080; ONPREM=""; DOWN=0; TAG=""; BUILD=""; DEMO=0
while [ $# -gt 0 ]; do case "$1" in --port) PORT="$2"; shift 2;; --grafana-port) GPORT="$2"; shift 2;; --web-port) WPORT="$2"; shift 2;; --on-prem) ONPREM="$2"; shift 2;; --down) DOWN=1; shift;;
  --image-tag) TAG="$2"; shift 2;; --build) BUILD=1; shift;; --demo) DEMO=1; shift;;
  -h|--help) sed -n '2,14p' "$0"; exit 0;; *) echo "unknown option: $1" >&2; exit 2;; esac; done
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
command -v docker >/dev/null || die "Docker is required: https://docs.docker.com/get-docker/"
docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is required (docker compose …)"
DC=(docker compose -f "$FO/deploy/docker-compose.yml" --env-file "$C/.env" --project-directory "$FO/deploy")
if [ "$DOWN" = 1 ]; then [ -f "$C/.env" ] || die "nothing installed here ($C/.env is missing)"; "${DC[@]}" down; exit 0; fi
. "$HERE/lib.sh"
[ -z "$TAG" ] || [[ "$TAG" =~ ^[A-Za-z0-9._-]+$ ]] || die "--image-tag has unexpected characters"
[ "$BUILD" != 1 ] || [ "$CLONE" = 1 ] || die "--build needs a clone of the repository (the npm package does not ship the pages' sources)"
# the pair deploy/grafana/Dockerfile builds (tests/deploy.test.mjs checks that they agree)
GRAFANA_PIN=11.6.16; INFINITY_PIN=4.1.8
# build from a clone unless a tag is asked for; pull the published images otherwise
PULL=0; { [ -n "$TAG" ] || [ "$CLONE" = 0 ]; } && [ "$BUILD" != 1 ] && PULL=1
if [ "$PULL" = 1 ]; then
  TAG="${TAG:-$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$REPO/package.json" | head -1)}"
  [ -n "$TAG" ] || die "no version found in $REPO/package.json: give --image-tag TAG"
  FIMG="ghcr.io/hardikashah-eng/aiinfratools-fleetops:$TAG"; WIMG="ghcr.io/hardikashah-eng/aiinfratools-web:$TAG"
  GIMG="ghcr.io/hardikashah-eng/aiinfratools-grafana:$GRAFANA_PIN-$INFINITY_PIN"
else FIMG="fleetops:local"; WIMG="aiinfratools-web:local"; GIMG="aiinfratools-grafana:local"; fi
( umask 077; mkdir -p "$C" )
# outside the repository, the state folder needs its own copy of the Grafana provisioning
if [ "$C" != "$FO/deploy/compose" ]; then mkdir -p "$C/grafana" && cp -R "$FO/deploy/compose/grafana/provisioning" "$C/grafana/"; fi
if [ ! -s "$C/tokens.jsonl" ]; then write_tokens "$C/tokens.jsonl" "$C/tokens.txt"; chmod 644 "$C/tokens.jsonl"; say "tokens: $C/tokens.txt (copy them, then delete the file)"; else say "tokens: kept"; fi
READ=$(sed -n 's/^grafana=//p' "$C/tokens.txt" 2>/dev/null || true)
[ -n "$READ" ] || READ=$(sed -n 's/^FLEETOPS_READ_TOKEN=//p' "$C/.env" 2>/dev/null || true)
[ -n "$READ" ] || die "the read token is gone (tokens.txt deleted and no .env): delete $C/tokens.jsonl and rerun to make new tokens"
GPW=$(sed -n 's/^GRAFANA_ADMIN_PASSWORD=//p' "$C/.env" 2>/dev/null || true); [ -n "$GPW" ] || GPW=$(openssl rand -base64 18 | tr -d '/+=\n')
( umask 077; printf 'FLEETOPS_PORT=%s\nGRAFANA_PORT=%s\nWEB_PORT=%s\nFLEETOPS_READ_TOKEN=%s\nGRAFANA_ADMIN_PASSWORD=%s\nFLEETOPS_EGRESS_ALLOW=%s\nFLEETOPS_IMAGE=%s\nWEB_IMAGE=%s\nCOMPOSE_STATE=%s\nGRAFANA_IMAGE=%s\nGRAFANA_PLUGINS=\n' "$PORT" "$GPORT" "$WPORT" "$READ" "$GPW" "$ONPREM" "$FIMG" "$WIMG" "$C" "$GIMG" > "$C/.env" )
mkdir -p "$C/grafana/dashboards" && sed 's/\${DS_FLEETOPS}/fleetops/g' "$FO/deploy/grafana-dashboard.json" > "$C/grafana/dashboards/fleetops.json"
if [ "$PULL" = 1 ]; then
  say "pulling the published images ($FIMG, $WIMG, $GIMG) and starting"
  # a failed pull goes on with a copy already on this machine (loaded by hand, or from a mirror)
  if ! "${DC[@]}" pull --quiet fleetops web; then
    docker image inspect "$FIMG" "$WIMG" >/dev/null 2>&1 \
      || die "could not pull the images: this machine needs ghcr.io and pkg-containers.githubusercontent.com (GitHub's image downloads); or load $FIMG and $WIMG here first (docker load)"
    say "pull failed; using the copies already on this machine"
  fi
  if ! "${DC[@]}" pull --quiet grafana && ! docker image inspect "$GIMG" >/dev/null 2>&1; then
    # Grafana's own image downloads the plugin at start, as releases before this one did
    say "could not pull $GIMG: using grafana/grafana:$GRAFANA_PIN, which downloads its plugin from grafana.com at start"
    sed -i.bak -e "s|^GRAFANA_IMAGE=.*|GRAFANA_IMAGE=grafana/grafana:$GRAFANA_PIN|" -e "s|^GRAFANA_PLUGINS=.*|GRAFANA_PLUGINS=yesoreyeram-infinity-datasource $INFINITY_PIN|" "$C/.env" && rm -f "$C/.env.bak"
    "${DC[@]}" pull --quiet grafana || docker image inspect "grafana/grafana:$GRAFANA_PIN" >/dev/null 2>&1 || die "could not pull Grafana from ghcr.io or docker.io"
  fi
  "${DC[@]}" up -d --no-build
else
  say "building and starting (first run downloads node:22-slim, nginx, grafana and its plugin; a few minutes)"
  "${DC[@]}" up -d --build
fi
for i in $(seq 1 60); do curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:$GPORT/api/health" >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:$WPORT/sizer/" >/dev/null 2>&1 && break; sleep 3; done
curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null || die "fleetops didn't come up: ${DC[*]} logs fleetops"
# Grafana is a view on fleetops, not the product: when it alone fails, say why and finish, so fleetops and the pages
# are usable. With the fallback image above, its usual failure is the plugin download from grafana.com at start.
GRAFANA_OK=1
if ! curl -fsS "http://127.0.0.1:$GPORT/api/health" >/dev/null 2>&1; then
  GRAFANA_OK=0
  if "${DC[@]}" logs grafana --tail 80 2>&1 | grep -q 'grafana.com/api/plugins'; then
    printf '\033[1mwarning:\033[0m Grafana did not start: it downloads its Infinity plugin from grafana.com at start, and this machine cannot reach grafana.com.\n  fleetops and the pages are up. Fix: allow ghcr.io, whose Grafana image has the plugin baked in, and rerun; or allow grafana.com.\n' >&2
  else
    printf '\033[1mwarning:\033[0m Grafana did not start; fleetops and the pages are up. Why: %s logs grafana --tail 40\n' "${DC[*]}" >&2
  fi
fi
curl -fsS "http://127.0.0.1:$WPORT/sizer/" >/dev/null || die "the pages didn't come up: ${DC[*]} logs web --tail 40"
if [ "$DEMO" = 1 ]; then
  say "loading the demo week"
  "${DC[@]}" exec -T fleetops sh -s < "$HERE/load-demo.sh" || die "the stack is up, but the demo data did not load"
fi
cat <<EOT

fleetops: http://localhost:$PORT      Grafana: http://localhost:$GPORT  (admin / $GPW; dashboard "fleetops")$([ "$GRAFANA_OK" = 1 ] || echo '  [not running: see the warning above]')
  Pages:      http://localhost:$WPORT/  (Inference Sizer: /sizer/, FleetScope: /fleetscope/)
  Studio:     http://localhost:$PORT/studio/  (Live: server http://localhost:$PORT, and the admin token from $C/tokens.txt)
  Send data:  Prometheus remote_write → http://<this-host>:$PORT/api/v1/write with the collector token ($C/tokens.txt)
              OpenTelemetry collector otlphttp exporter → http://<this-host>:$PORT (Authorization: Bearer <collector token>)
  CLI:        ${DC[*]} exec fleetops node tools/fleetops.mjs incidents list --store /data
  Stop:       $0 --down
EOT
