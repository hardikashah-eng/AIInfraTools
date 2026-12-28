#!/usr/bin/env bash
# The AWS paths of AIInfraTools against AWS Emulator (github.com/aws/aws-emulator): a local program that serves the
# AWS APIs on https://127.0.0.1:9297 with its own credentials, no AWS account and nothing billed.
#
#   tests/aws-emulator/run.sh [--terraform]          (aws-emulator, the AWS CLI and node on PATH)
#
# What it checks, each as a row of the summary:
#   1. the emulator answers, as account 000000000000
#   2. fleetops procure aws-blocks: the read-only command it prints runs, and the emulator accepts its arguments
#      (instance type, count, duration in whole days, start-date window) for H100, H200 and B200
#   3. deploy/cloud/up.sh aws: with no cluster it refuses under --use-existing; with an EKS cluster made in the emulator
#      it finds it and goes on to update-kubeconfig and the chart (--dry-run); update-kubeconfig writes a kubeconfig;
#      down.sh aws --dry-run reads the same cluster
#   4. --terraform: deploy/terraform/aws plans against the emulator, and its VPC and EKS modules apply there. The EKS
#      module reads the cluster's OIDC issuer certificate through the system trust store, so the emulator's CA
#      (~/.aws/emulator/9297/ca.pem) must be trusted there first (the workflow does that)
#
# An operation the emulator doesn't implement yet answers HTTP 501: that row says "emulator gap" and doesn't fail the
# run. Neither does one known fault of the emulator (oidc_fault, below). Anything else that fails is ours. It writes a Markdown table to $GITHUB_STEP_SUMMARY when that is set.
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd); cd "$ROOT" || exit 2
TF=0; [ "${1:-}" = --terraform ] && TF=1
PORT=${AWS_EMULATOR_PORT:-9297}; DIR="$HOME/.aws/emulator/$PORT"; WORK=$(mktemp -d); ROWS="$WORK/rows"; FAILED=0
row() { printf '| %s | %s | %s |\n' "$1" "$2" "$(printf '%s' "$3" | tr '\n|' '  ' | cut -c1-300)" >> "$ROWS"; echo "[$2] $1: $3"; [ "$2" = fail ] && FAILED=1; return 0; }
# Emulator 1.0.1414 and later give a cluster the OIDC issuer https://oidc.127.0.0.1:443/…, a name that can't resolve, so
# the EKS module can't read its certificate (1.0.1407 was fine). True only when that is the one error Terraform reports.
# Until the emulator is fixed, what the module does after that point isn't tested; the row turns to pass by itself.
oidc_fault() {
  [ "$(grep -c 'Error: ' "$1")" = 1 ] && grep -q 'Error: Failed to identify fetch peer certificates' "$1" \
    && tr -s ' \n' ' ' < "$1" | grep -qE 'lookup oidc\.127\.0\.0\.1 [^"]*no such host'   # Terraform wraps its lines
}
# run a check: name, then the command; output kept in $WORK/out
check() {
  local name="$1"; shift
  if "$@" > "$WORK/out" 2>&1; then row "$name" pass "$(tail -c 300 "$WORK/out")"; return 0; fi
  if grep -qiE '501|NotImplemented|not implemented' "$WORK/out"; then row "$name" "emulator gap" "$(tail -c 300 "$WORK/out")"; return 1; fi
  if oidc_fault "$WORK/out"; then row "$name" "emulator gap" "the emulator's OIDC issuer oidc.127.0.0.1 does not resolve; the rest of this step is not tested"; return 1; fi
  row "$name" fail "$(tail -c 400 "$WORK/out")"; return 1
}

# ---- 1. the emulator
if ! curl -fsS --cacert "$DIR/ca.pem" "https://127.0.0.1:$PORT/__admin/health" >/dev/null 2>&1; then
  command -v aws-emulator >/dev/null || { echo "aws-emulator is not installed (see the workflow aws-emulator.yml)"; exit 2; }
  aws-emulator -p "$PORT" > "$WORK/emulator.log" 2>&1 &
  for _ in $(seq 60); do curl -fsS --cacert "$DIR/ca.pem" "https://127.0.0.1:$PORT/__admin/health" >/dev/null 2>&1 && break; sleep 1; done
fi
export AWS_ENDPOINT_URL="https://127.0.0.1:$PORT" AWS_SHARED_CREDENTIALS_FILE="$DIR/emulator_credentials" AWS_CONFIG_FILE="$DIR/config" \
  AWS_CA_BUNDLE="$DIR/ca.pem" AWS_EC2_METADATA_DISABLED=true AWS_DISABLE_HOST_PREFIX_INJECTION=true AWS_REGION=us-east-1 AWS_DEFAULT_REGION=us-east-1 AWS_PAGER=
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE
check "emulator answers (sts get-caller-identity)" aws sts get-caller-identity --output json \
  && { grep -q '000000000000' "$WORK/out" || row "emulator account" fail "expected account 000000000000"; }

