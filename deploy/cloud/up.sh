#!/usr/bin/env bash
# AIInfraTools service stack in one command, on any cloud or cluster (docs/DEPLOY.md).
#
#   deploy/cloud/up.sh gcp     GKE Autopilot cluster (made if missing), then the chart       [--project P] [--region R]
#   deploy/cloud/up.sh aws     EKS Auto Mode cluster with eksctl (made if missing)            [--region R]
#   deploy/cloud/up.sh azure   AKS cluster, one node (made if missing)                        [--location L] [--resource-group G]
#   deploy/cloud/up.sh k8s     the cluster kubectl points at: a neocloud's managed Kubernetes, on-prem, k3s, any
#   deploy/cloud/up.sh vm      this machine with Docker (a bare GPU server or VM)            [--port P (9400)]
#
# Hybrid: one hub (any target above), then each other site runs only a collector that sends its GPU metrics there:
#   deploy/cloud/up.sh k8s --site onprem-sd --hub https://fleetops.example.com --hub-token fo_…
#   deploy/cloud/up.sh vm  --site lambda-1  --hub https://fleetops.example.com --hub-token fo_…
#
# Options: --cluster NAME (aiinfratools)  --namespace NS (aiinfratools)  --site NAME (from the cloud and region)
#          --expose private|internal|public  (private: port-forward only; internal: a load balancer on the private
#          network, for sites reaching the hub over VPN/interconnect; public: an internet-facing load balancer)
#          --use-existing (never create a cluster; fail if it is missing)  --image-tag TAG (the chart's release;
#          on a cluster, from a clone of main: the images of that commit)
#          --values FILE (more Helm values)  --dry-run (print what would run, change nothing)
#          --no-node-agent (skip the per-node agent: kernel log, GPU inventory, NIC counters to fleetops)
#          --demo (a new hub filled with a synthetic week, to look around; no collector or node agent, so nothing real
#          is mixed in. Remove it before installing for real)
#   vm:    --vllm HOST:PORT[,…] (127.0.0.1:8000)  --litellm HOST:PORT[,…] (127.0.0.1:4000): serving engines and gateways
#          the collector also scrapes ("none": not at all)
# Remove with deploy/cloud/down.sh (same target and options).
set -euo pipefail
# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
usage() { sed -n '2,25p' "$0"; exit "${1:-0}"; }
[ $# -ge 1 ] || usage 2
TARGET="$1"; shift
case "$TARGET" in gcp|aws|azure|k8s|vm) ;; -h|--help) usage;; *) echo "unknown target $TARGET" >&2; usage 2;; esac
NODE_AGENT=1; DEMO=0; AUTOPILOT=0; CLUSTER=aiinfratools; NS=aiinfratools; SITE=""; HUB=""; HUB_TOKEN=""; EXPOSE=private; EXISTING=0; TAG=""; VALUES=()
PROJECT=""; REGION=""; LOCATION=eastus; RG=aiinfratools-rg; PORT=""; VLLM_AT=127.0.0.1:8000; LITELLM_AT=127.0.0.1:4000
while [ $# -gt 0 ]; do case "$1" in
  --cluster) CLUSTER="$2"; shift 2;; --namespace) NS="$2"; shift 2;; --site) SITE="$2"; shift 2;;
  --hub) HUB="$2"; shift 2;; --hub-token) HUB_TOKEN="$2"; shift 2;; --expose) EXPOSE="$2"; shift 2;;
  --use-existing) EXISTING=1; shift;; --image-tag) TAG="$2"; shift 2;; --values) VALUES+=(-f "$2"); shift 2;;
  --project) PROJECT="$2"; shift 2;; --region) REGION="$2"; shift 2;; --location) LOCATION="$2"; shift 2;;
  --resource-group) RG="$2"; shift 2;; --port) PORT="$2"; shift 2;; --vllm) VLLM_AT="$2"; shift 2;; --no-node-agent) NODE_AGENT=0; shift;; --demo) DEMO=1; shift;; --litellm) LITELLM_AT="$2"; shift 2;; --dry-run) DRY=1; shift;; -h|--help) usage;; *) die "unknown option $1";; esac; done
