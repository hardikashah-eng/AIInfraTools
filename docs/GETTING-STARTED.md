# Getting started

Ten minutes from nothing to the first change worth making on your own agent logs, and from there to the
service stack on your clouds, neoclouds and on-prem clusters. All you need is Node.js 22 or later
(`node --version`). Nothing to install: `npx` fetches the tools the first time.

Pick the path that fits what you came for:

- **I run agents** (Claude Code, Codex, an agent in production): steps 1–4.
- **I size or run GPU fleets:** step 5.
- **I want dashboards and live GPU data from my clusters** (a cloud, a neocloud, on-prem, a lab server, or all of them
  at once): step 6.
- **I want an agent to use the tools:** step 7.

**No Node.js?** Each release after 0.7.0 has a single-file `aiinfra` for Linux (x64, Arm64), macOS (Apple silicon)
and Windows (x64). In the commands below, use it in place of `npx aiinfra-tools`:

```bash
curl -fLO https://github.com/hardikashah-eng/AIInfraTools/releases/latest/download/aiinfra-linux-x64
curl -fLO https://github.com/hardikashah-eng/AIInfraTools/releases/latest/download/SHA256SUMS
sha256sum --ignore-missing -c SHA256SUMS && chmod +x aiinfra-linux-x64 && ./aiinfra-linux-x64 suggest --demo --no-state
```