# ---- 2. Capacity Blocks: run the command fleetops prints
for spec in "--gpu H100 --gpus 64 --days 7" "--gpu H200 --gpus 16 --days 1" "--gpu B200 --gpus 8 --days 14"; do
  # shellcheck disable=SC2086
  if ! node bin/aiinfra.mjs fleetops procure aws-blocks $spec --json > "$WORK/procure.json" 2> "$WORK/err"; then row "procure aws-blocks $spec" fail "$(cat "$WORK/err")"; continue; fi
  mapfile -t ARGV < <(node -e 'for (const a of JSON.parse(require("fs").readFileSync(process.argv[1])).procure.argv) console.log(a)' "$WORK/procure.json")
  [ "${ARGV[0]}" = aws ] && [ "${ARGV[2]}" = describe-capacity-block-offerings ] || { row "procure aws-blocks $spec" fail "not the describe command: ${ARGV[*]}"; continue; }
  check "procure aws-blocks $spec → ${ARGV[*]:1:2} ${ARGV[4]} ×${ARGV[6]}, ${ARGV[8]} h" "${ARGV[@]}" --output json \
    && { node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1]));if(!Array.isArray(j.CapacityBlockOfferings))process.exit(1)' "$WORK/out" \
         || row "procure aws-blocks $spec: reply" fail "no CapacityBlockOfferings list in the reply"; }
done

# ---- 3. EKS: up.sh and down.sh
CL=aiinfratools-emu
check "up.sh aws --use-existing with no cluster refuses" bash -c "! bash deploy/cloud/up.sh aws --cluster $CL --region us-east-1 --use-existing --dry-run 2>&1 | tee /dev/stderr | grep -q 'update-kubeconfig'"
VPC=$(aws ec2 create-vpc --cidr-block 10.42.0.0/16 --query Vpc.VpcId --output text 2>"$WORK/err") || row "ec2 create-vpc (for the cluster)" fail "$(cat "$WORK/err")"
S1=$(aws ec2 create-subnet --vpc-id "$VPC" --cidr-block 10.42.0.0/20 --availability-zone us-east-1a --query Subnet.SubnetId --output text 2>/dev/null)
S2=$(aws ec2 create-subnet --vpc-id "$VPC" --cidr-block 10.42.16.0/20 --availability-zone us-east-1b --query Subnet.SubnetId --output text 2>/dev/null)
ROLE=$(aws iam create-role --role-name "$CL-cluster" --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"eks.amazonaws.com"},"Action":["sts:AssumeRole","sts:TagSession"]}]}' --query Role.Arn --output text 2>/dev/null)
if check "eks create-cluster in the emulator" aws eks create-cluster --name "$CL" --role-arn "$ROLE" --resources-vpc-config "subnetIds=$S1,$S2" --output json; then
  for _ in $(seq 60); do [ "$(aws eks describe-cluster --name "$CL" --query cluster.status --output text 2>/dev/null)" = ACTIVE ] && break; sleep 2; done
  check "up.sh aws --use-existing finds the cluster and goes on (dry run)" bash -c "bash deploy/cloud/up.sh aws --cluster $CL --region us-east-1 --use-existing --dry-run 2>&1 | tee /dev/stderr | grep -q 'aws eks update-kubeconfig --name $CL'"
  grep -q 'helm' "$WORK/out" || row "up.sh aws dry run reaches the chart" fail "no helm step in: $(tail -c 300 "$WORK/out")"
  check "eks update-kubeconfig writes a kubeconfig" aws eks update-kubeconfig --name "$CL" --region us-east-1 --kubeconfig "$WORK/kubeconfig" \
    && { grep -q "server: https://" "$WORK/kubeconfig" || row "kubeconfig has the cluster endpoint" fail "$(head -c 300 "$WORK/kubeconfig")"; }
  check "down.sh aws reads the same cluster (dry run)" bash -c "bash deploy/cloud/down.sh aws --cluster $CL --dry-run 2>&1 | tee /dev/stderr | grep -q 'update-kubeconfig --name $CL'"
fi

# ---- 4. Terraform
if [ "$TF" = 1 ]; then
  T="$WORK/tf"; cp -r deploy/terraform "$T"; cd "$T/aws" || exit 2
  cat > emulator_override.tf <<TFEOF
provider "aws" {
  region                      = "us-east-1"
  custom_ca_bundle            = "$DIR/ca.pem"
  skip_metadata_api_check     = true
  skip_region_validation      = true
  endpoints {
    ec2 = "$AWS_ENDPOINT_URL"
    eks = "$AWS_ENDPOINT_URL"
    iam = "$AWS_ENDPOINT_URL"
    sts = "$AWS_ENDPOINT_URL"
    kms = "$AWS_ENDPOINT_URL"
    logs = "$AWS_ENDPOINT_URL"
    ssm = "$AWS_ENDPOINT_URL"
  }
}
TFEOF
  check "terraform init" terraform init -input=false -no-color
  check "terraform validate" terraform validate -no-color
  check "terraform plan against the emulator" terraform plan -input=false -no-color -lock=false -out=plan.bin
  check "terraform apply: module.vpc" terraform apply -input=false -no-color -auto-approve -target=module.vpc
  check "terraform apply: module.eks" terraform apply -input=false -no-color -auto-approve -target=module.eks
  cd "$ROOT" || exit 2
fi

{ echo "### AIInfraTools against AWS Emulator"; echo; echo "| Check | Result | Detail |"; echo "| --- | --- | --- |"; cat "$ROWS"; } > "$WORK/summary.md"
[ -n "${GITHUB_STEP_SUMMARY:-}" ] && cat "$WORK/summary.md" >> "$GITHUB_STEP_SUMMARY"
cat "$WORK/summary.md"
exit $FAILED