dns_label "$CLUSTER" --cluster; dns_label "$NS" --namespace
case "$EXPOSE" in private|internal|public) ;; *) die "--expose private, internal or public";; esac
[ -z "$HUB" ] || [[ "$HUB" =~ ^https?://[A-Za-z0-9.:-]+(/.*)?$ ]] || die "--hub is the hub's fleetops URL, e.g. https://fleetops.example.com"
[ -z "$HUB" ] || [ -n "$HUB_TOKEN" ] || [ -n "${AIINFRATOOLS_HUB_TOKEN:-}" ] || die "--hub needs --hub-token (the hub's collector token) or AIINFRATOOLS_HUB_TOKEN"
HUB_TOKEN="${HUB_TOKEN:-${AIINFRATOOLS_HUB_TOKEN:-}}"
[ "$DEMO" = 0 ] || [ -z "$HUB" ] || die "--demo fills a new hub with synthetic data; a site (--hub) has no store"
[ -z "$TAG" ] || [[ "$TAG" =~ ^[A-Za-z0-9._-]+$ ]] || die "--image-tag has unexpected characters"
mkdir -p "$STATE_DIR"

# ---------- vm: Docker on this machine ----------
# start_collector HUB TOKEN: a Prometheus agent that scrapes this machine's GPU exporter (dcgm-exporter :9400 or AMD's
# :5000) and remote-writes to the hub, tagged with the site. Its folder is private (0700, it holds the token), so
# Prometheus runs as this user to read it and keeps its WAL in conf/data: as the image's own user (nobody) it could
# open neither the config nor a fresh named volume.
start_collector() {
  local hub="$1" token="$2" conf="$STATE_DIR/collector-$SITE"
  say "collector for site $SITE → $hub"
  if [ "$DRY" = 0 ]; then
    ( umask 077; mkdir -p "$conf"; printf '%s' "$token" > "$conf/token"
      cat > "$conf/prometheus.yml" <<YML
global: { scrape_interval: ${COLLECT_EVERY:-30s} }
scrape_configs:
  - job_name: gpu-exporters
    fallback_scrape_protocol: PrometheusText0.0.4
    static_configs: [{ targets: ['127.0.0.1:9400', '127.0.0.1:5000'], labels: { Hostname: '$(hostname -s 2>/dev/null || hostname)' } }]
$(targets_job vllm "$VLLM_AT")
$(targets_job litellm "$LITELLM_AT")
remote_write:
  - url: '${hub%/}/api/v1/write'
    authorization: { credentials_file: /etc/collector/token }
    headers: { X-Fleetops-Site: '$SITE' }
    # only the series fleetops reads (GPU exporters, NCCL, vLLM, LiteLLM), without who made a request
    write_relabel_configs:
      - { source_labels: [__name__], regex: '(DCGM_FI_.*|gpu_.*|sambanova_.*|nccl_.*|vllm:(request_success_total|e2e_request_latency_seconds_count|prompt_tokens_total|prompt_tokens_cached_total|generation_tokens_total|num_requests_running|num_requests_waiting|gpu_cache_usage_perc|kv_cache_usage_perc|num_preemptions_total|time_to_first_token_seconds_bucket|time_per_output_token_seconds_bucket|request_time_per_output_token_seconds_bucket|inter_token_latency_seconds_bucket)|litellm_(proxy_total_requests_metric_total|proxy_failed_requests_metric_total|requests_metric_total|input_tokens_metric_total|output_tokens_metric_total|input_cached_tokens_metric_total|spend_metric_total|llm_api_time_to_first_token_metric_bucket|request_total_latency_metric_bucket|llm_api_latency_metric_bucket)|aiinfra_(prefix_breaks_total|prefix_broken_tokens_total|dynamic_in_prefix_total))', action: keep }
      - { regex: '(hashed_api_key|api_key_hash|api_key_alias|user|user_email|user_id|end_user|team|team_alias|team_id|org_id|organization|customer|route|client_ip|user_agent|tags)', action: labeldrop }
YML
      mkdir -p "$conf/data" )
  fi
  run docker rm -f aiinfratools-collector >/dev/null 2>&1 || true
  run docker run -d --name aiinfratools-collector --restart unless-stopped --network host --read-only \
    --user "$(id -u):$(id -g)" -v "$conf:/etc/collector:ro" -v "$conf/data:/data" prom/prometheus:v3.5.0 \
    --agent --config.file=/etc/collector/prometheus.yml --storage.agent.path=/data --web.listen-address=127.0.0.1:9091
  exporter_hint
}
# a scrape job for serving engines on this machine (vLLM on :8000, LiteLLM on :4000 by default; "none" for no job)
targets_job() {
  local name="$1" list="$2" t out=""
  [ "$list" = none ] && return 0
  for t in ${list//,/ }; do out="$out${out:+, }'$t'"; done
  printf '  - job_name: %s\n    fallback_scrape_protocol: PrometheusText0.0.4\n    static_configs: [{ targets: [%s], labels: { Hostname: %s } }]' "$name" "$out" "'$(hostname -s 2>/dev/null || hostname)'"
}
# say when nothing answers where the collector looks for GPU series, and how to start NVIDIA's exporter
exporter_hint() {
  local p
  for p in 9400 5000; do curl -fsS -m 3 "http://127.0.0.1:$p/metrics" 2>/dev/null | grep -E '^(DCGM_FI_|amd_|gpu_)' >/dev/null && return 0; done
  say "no GPU exporter answers on 127.0.0.1:9400 or :5000, so there are no GPU series to send yet."
  command -v nvidia-smi >/dev/null 2>&1 && printf '    NVIDIA: docker run -d --name dcgm-exporter --restart unless-stopped --gpus all --cap-add SYS_ADMIN -p 9400:9400 nvcr.io/nvidia/k8s/dcgm-exporter:4.2.3-4.1.3-ubuntu22.04\n'
  return 0
}
in_use() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
# start_node_agent IMAGE HUB TOKEN: this machine's kernel log (XIDs, AER, NVLink), nvidia-smi -q or amd-smi and NIC
# counters to the hub every 5 minutes (fleetops/tools/node-agent.sh). Root in the container with only CAP_SYSLOG (to
# read the kernel log), a read-only root filesystem and /sys read-only; the NVIDIA runtime adds nvidia-smi when present.
start_node_agent() {
  local image="$1" hub="$2" token="$3" conf="$STATE_DIR/node-agent-$SITE" gpu=()
  [ "$NODE_AGENT" = 1 ] || return 0
  say "node agent → $hub (kernel log, GPU inventory, NIC counters every 5 minutes)"
  [ "$DRY" = 1 ] || ( umask 077; mkdir -p "$conf"; printf '%s' "$token" > "$conf/token" )
  if docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -q nvidia; then gpu=(--gpus all -e NVIDIA_DRIVER_CAPABILITIES=utility); fi
  run docker rm -f aiinfratools-node-agent >/dev/null 2>&1 || true
  run docker run -d --name aiinfratools-node-agent --restart unless-stopped --network host --read-only --tmpfs /tmp \
    --user 0 --cap-drop ALL --cap-add SYSLOG --security-opt no-new-privileges "${gpu[@]+"${gpu[@]}"}" \
    -e "NODE_NAME=$(hostname -s 2>/dev/null || hostname)" -e FLEETOPS_SYSFS=/host/sys -v /sys:/host/sys:ro \
    -v "$conf/token:/etc/agent/token:ro" --entrypoint bash "$image" /app/fleetops/tools/node-agent.sh \
    --hub "$hub" --token-file /etc/agent/token --every 300
}

if [ "$TARGET" = vm ]; then
  need docker "https://docs.docker.com/get-docker/"
  SITE=$(site_name "${SITE:-$(hostname -s 2>/dev/null || hostname)}")
  if [ -z "$HUB" ]; then
    # a GPU server usually runs dcgm-exporter on :9400, fleetops' default port: take the next free one, and say so.
    # Run again on a machine that already has the hub, it keeps the hub's port (its own fleetops holds it).
    if [ "$DEMO" = 1 ] && docker ps -a --format '{{.Names}}' 2>/dev/null | grep -x aiinfratools-collector >/dev/null; then
      die "a collector already runs here (a real install): --demo is for a new hub. Remove this one first: aiinfra down vm"
    fi
    COMPOSE=$(compose_dir); export AIINFRATOOLS_COMPOSE_DIR="$COMPOSE"
    ENVF="$COMPOSE/.env"; HAD=$(sed -n 's/^FLEETOPS_PORT=//p' "$ENVF" 2>/dev/null || true)
    if [ -n "$PORT" ]; then
      [[ "$PORT" =~ ^[0-9]+$ ]] || die "--port is a port number"
      [ "$PORT" = "$HAD" ] || ! in_use "$PORT" || die "port $PORT is in use on this machine: pick another with --port"
    elif [ -n "$HAD" ] && curl -fsS -m 3 "http://127.0.0.1:$HAD/healthz" >/dev/null 2>&1; then
      PORT=$HAD; say "fleetops is already on $PORT here: keeping it"
    else
      PORT=9400; while in_use "$PORT"; do PORT=$((PORT + 10)); done
      [ "$PORT" = 9400 ] || say "port 9400 is in use (dcgm-exporter's default): fleetops listens on $PORT"
    fi
    say "hub on this machine: fleetops, Grafana and the pages with Docker Compose, and a collector for this machine's GPUs"
    DEMO_ARG=; [ "$DEMO" = 0 ] || DEMO_ARG=--demo
    run "$ROOT/fleetops/install/install-docker.sh" --port "$PORT" ${TAG:+--image-tag "$TAG"} ${DEMO_ARG:+"$DEMO_ARG"}
    if [ "$DEMO" = 1 ]; then
      say "demo hub: synthetic data only, no collector. Tokens: $COMPOSE/tokens.txt"
      say "for real: aiinfra down vm && docker volume rm fleetops_fleetops-data && aiinfra up vm"
      exit 0
    fi
    TOK=$(sed -n 's/^collector=//p' "$COMPOSE/tokens.txt" 2>/dev/null || true)
    IMG=$(sed -n 's/^FLEETOPS_IMAGE=//p' "$ENVF" 2>/dev/null || true)
    if [ -n "$TOK" ] || [ "$DRY" = 1 ]; then start_collector "http://127.0.0.1:$PORT" "${TOK:-fo_dry_run}"; start_node_agent "${IMG:-fleetops:local}" "http://127.0.0.1:$PORT" "${TOK:-fo_dry_run}"
    else say "no collector started: $COMPOSE/tokens.txt has no collector token (deleted after copying?). Start one with --site $SITE --hub http://127.0.0.1:$PORT --hub-token <collector token>"; fi
    say "tokens and settings: $COMPOSE (tokens.txt: copy the tokens somewhere safe)"
    say "check it: aiinfra doctor   (or deploy/cloud/check.sh vm)"
    exit 0
  fi
  start_collector "$HUB" "$HUB_TOKEN"
  TAG="${TAG:-$(clone_image_tag)}"
  start_node_agent "ghcr.io/hardikashah-eng/aiinfratools-fleetops:${TAG:-$(sed -n 's/^appVersion: *"*\([^"]*\)"*$/\1/p' "$ROOT/deploy/helm/aiinfratools/Chart.yaml")}" "$HUB" "$HUB_TOKEN"
  say "collector running (docker logs aiinfratools-collector)$([ "$NODE_AGENT" = 0 ] || echo ', node agent: docker logs aiinfratools-node-agent')"
  exit 0
fi

# ---------- Kubernetes targets ----------
need kubectl; ensure_helm
PLATFORM=generic
case "$TARGET" in
  gcp)
    need gcloud "open Google Cloud Shell, or install the gcloud CLI"
    PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null)}"; [ -n "$PROJECT" ] || die "no project: --project P or gcloud config set project P"
    REGION="${REGION:-us-central1}"; PLATFORM=gke; SITE="${SITE:-gcp-$REGION}"
    if ! gcloud container clusters describe "$CLUSTER" --region "$REGION" --project "$PROJECT" >/dev/null 2>&1; then
      [ "$EXISTING" = 0 ] || die "cluster $CLUSTER not found in $REGION"
      say "creating GKE Autopilot cluster $CLUSTER in $REGION (about 10 minutes; you pay only for the pods)"
      run gcloud services enable container.googleapis.com --project "$PROJECT"
      run gcloud container clusters create-auto "$CLUSTER" --region "$REGION" --project "$PROJECT"
      [ "$DRY" = 1 ] || echo "gcp $CLUSTER $REGION $PROJECT" > "$(state_file gcp "$CLUSTER")"
    fi
    run gcloud container clusters get-credentials "$CLUSTER" --region "$REGION" --project "$PROJECT"
    # Autopilot refuses the node agent (host network, CAP_SYSLOG); GKE puts the kernel log in Cloud Logging instead
    ap=$(gcloud container clusters describe "$CLUSTER" --region "$REGION" --project "$PROJECT" --format='value(autopilot.enabled)' 2>/dev/null || echo True)
    case "$ap" in True|true) AUTOPILOT=1;; esac;;
  aws)
    need aws "open AWS CloudShell, or install the AWS CLI"; ensure_eksctl
    REGION="${REGION:-$(aws configure get region 2>/dev/null || true)}"; REGION="${REGION:-us-east-1}"; PLATFORM=eks; SITE="${SITE:-aws-$REGION}"
    if ! aws eks describe-cluster --name "$CLUSTER" --region "$REGION" >/dev/null 2>&1; then
      [ "$EXISTING" = 0 ] || die "cluster $CLUSTER not found in $REGION"
      say "creating EKS Auto Mode cluster $CLUSTER in $REGION (about 15 minutes; nodes come and go with the pods)"
      run eksctl create cluster --name "$CLUSTER" --region "$REGION" --enable-auto-mode
      [ "$DRY" = 1 ] || echo "aws $CLUSTER $REGION" > "$(state_file aws "$CLUSTER")"
    fi
    run aws eks update-kubeconfig --name "$CLUSTER" --region "$REGION";;
  azure)
    need az "open Azure Cloud Shell, or install the Azure CLI"; PLATFORM=aks; SITE="${SITE:-azure-$LOCATION}"
    if ! az aks show -g "$RG" -n "$CLUSTER" >/dev/null 2>&1; then
      [ "$EXISTING" = 0 ] || die "cluster $CLUSTER not found in resource group $RG"
      say "creating AKS cluster $CLUSTER in $LOCATION (one Standard_D4s_v5 node, free tier; about 10 minutes)"
      created_rg=0; az group show -n "$RG" >/dev/null 2>&1 || { run az group create -n "$RG" -l "$LOCATION" >/dev/null; created_rg=1; }
      run az aks create -g "$RG" -n "$CLUSTER" -l "$LOCATION" --tier free --node-count 1 --node-vm-size Standard_D4s_v5 --generate-ssh-keys
      [ "$DRY" = 1 ] || echo "azure $CLUSTER $RG $created_rg" > "$(state_file azure "$CLUSTER")"
    fi
    run az aks get-credentials -g "$RG" -n "$CLUSTER" --overwrite-existing;;
  k8s)
    ctx=$(kubectl config current-context 2>/dev/null) || die "kubectl has no current context: get your cluster's kubeconfig from the provider (CoreWeave, Nebius, Lambda, Crusoe, …) or your on-prem admin"
    SITE="${SITE:-$ctx}"
    # recognise a managed cloud cluster anyway, for its load-balancer annotations and storage
    pid=$(kubectl get nodes -o jsonpath='{.items[0].spec.providerID}' 2>/dev/null || true)
    case "$pid" in gce://*) PLATFORM=gke;; azure://*) PLATFORM=aks;; esac
    say "installing into the current context: $ctx";;
