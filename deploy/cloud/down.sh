#!/usr/bin/env bash
# Removes what deploy/cloud/up.sh made (same target and options as up.sh).
#
#   deploy/cloud/down.sh gcp|aws|azure   uninstall the chart; delete the store's disk; delete the cluster if up.sh made it
#   deploy/cloud/down.sh k8s             uninstall the chart from the current context (the cluster stays)
#   deploy/cloud/down.sh vm              stop the Docker stack or collector on this machine (volumes kept)
#
# Options: --cluster NAME (aiinfratools)  --namespace NS (aiinfratools)  --region R / --location L / --resource-group G
#          --keep-cluster   only uninstall, even if up.sh made the cluster
#          --keep-data      keep the store's volume (the chart keeps it on uninstall; without this flag it is deleted
#                           first, so the cloud disk doesn't outlive the cluster and keep billing)
#          --dry-run
set -euo pipefail
# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
usage() { sed -n '2,13p' "$0"; exit "${1:-0}"; }
[ $# -ge 1 ] || usage 2
TARGET="$1"; shift
case "$TARGET" in gcp|aws|azure|k8s|vm) ;; -h|--help) usage;; *) echo "unknown target $TARGET" >&2; usage 2;; esac
CLUSTER=aiinfratools; NS=aiinfratools; REGION=""; RG=aiinfratools-rg; KEEP_CLUSTER=0; KEEP_DATA=0; PROJECT=""
while [ $# -gt 0 ]; do case "$1" in
  --cluster) CLUSTER="$2"; shift 2;; --namespace) NS="$2"; shift 2;; --region|--location) REGION="$2"; shift 2;;
  --resource-group) RG="$2"; shift 2;; --project) PROJECT="$2"; shift 2;; --keep-cluster) KEEP_CLUSTER=1; shift;;
  --keep-data) KEEP_DATA=1; shift;; --dry-run) DRY=1; shift;; -h|--help) usage;; *) die "unknown option $1";; esac; done
dns_label "$CLUSTER" --cluster; dns_label "$NS" --namespace

if [ "$TARGET" = vm ]; then
  for c in aiinfratools-collector aiinfratools-node-agent; do
    if docker ps -a --format '{{.Names}}' | grep -qx "$c"; then run docker rm -f "$c"; fi
  done
  COMPOSE=$(compose_dir)
  if [ -f "$COMPOSE/.env" ]; then AIINFRATOOLS_COMPOSE_DIR="$COMPOSE" run "$ROOT/fleetops/install/install-docker.sh" --down; fi
  say "stopped. Data volumes are kept: docker volume ls | grep -E 'fleetops|aiinfratools'"; exit 0
fi

need kubectl; ensure_helm
STATE=$(state_file "$TARGET" "$CLUSTER"); MADE=0; [ -f "$STATE" ] && [ "$TARGET" != k8s ] && MADE=1
case "$TARGET" in
  gcp) [ "$MADE" = 1 ] && read -r _ _ REGION PROJECT < "$STATE"; REGION="${REGION:-us-central1}"; PROJECT="${PROJECT:-$(gcloud config get-value project 2>/dev/null)}"
       run gcloud container clusters get-credentials "$CLUSTER" --region "$REGION" --project "$PROJECT";;
  aws) [ "$MADE" = 1 ] && read -r _ _ REGION < "$STATE"; REGION="${REGION:-us-east-1}"; run aws eks update-kubeconfig --name "$CLUSTER" --region "$REGION";;
  azure) CREATED_RG=0; [ "$MADE" = 1 ] && read -r _ _ RG CREATED_RG < "$STATE"; run az aks get-credentials -g "$RG" -n "$CLUSTER" --overwrite-existing;;
  k8s) say "current context: $(kubectl config current-context)";;
esac

if helm status aiinfratools -n "$NS" >/dev/null 2>&1 || [ "$DRY" = 1 ]; then run helm uninstall aiinfratools -n "$NS" --wait; fi
if [ "$KEEP_DATA" = 0 ]; then
  if kubectl -n "$NS" get pvc fleetops-data >/dev/null 2>&1 || [ "$DRY" = 1 ]; then
    pv=$(kubectl -n "$NS" get pvc fleetops-data -o jsonpath='{.spec.volumeName}' 2>/dev/null || true)
    say "deleting the store's volume (fleetops-data${pv:+, $pv}); --keep-data to keep it"
    run kubectl -n "$NS" delete pvc fleetops-data --wait=true
    if [ -n "$pv" ] && [ "$DRY" = 0 ]; then kubectl wait --for=delete "pv/$pv" --timeout=5m >/dev/null 2>&1 || say "warning: $pv still present; check the cloud console for a leftover disk"; fi
  fi
  run kubectl -n "$NS" delete secret fleetops-tokens --ignore-not-found
fi
[ "$KEEP_DATA" = 1 ] || run kubectl delete namespace "$NS" --ignore-not-found --wait=false

if [ "$MADE" = 1 ] && [ "$KEEP_CLUSTER" = 0 ]; then
  case "$TARGET" in
    gcp) say "deleting GKE cluster $CLUSTER"; run gcloud container clusters delete "$CLUSTER" --region "$REGION" --project "$PROJECT" --quiet;;
    aws) say "deleting EKS cluster $CLUSTER (about 10 minutes)"; run eksctl delete cluster --name "$CLUSTER" --region "$REGION" --wait;;
    azure) if [ "$CREATED_RG" = 1 ]; then say "deleting resource group $RG (the AKS cluster and everything in it)"; run az group delete -n "$RG" --yes
           else say "deleting AKS cluster $CLUSTER"; run az aks delete -g "$RG" -n "$CLUSTER" --yes; fi;;
  esac
  [ "$DRY" = 1 ] || rm -f "$STATE"
elif [ "$TARGET" != k8s ]; then say "cluster $CLUSTER kept ($( [ "$MADE" = 1 ] && echo '--keep-cluster' || echo 'up.sh did not create it'))"; fi
say "done"
