# Shared by up.sh and down.sh. Sourced, not run.
# shellcheck shell=bash
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck disable=SC2034  # used by up.sh
CHART="$ROOT/deploy/helm/aiinfratools"
STATE_DIR="${AIINFRATOOLS_STATE:-$HOME/.aiinfratools}"
DRY=0
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
# run CMD…: print it, and run it unless --dry-run
run() { printf '  $ %s\n' "$*"; [ "$DRY" = 1 ] || "$@"; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required${2:+: $2}"; }
dns_label() { [[ "$1" =~ ^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$ ]] || die "$2 must be lowercase letters, digits and - (up to 40)"; }
site_name() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9._-' '-' | sed 's/^[^a-z0-9]*//' | cut -c1-63; }
# where the single-machine stack keeps its tokens and .env (install-docker.sh decides the same way): the repository's
# fleetops/deploy/compose in a clone, ~/.aiinfratools/compose from the npm package (npm's cache can be cleared)
compose_dir() {
  if [ -n "${AIINFRATOOLS_COMPOSE_DIR:-}" ]; then printf '%s' "$AIINFRATOOLS_COMPOSE_DIR"
  elif [ -f "$ROOT/deploy/web/Dockerfile" ]; then printf '%s' "$ROOT/fleetops/deploy/compose"
  else printf '%s' "$STATE_DIR/compose"; fi
}
# clone_image_tag: the published images that match a clone's code. The chart's appVersion names the last release, and main
# is ahead of it: its chart runs commands that release's image doesn't have. Prints nothing (use the chart's release) in
# the npm package, a source archive or a checkout of the release's own tag; sha-<commit> for a commit on origin/main
# (images.yml pushes one for each); main for any other commit (a branch or local work, whose images nobody published).
# A commit the workflows push to main themselves (skills-sync.yml) starts no workflow, so it has no images: its parent's
# are used, the same code apart from the skills' copies. The parent is read from the commit itself, so a clone of depth 1
# has it too.
clone_image_tag() {
  [ -e "$ROOT/.git" ] && [ -f "$ROOT/deploy/web/Dockerfile" ] || return 0
  local v c p
  v=$(sed -n 's/^appVersion: *"*\([^"]*\)"*$/\1/p' "$CHART/Chart.yaml")
  if c=$(git -C "$ROOT" rev-parse HEAD 2>/dev/null); then
    ! git -C "$ROOT" tag --points-at HEAD 2>/dev/null | grep -xF "v$v" >/dev/null || return 0
    if git -C "$ROOT" merge-base --is-ancestor HEAD refs/remotes/origin/main 2>/dev/null; then
      while p=$(git -C "$ROOT" cat-file commit "$c" 2>/dev/null | sed -n '1,/^$/{s/^parent //p; s/^committer github-actions\[bot\] .*/bot/p;}') \
        && [[ "$p" =~ ^([0-9a-f]+)$'\n'bot$ ]]; do c=${BASH_REMATCH[1]}; done
      printf 'sha-%s' "${c:0:7}"; return 0
    fi
  fi
  printf main
}
state_file() { printf '%s/%s-%s' "$STATE_DIR" "$1" "$2"; }
arch() { case "$(uname -m)" in x86_64|amd64) echo amd64;; aarch64|arm64) echo arm64;; *) die "unsupported CPU $(uname -m)";; esac; }

# helm, installed for this user when missing (Cloud Shell on Google and Azure has it; AWS CloudShell does not)
ensure_helm() {
  command -v helm >/dev/null 2>&1 && return
  [ "$DRY" = 1 ] && { say "would install helm to ~/.local/bin"; return; }
  local v=v3.16.4 a os t; a=$(arch); os=$(uname -s | tr '[:upper:]' '[:lower:]'); t=$(mktemp -d)
  say "installing helm $v to ~/.local/bin (checksum verified)"
  curl -fsSL "https://get.helm.sh/helm-$v-$os-$a.tar.gz" -o "$t/h.tgz"
  curl -fsSL "https://get.helm.sh/helm-$v-$os-$a.tar.gz.sha256sum" -o "$t/h.sha"
  (cd "$t" && [ "$(cut -d' ' -f1 h.sha)" = "$( (sha256sum h.tgz 2>/dev/null || shasum -a 256 h.tgz) | cut -d' ' -f1)" ]) || die "helm checksum mismatch"
  tar -xzf "$t/h.tgz" -C "$t" && mkdir -p "$HOME/.local/bin" && install -m 0755 "$t/$os-$a/helm" "$HOME/.local/bin/helm"
  rm -rf "$t"; export PATH="$HOME/.local/bin:$PATH"
}

# eksctl, installed for this user when missing (AWS CloudShell does not include it)
ensure_eksctl() {
  command -v eksctl >/dev/null 2>&1 && return
  [ "$DRY" = 1 ] && { say "would install eksctl to ~/.local/bin"; return; }
  local a t f; a=$(arch); t=$(mktemp -d); f="eksctl_$(uname -s)_$a.tar.gz"
  say "installing eksctl to ~/.local/bin (checksum verified)"
  curl -fsSL "https://github.com/eksctl-io/eksctl/releases/latest/download/$f" -o "$t/$f"
  curl -fsSL "https://github.com/eksctl-io/eksctl/releases/latest/download/eksctl_checksums.txt" -o "$t/sums"
  (cd "$t" && grep " $f\$" sums | (sha256sum -c - 2>/dev/null || shasum -a 256 -c -)) >/dev/null || die "eksctl checksum mismatch"
  tar -xzf "$t/$f" -C "$t" && mkdir -p "$HOME/.local/bin" && install -m 0755 "$t/eksctl" "$HOME/.local/bin/eksctl"
  rm -rf "$t"; export PATH="$HOME/.local/bin:$PATH"
}