esac
SITE=$(site_name "$SITE")
[ "$DRY" = 1 ] || kubectl version --request-timeout=15s >/dev/null 2>&1 || die "kubectl can't reach the cluster"

SET=(--set "platform=$PLATFORM" --set "site=$SITE")
tv=""; dv=""; trap 'rm -f "$tv" "$dv"' EXIT
if [ -n "$TAG" ]; then SET+=(--set "image.tag=$TAG")
else
  CTAG=$(clone_image_tag)
  if [ -n "$CTAG" ]; then
    say "images: $CTAG, to match this clone (--image-tag TAG for others)"
    # as the first values file, not --set: an image.tag in your own --values file still wins
    dv=$(mktemp); printf 'image:\n  tag: "%s"\n' "$CTAG" > "$dv"
    # main moves: a node must not keep an older copy
    [ "$CTAG" != main ] || printf '  pullPolicy: Always\n' >> "$dv"
    VALUES=(-f "$dv" ${VALUES[@]+"${VALUES[@]}"})
  fi
fi
[ "$AUTOPILOT" = 0 ] && [ "$NODE_AGENT" = 1 ] || SET+=(--set nodeAgent.enabled=false)
case "$EXPOSE" in
  internal) SET+=(--set expose.type=LoadBalancer --set expose.internal=true);;
  public) SET+=(--set expose.type=LoadBalancer --set expose.internal=false)
          say "public: fleetops, Grafana and the pages get internet-facing addresses. fleetops needs a token; Grafana a password.";;