The binaries are signed with cosign ([Verify a download](BINARIES.md#verify-a-download)) but not for the operating
system. On macOS, run `xattr -d com.apple.quarantine` on the file once. On Windows, SmartScreen asks
the first time: choose **More info → Run anyway**. The first run extracts about 7 MB to
`~/.cache/aiinfra-tools`, `~/Library/Caches/aiinfra-tools` or `%LOCALAPPDATA%\aiinfra-tools` (set `AIINFRA_HOME` to
change it). See [BINARIES.md](BINARIES.md).

## 1. See it work (1 minute)

```
npx aiinfra-tools suggest --demo --no-state
```

On a synthetic mix of five agent workloads, this prints the changes worth making. Each comes with:

- what it moves (cost, TTFT) and by how much;
- its risk;
- whether the number is **counted from your traces** or **modelled**;
- the command that dry-runs it.

`npx aiinfra-tools assess --demo` gives the full report behind it:

- the workload classes and their input:output token ratios;
- why the prompt cache misses;
- every change that moves TTFT or cost.

## 2. Run it on your own logs (3 minutes)

Claude Code keeps each session on your machine. `--since 7d` reads the last week:

| Shell | Command |
|---|---|
| macOS, Linux | `npx aiinfra-tools suggest ~/.claude/projects --since 7d` |
| Windows, Command Prompt | `npx aiinfra-tools suggest "%USERPROFILE%\.claude\projects" --since 7d` |
| Windows, PowerShell | `npx aiinfra-tools suggest "$env:USERPROFILE\.claude\projects" --since 7d` |

The tools expand `~` themselves, so `~/.claude/projects` also works on Windows. Other sources work the same way:

- **Codex:** `~/.codex/sessions`.
- **Langfuse:** a JSON export.
- **OpenTelemetry:** GenAI or OpenInference spans.
- **Public agent runs:** SWE-agent or OpenHands trajectories in JSON lines.

What you'll see, on one session of a Claude Code transcript:

```
• [3f7d0f6616] Cap tool results at ~1,500 tokens (summarize or paginate the rest)
    cost per month -24% on your recorded calls; saves about $20 a month  · harness · risk quality · counted from your traces
    dry run: aiinfra advise ~/.claude/projects --goal cost --apply tool-output-cap   ·   aiinfra suggest accept|dismiss|snooze 3f7d0f6616
• [fa7067c77c] Keep the prompt prefix byte-identical within a session (static first, dynamic last)
    cost per month -15% on your recorded calls; saves about $12 a month  · prompt · risk none · counted from your traces
    most affected: claude-code/demo-cc-1
```

Reading it:

- **"counted from your traces"** means the effect is arithmetic on your recorded calls: fewer tokens re-sent, priced at
  list prices.
- **"risk quality"** means the change can alter answers. Check it with the quality gate (`aiinfra quality`) before
  rollout.
- **Each suggestion is raised once.** A second run shows only what is new. `aiinfra suggest list` shows everything,
  and `accept`, `dismiss` or `snooze ID --for 2w` records what you decided.

Only token counts, tool names and hashes are read, never your prompts or code, and nothing leaves your machine.

## 3. Dry-run a change (1 minute)

Copy the `dry run:` command from a suggestion. You can combine changes:

```
npx aiinfra-tools advise ~/.claude/projects --goal cost --apply prompt-layout,tool-output-cap
```

```
Dry run of prompt-layout + tool-output-cap:
  cost              $81.94 → $56.84     -31%
  cacheHit             88% → 91%        +3.9%
  How to make each change:
    prompt-layout: harness: move timestamps, ids and per-call values to the end of the latest message; send tools in a fixed order …
```

`--goal` can be `ttft`, `tpot`, `e2e`, `cost`, `gpus` or `throughput`. Leave out `--apply` to see every change that
moves the goal and the best combinations. Self-hosted, add `--model deepseek-v3 --gpu H200 --gpus 64`: serving,
precision, speculative decoding, routing, GPU and scheduling changes join the menu.

## 4. Keep it on (5 minutes)

Pick the places your team already looks:

- **Claude Code.** Install the tools once, so the hook's path stays put (npx's cache can be cleared), then print the
  settings and paste them into `~/.claude/settings.json`:
  ```
  npm install -g aiinfra-tools
  aiinfra claude-code-hook --print-settings
  ```
  - Each new session tells you what the last one wasted.
  - Within a session, it warns once when a cache miss re-sends a large context.
  - A status line shows `cache 88% · re-sent 145k · ~$0.60 avoidable`.
- **Pull requests.** Add the Action to catch prompt templates that will miss the cache before they merge:
  ```yaml
  # .github/workflows/prompts.yml
  on: pull_request
  permissions: { contents: read, pull-requests: write }
  jobs:
    prompts:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v5
        - uses: hardikashah-eng/AIInfraTools@v0.8.1
          with: { command: prompt-lint, args: prompts/ --fail, comment: 'true' }
  ```
- **A weekly digest:**
  ```
  aiinfra suggest traces/ --since 7d --slack "$SLACK_WEBHOOK_URL" --live
  ```
  Use `--lark` for Lark/Feishu, `--langfuse` to comment on sessions, or `--store` for the Grafana panel.

[SUGGEST.md](SUGGEST.md) covers every place suggestions can show up, including the LiteLLM gateway.

## 5. Size and simulate GPU fleets

```
npx aiinfra-tools sizer --model llama33-70b --gpu H100
npx aiinfra-tools sizer --model deepseek-v3 --compare B200,H200,MI355X
npx aiinfra-tools demo
```

- **The first two** give the GPU count, layout, TTFT/TPOT and cost for a model at your targets. `sizer --list` shows
  every model and GPU id.
- **`demo`** runs the whole loop on a real week of a GPU cluster: observe, diagnose, simulate, a person approves,
  optimize, verify. It takes a few seconds.

Both run in the browser too:

- the [Inference Sizer](https://hardikashah-eng.github.io/AIInfraTools/sizer/) shows "What would change this" beside its answer;
- [FleetScope](https://hardikashah-eng.github.io/AIInfraTools/fleetscope/) replays traffic on a hybrid fleet and offers one-click what-ifs from its first bottleneck.

## 6. Deploy the service stack: cloud, neocloud, on-prem, hybrid or your laptop

Everything above runs from your laptop with nothing deployed. Deploy the service stack when you want it running all the
time: GPU metrics collected from your clusters, a Grafana dashboard, the pages on your own network, and a store that
`suggest --store`, FleetScope and the root-cause tools read. It is one Helm chart (or Docker Compose on a single
machine). It needs no GPUs of its own, and one script picks the target:

| Where | Run | What you get |
| --- | --- | --- |
| **Google Cloud** | `deploy/cloud/up.sh gcp` | a GKE Autopilot cluster (made if missing), then the stack |
| **AWS** | `deploy/cloud/up.sh aws` | an EKS Auto Mode cluster (made if missing), then the stack |
| **Azure** | `deploy/cloud/up.sh azure` | a one-node AKS cluster (made if missing), then the stack |
| **A neocloud** (CoreWeave, Nebius, Lambda, Crusoe…) **or on-prem Kubernetes** (k3s, OpenShift, any cluster) | `deploy/cloud/up.sh k8s` | the stack, in the cluster `kubectl` points at |
| **One GPU server or VM**, no Kubernetes | `deploy/cloud/up.sh vm` | fleetops and Grafana with Docker Compose |
| **Your laptop**, to try it | `deploy/cloud/up.sh vm` (Docker), or `up.sh k8s` on kind, k3d or Docker Desktop's Kubernetes | the same stack, locally |
| **Hybrid**: several of the above | a hub, then `--site … --hub …` on each other site | one view of every site (below) |

### Quickest: a cloud's browser shell

The cloud's own shell is already signed in, so there's nothing to install:

- **Google Cloud:** use the **Open in Cloud Shell** button in [DEPLOY.md](DEPLOY.md#one-command). It clones the
  repository and walks you through the deploy.
- **Azure** ([Cloud Shell](https://shell.azure.com/bash)) or **AWS**
  ([CloudShell](https://console.aws.amazon.com/cloudshell/home)): paste

  ```bash
  git clone https://github.com/hardikashah-eng/AIInfraTools && cd AIInfraTools && deploy/cloud/up.sh azure   # or aws
  ```

Add `--dry-run` first to see every command it would run without changing anything.

### A neocloud or on-prem cluster

```bash
kubectl get nodes                      # with the kubeconfig from the provider's console or your admin
git clone https://github.com/hardikashah-eng/AIInfraTools && cd AIInfraTools
deploy/cloud/up.sh k8s --site onprem-sd
```

Two things differ from cluster to cluster:

- **Storage.** The store uses the cluster's default StorageClass. Name another with a values file and `--values`.
- **Load balancers.** Without a load balancer (on-prem without MetalLB, for example), keep the default
  `--expose private` and use `kubectl port-forward`, or add an Ingress.

[DEPLOY.md](DEPLOY.md#neoclouds-and-on-prem) has both.

### One GPU server, or your laptop

```bash
git clone https://github.com/hardikashah-eng/AIInfraTools && cd AIInfraTools
deploy/cloud/up.sh vm
```

This needs Docker. It prints the URLs for:
- fleetops;
- Grafana (`http://localhost:3000`), with the admin password;
- the pages (`http://localhost:8080/sizer/` and `/fleetscope/`).

On a GPU server running dcgm-exporter on port 9400, fleetops takes the next free port and says which. It also starts
a collector that sends this machine's GPU metrics to fleetops. If no GPU exporter is running, it prints the command
that starts NVIDIA's.

To confirm everything works and data is flowing, run:

```bash
deploy/cloud/check.sh vm
```

It prints one PASS, FAIL or WARN line per check.

To try the Kubernetes path locally, you need `kubectl` and `helm`. Create a cluster with `kind create cluster` (or
k3d, or turn on Docker Desktop's Kubernetes), then run `deploy/cloud/up.sh k8s`. This is how CI tests the chart.

### Hybrid: one hub, many sites

Pick one place as the **hub**. It holds the store, Grafana and the pages. Every other site runs only a small
collector that sends its GPU metrics to the hub over **outbound** HTTPS, so nothing has to connect into a site. Each
record is tagged with its site, so Grafana, FleetScope and the root-cause tools can tell sites apart.

```bash
# 1. the hub: any target; internal = a load balancer on the private network (sites on a VPN or interconnect)
deploy/cloud/up.sh gcp --expose internal          # prints the hub URL

# 2. the collector token (it can send data, not read it)
kubectl -n aiinfratools get secret fleetops-tokens -o jsonpath='{.data.collector}' | base64 -d

# 3. each other site
export AIINFRATOOLS_HUB_TOKEN=fo_…                                                # keeps it out of shell history
deploy/cloud/up.sh k8s --site onprem-sd       --hub https://fleetops.example.com  # an on-prem or neocloud cluster
deploy/cloud/up.sh k8s --site coreweave-east  --hub https://fleetops.example.com
deploy/cloud/up.sh vm  --site lab-1           --hub https://fleetops.example.com  # a single GPU server
```

For sites that reach the hub over the internet, put TLS in front of it (an Ingress). If the hub is unreachable, a
site keeps what it couldn't send and resends it when the hub is back.

### Open it, and take it down

When `up.sh` finishes, it prints how to open everything:

- **Grafana:** `kubectl -n aiinfratools port-forward svc/grafana 3000:3000`, then <http://localhost:3000>.
  The command for the admin password is printed with it.
- **The pages:** `kubectl -n aiinfratools port-forward svc/web 8080:80`, then <http://localhost:8080>.

`deploy/cloud/down.sh <target>` removes it. It deletes the store's disk first, so nothing keeps billing, then the
cluster if `up.sh` made it. `--keep-data` keeps the disk; `--keep-cluster` keeps the cluster.

Notes:

- **Windows:** run `up.sh` from a cloud shell, WSL or Git Bash; it is a bash script.
- **Infrastructure as code:** use the Terraform roots for GCP, AWS, Azure or an existing cluster
  ([DEPLOY.md](DEPLOY.md#terraform)). A hybrid fleet is one `terraform apply` per site.
- **Air-gapped and sovereign installs:** mirror the four images and point the chart at your registry
  ([DEPLOY.md](DEPLOY.md#images)).

## 7. Let an agent use them

```
claude mcp add aiinfra -- npx -y aiinfra-tools mcp
```

This gives Claude (or any MCP client) 23 tools, including `workload_assess`, `optimize_metric` and
`list_suggestions`. None of them can change infrastructure, approve anything or send live traffic: those stay
commands a person runs.

## When something looks off

| You see | Why | Do |
|---|---|---|
| `ENOENT … ~\.claude\projects` (Windows) | A version before 0.5.0, where the tools didn't expand `~` themselves | Use `%USERPROFILE%` or `$env:USERPROFILE` as above, or upgrade |
| `note: no example price for <model>` | A model newer than the price list (it's refreshed weekly) | Costs show in relative units; the shares are still right. Add `--prices prices.json` for dollars |
| `no suggestions … nothing moves a goal by 5%` | Your workload is already in good shape, or the effects are small | `--min-gain 0.02` shows smaller wins; `aiinfra assess` shows everything |
| `these calls carry no timings` | Claude Code transcripts don't record time to first token | Cost advice still applies. For TTFT, use OpenTelemetry or Langfuse traces, which record it |
| `harness-ledger: no model calls found` | The folder has no logs in a format the tools read, or none in the `--since` window | Check the path; drop `--since`; `aiinfra harness-ledger import FILE` prints the calls it reads from one file |

## Next

- [OPTIMIZE.md](OPTIMIZE.md): the cross-layer optimizer, dry runs and CI gates.
- [SUGGEST.md](SUGGEST.md): suggestions in Claude Code, PRs, the gateway, Grafana, chat and Langfuse.
- [DEPLOY.md](DEPLOY.md): every deployment option, the chart's values, security and what CI checks.
- [harness-ledger](../harness-ledger/README.md), [Inference Sizer](../inference-sizer/README.md),
  [FleetScope](../fleetscope/README.md) and [fleetops](../fleetops/README.md): each tool in depth.