esac
if [ "$DEMO" = 1 ]; then
  if [ "$DRY" = 0 ] && helm status aiinfratools -n "$NS" >/dev/null 2>&1; then
    die "aiinfratools is already installed in namespace $NS: --demo is for a new hub. Use another --namespace, or remove it first: aiinfra down $TARGET --namespace $NS"
  fi
  SET+=(--set collector.enabled=false --set nodeAgent.enabled=false --set fleetops.watchKubernetes=0)
fi
if [ -n "$HUB" ]; then
  say "site $SITE: a collector and a cluster watcher, sending to $HUB"
  SET+=(--set fleetops.enabled=false --set grafana.enabled=false --set web.enabled=false --set "collector.hub.url=$HUB")
  # the token goes in a values file, not the command line (process lists, shell history)
  tv=$(mktemp); ( umask 077; printf 'collector:\n  hub:\n    token: "%s"\n' "$HUB_TOKEN" > "$tv" ); VALUES+=(-f "$tv")
else
  say "hub $SITE: fleetops, Grafana, the pages$([ "$DEMO" = 1 ] && echo ', and synthetic demo data' || echo ' and a collector')"
fi
run helm upgrade --install aiinfratools "$CHART" --namespace "$NS" --create-namespace "${SET[@]}" "${VALUES[@]}" --wait --timeout 15m
if [ "$DEMO" = 1 ]; then
  run kubectl -n "$NS" exec -i deploy/fleetops -- sh -s < "$ROOT/fleetops/install/load-demo.sh"
  say "demo hub: synthetic data only, no collector. For real: aiinfra down $TARGET --namespace $NS, then aiinfra up $TARGET"
fi
[ "$DRY" = 1 ] && exit 0
echo; helm status aiinfratools -n "$NS" --show-resources=false | sed -n '/NOTES:/,$p'
if [ -z "$HUB" ] && [ "$EXPOSE" != private ]; then
  ip=""; for _ in $(seq 1 30); do ip=$(kubectl -n "$NS" get svc fleetops -o jsonpath='{.status.loadBalancer.ingress[0].ip}{.status.loadBalancer.ingress[0].hostname}' 2>/dev/null); [ -n "$ip" ] && break; sleep 10; done
  [ -n "$ip" ] && say "hub URL for other sites: http://$ip:9400  (put TLS in front for anything beyond a private network: see docs/DEPLOY.md)"
fi
