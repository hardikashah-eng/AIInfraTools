

<!-- Pitch video (infra cut, 2 min). To replace it, drag the new mp4 into a GitHub comment and paste the user-attachments link below. -->
https://github.com/user-attachments/assets/9fbbd70b-6c2e-4d08-8ed7-64d86a8aed83

# AIInfraTools

**The open-source optimization toolkit for AI infrastructure.**

[Release-specific capabilities and Marketplace preflight](docs/RELEASE-CAPABILITIES.md).

Your AI agents are costing more than they should: **find the waste, identify the fix, validate the impact.**                                                                                                                
Built on top of the tools you already run, not a replacement.

[![What's new in 0.7: a 73-second video](docs/img/video-0.7.0.jpg)](https://github.com/hardikashah-eng/AIInfraTools/releases/download/v0.7.0/aiinfratools-0.7.0.mp4)

**New in 0.8:** ready for a security review and a pilot. Sign in with your identity provider (OIDC), signed images and
binaries, every network call listed and checked against the code, and an installer that scans, plans and preflights
first. ClusterProof contracts and evidence for GPU clusters, node acceptance, one query layer for agents, the Hybrid
Inference Review, and more chips to size ([changes](CHANGELOG.md)).

**Try it in a minute.** You need Node.js 22 or later, and nothing else:

```bash
npx aiinfra-tools suggest --demo                 # the changes worth making, on a sample agent workload
npx aiinfra-tools assess ~/.claude/projects      # your own Claude Code logs: where the tokens and the time go
```

**New: Hybrid Path Doctor.** When a request spills to another site, it shows which attempt cost the user time, where
the request actually ran, and whether the evidence supports a different placement. It reads local, payload-free
evidence and changes nothing. Start with a synthetic incident, then run `hybrid doctor` on your own LiteLLM trace
export ([Path Doctor](hybrid-tracing/docs/PATH-DOCTOR.md) · [two-site pilot plan](hybrid-tracing/docs/ENTERPRISE-PILOT.md)):

```bash
npx aiinfra-tools hybrid demo                    # a failed attempt, an out-of-policy fallback, a withheld placement call
```

[![Intelligence Studio: tiles for findings, GPU faults, slow pools, gateway spend, failed jobs and accelerators, then the top actions ranked by severity, each with its evidence in Infrascry](docs/img/studio-home.png)](https://hardikashah-eng.github.io/AIInfraTools/studio/)

**In your browser:** [Intelligence Studio](https://hardikashah-eng.github.io/AIInfraTools/studio/) (what needs a person in the fleet, where it is, and the evidence; connect your own fleetops live, over a past range, or open a snapshot file: [how](fleetops/docs/STUDIO.md)) ·
[Inference Sizer](https://hardikashah-eng.github.io/AIInfraTools/sizer/) ·
[What fits on my GPUs](https://hardikashah-eng.github.io/AIInfraTools/sizer/#fit) ·
[FleetScope](https://hardikashah-eng.github.io/AIInfraTools/fleetscope/) ·
[Hybrid Path Doctor](https://hardikashah-eng.github.io/AIInfraTools/pathdoctor/#sample) ·
[Infrascry](https://hardikashah-eng.github.io/AIInfraTools/infrascry/) (query live and historical fleet data, or open an offline snapshot; [setup](fleetops/docs/QUERY.md)) ·
[Deploy](https://hardikashah-eng.github.io/AIInfraTools/deploy/) (pick where it runs; get the exact install, values and check commands) ·
**New here?** [Getting started](docs/GETTING-STARTED.md), ten minutes from nothing to the first change worth making on
your own agent logs.

**What it reads:**
- agent logs from Claude Code and Codex, OpenTelemetry GenAI and OpenInference traces, and Langfuse;
- LiteLLM and vLLM, including llm-d's vLLM pods;
- Prometheus, NVIDIA DCGM and AMD's GPU exporter;
- OpenCost, NVSentinel and Kubernetes.

**Where it reports:**
- Grafana, Slack, Lark and Langfuse;
- the Claude Code status line;
- pull requests, through its GitHub Action;
- rollouts through Argo Rollouts, Flagger and KServe.

**Where it runs:**
- one GPU server (`deploy/cloud/up.sh vm`);
- Kubernetes on Google Cloud, AWS, Azure, a neocloud or on-prem;
- a hybrid of those ([deploying](docs/DEPLOY.md)).

Dry run by default, and a person approves every change. Each tool is also an Agent Skill.

**Under the hood:** tools for running GPU fleets. They size LLM inference, simulate capacity on a hybrid fleet, find
why jobs fail or slow down, cap power, deploy on llm-d, and charge back every GPU-hour.

Each tool lives in its own folder with its own README. What has been checked against real data, and what it found:
[docs/RESULTS.md](docs/RESULTS.md).

| Tool | What it is |
| --- | --- |
| [fleetscope](fleetscope/) | Node editor for replaying LLM traffic on a modelled hybrid (on-prem + neocloud) GPU fleet |
| [inference-sizer](inference-sizer/) | How many GPUs, in what layout, serve a model at TTFT/TPOT targets; exports to FleetScope |
| [gpu-health](gpu-health/) | Health checks, utilization and savings for GPU fleets, with suggested fixes that run once approved (by as many people as policy says), and a lint for dashboards and alerts that exporter renames broke |
| [hybrid-tracing](hybrid-tracing/) | One trace view across on-prem and neocloud: shared clock reference (PTP/chrony), collector tiers, and clock-skew correction for traces. Hybrid Path Doctor explains slow or out-of-policy requests across sites from local evidence; trace lint checks exports for semantic-convention gaps, clock order and captured prompts, PII or credentials |
| [gpu-ledger](gpu-ledger/) | GPU billing and waste for any cluster: GPU-hours and cost by org, team, person and use case, split into useful, idle and lost; where to save, with an owner; serving cost per token; FOCUS export. Runs on its own against Kubernetes, DCGM, vLLM, Slurm, OpenCost or CSV |
| [harness-ledger](harness-ledger/) | Where agent harnesses waste model resources, across harnesses: reads Claude Code and Codex logs, OpenTelemetry GenAI and OpenInference spans and Langfuse exports into one record per model call, then finds cache misses, bloated and repeated tool output, retry loops and unused tools, in tokens, dollars and (with vLLM traces) GPU time; cost per resolved task, fixes ranked by what they save per resolved task, and where self-hosting an open model beats the API. Keeps counts only, never prompt or tool text |
| [inference-ops](inference-ops/) | `aiinfra inference`: speculative decoding, KV cache tiers, LoRA placement, hybrid spillover, data residency, cold starts, MIG packing, carbon-aware batch, failure domains, provider exit readiness, config drift and engine upgrade preflights (vLLM, SGLang, NVIDIA Dynamo, CUDA/driver), for fleets that span on-prem, neoclouds and APIs; and governance: a policy gate with SARIF, gateway key audits, an AI bill of materials (CycloneDX, OSV advisories) and signed evidence packs mapped to control frameworks |
| [fleetops](fleetops/) | The shared data layer under the tools: one store of device telemetry, inventory, jobs, serving metrics and changes, with adapters for exporters, Kubernetes (pods, events and DRA), llm-d flow control, NVSentinel, Slurm, change feeds and public traces. One GPU resolves across them by UUID and PCI address (`fleetops impact`). On top of it: root-cause analysis, incidents, and a live agent and dashboard that mitigate training and inference issues in real time within approval guardrails. One query layer over all of it (`aiinfra query`): a typed catalog of what the store holds, saved questions, and FOLLOW from a fault to the pod and GPUs it hit, for people and agents (MCP `fleet_query`) |

Where this is going, from four utilities to one Observe → Diagnose → Simulate → Approve → Optimize → Verify loop: [ROADMAP.md](ROADMAP.md).

## Install

Node.js 22+ and nothing else:

```bash
npx aiinfra-tools demo                                    # the whole loop on a real week of a GPU cluster
npx aiinfra-tools --help                                  # every tool, one entry point
npx aiinfra-tools sizer --model llama33-70b --gpu H100    # or: npm i -g aiinfra-tools, then `aiinfra sizer …`
```

Every command takes `--json`; the output of the ones agents rely on is described by [JSON Schemas](schemas/README.md). Or open the repository in a Codespace ([.devcontainer](.devcontainer/devcontainer.json)): `aiinfra` is ready on the path. The package also installs each tool's own command (`fleetops`, `gpu-health`, `gpu-ledger`, `harness-ledger`, `inference-sizer`,
`fleetscope`, `fix-skew`). Or clone the repository and run any tool from its folder.

**Single-file binaries** (no Node.js needed) for Linux x64 and Arm64, macOS on Apple silicon, and Windows x64 are
attached to each release after 0.7.0. Download one, check it against `SHA256SUMS` (signed with cosign: see
[Verify a download](docs/BINARIES.md#verify-a-download)), then `chmod +x` it and run it. They are not signed for the
operating system: on macOS run `xattr -d com.apple.quarantine` on the file first; on Windows choose **More info → Run
anyway** in SmartScreen. On first run each extracts about 7 MB to a cache folder. See [docs/BINARIES.md](docs/BINARIES.md).

## Deploy the services

fleetops, Grafana and the FleetScope and Inference Sizer pages, on Google Cloud, AWS, Azure, a neocloud's Kubernetes,
on-prem or a single GPU server, in one command; hybrid fleets send every site's GPU metrics to one hub. A node agent on
every GPU node sends the kernel log, GPU inventory and NIC counters, and fleetops reads the cluster's pods and events,
so a fault is traced to the GPU and the job in one view. Terraform too.
See [docs/DEPLOY.md](docs/DEPLOY.md).

```bash
npx aiinfra-tools scan                                                            # what's here, and which install fits
npx aiinfra-tools plan                                                            # what up would do here: steps, permissions, billing, undo
npx aiinfra-tools up                                                              # picks Kubernetes or Docker here
npx aiinfra-tools doctor                                                          # is every signal arriving?
npx aiinfra-tools preflight --namespace ai                                        # before up k8s: can this cluster take it, per GPU vendor
npx aiinfra-tools airgap --registry registry.corp.example/aiinfra --out airgap/   # air-gapped: mirror script, values, security sheet
npx aiinfra-tools kube-preflight --file kube-apiserver.yaml --file jobs.yaml --target 1.38  # before Kubernetes 1.38: removed gates and APIs, strict IPs, dropped gangs
deploy/cloud/up.sh gcp | aws | azure | k8s | vm                                   # a hub
deploy/cloud/up.sh k8s --site onprem-sd --hub https://fleetops.example.com          # a site joining it
```

[![Open in Cloud Shell](https://gstatic.com/cloudssh/images/open-btn.svg)](https://shell.cloud.google.com/cloudshell/editor?cloudshell_git_repo=https%3A%2F%2Fgithub.com%2Fhardikashah-eng%2FAIInfraTools&cloudshell_tutorial=deploy%2Fcloud%2FTUTORIAL-gcp.md&shellonly=true)

## The loop in one command

`aiinfra demo` runs Observe → Diagnose → Simulate → Approve → Optimize → Verify on one real week of the Microsoft
Philly GPU cluster (552 machines, 23,000 jobs), which ships with the repository. It finds the week's failure spikes
and pins most of them on one team's jobs, flags ten flaky nodes, plans a fix worth about $6,900 a week, and stops for
you to approve it. Then `aiinfra demo --continue DIR` rolls it out (dry run) and checks the flaky nodes on the second
half of the week, which they fail at 3.3× the expected rate. It prints every command, so you can repeat each step on
your own data.

## One page: plan → verify → account

`aiinfra report --store DIR --model M --gpu G --harness PATH` puts the loop on one page, from what the tools already
keep: the Inference Sizer's GPU count before and after the store's measured calibration, the last shadow verdict with
prediction against measurement, each canary's share and any step waiting for a person's approval, and what an agent
workload costs per resolved task at the API and self-hosted (with tokens per megawatt). `--format md` writes Markdown,
`--json` the [schema'd](schemas/aiinfra.report.schema.json) record; `aiinfra report --demo` runs it on demo data. It
only reads.

## Use with LLMs (skills)

Each tool is also packaged as an [Agent Skill](https://agentskills.io/specification) in [skills/](skills/). A skill tells a model when to use the tool, what to ask the user, which command to run and how to read the JSON it returns. A model can then answer questions like "how many H200s for Llama 70B at 25 ms TPOT?", "what if the cloud link drops to 25 Gbps?", "why do our cross-site traces look out of order?" "which GPUs should we pull before they fail?" or "why did half the training jobs fail last night?" by running the tools itself.

| Skill | Wraps |
| --- | --- |
| [inference-sizer](skills/inference-sizer/SKILL.md) | GPU count, layout and cost for TTFT/TPOT targets; compares GPUs |
| [fleetscope](skills/fleetscope/SKILL.md) | Stress suite, plain-English what-ifs and scenario diffs on a hybrid fleet |
| [hybrid-tracing](skills/hybrid-tracing/SKILL.md) | Clock-skew correction for traces, clock checks, and collector, chrony and PTP configs |
| [hybrid-path-doctor](skills/hybrid-path-doctor/SKILL.md) | Why a cross-site inference request was slow or out of policy: which attempt cost first-content time, where it ran, quota and residency findings, KV placement evidence; LiteLLM trace preflight |
| [gpu-health](skills/gpu-health/SKILL.md) | Health, efficiency and savings analysis, with an approval queue the model may not approve on its own |
| [gpu-ledger](skills/gpu-ledger/SKILL.md) | Chargeback and showback, useful vs idle vs lost GPU-hours per team and person, ranked savings, cost per million tokens, FOCUS export |
| [harness-ledger](skills/harness-ledger/SKILL.md) | Where Claude Code, Codex and OTel- or Langfuse-traced agents waste tokens and money, by cause, harness, tool and session, with fixes; GPU time for self-hosted models |
| [fleetops](skills/fleetops/SKILL.md) | Root-cause analysis of job failures, latency and training slowdowns; a live agent that mitigates within approval guardrails, with a live dashboard; incidents, postmortems, accuracy backtests and game days; installers |
| [fleet-query](skills/fleet-query/SKILL.md) | One read-only query layer over the fleet store: what it holds, twelve saved questions, any query as text or a JSON tree, FOLLOW from a GPU fault to the pod, GPUs, node or pool at that moment |

**MCP.** Every tool is also reachable over MCP, as a typed tool or through `run_command`, for Claude Desktop, Cursor and any other MCP client:
`claude mcp add aiinfra -- npx -y aiinfra-tools mcp`. It only reads, simulates and plans. See [mcp/README.md](mcp/README.md).

**Claude Code.** The repo is a plugin marketplace:

```
/plugin marketplace add hardikashah-eng/AIInfraTools
/plugin install aiinfra-tools@aiinfra-tools
```

On Claude Code 2.1.275 or later, this one step does both: `/plugin install aiinfra-tools --marketplace hardikashah-eng/AIInfraTools`.

**Claude apps.** Run `node scripts/build-skills.mjs --zip dist/skills`, or download the `skills` artifact from the Skills CI run. Then upload a zip as a custom skill in Claude's settings. Each zip is self-contained.

**Other agents.** Any agent that reads Agent Skills can use the skill folders as they are: copy them into its skills directory. For an agent without skill support, every command the skills use takes `--json` and returns one JSON object, so you can wrap each one as a function tool.

All skills need Node.js 22+ and nothing else.

**Changing a tool.** The skill folders carry copies of the tools' code (`scripts/`), docs (`references/`) and examples (`assets/`), so each folder works on its own. After editing a tool, run `node scripts/build-skills.mjs`. CI fails while the copies are out of date. `node --test scripts/test-skills.mjs` runs each skill's documented commands from an isolated copy.

## Optimize across the stack

`aiinfra assess traces/` reads agent logs or traces once and gives four things:

- the workload's classes (critical, realtime, agentic, reasoning, batch), with input:output token ratios and what bounds
  each;
- why the prefix cache misses: which part of the prompt breaks it, and the engine's own hit rate against what the traces
  could reuse;
- for each goal, every change across prompt, cache, harness, context, agent, model, model options, serving, GPU and
  scheduling that moves it;
- the best combinations of those changes.

`aiinfra advise --goal ttft --apply …` dry-runs a combination and gates it in CI with `--fail-if`; the repository is
also a GitHub Action. `aiinfra quality` replays real tasks on both endpoints and blocks a drop in success rate. See
[docs/OPTIMIZE.md](docs/OPTIMIZE.md).

`aiinfra suggest` raises those changes where people already look, once each, and remembers what was accepted,
dismissed or snoozed. The places are:

- Claude Code, through a hook and a status line;
- pull requests, with a prompt lint and one comment kept up to date;
- the LiteLLM gateway, live, per request;
- a Grafana panel;
- Slack and Lark/Feishu cards;
- comments on Langfuse sessions;
- beside the answer in the Inference Sizer and FleetScope pages.

It reads your own logs, public agent trajectories (SWE-agent, OpenHands) and Mooncake serving traces. See
[docs/SUGGEST.md](docs/SUGGEST.md).

## Workload Intelligence

FleetOps now includes a [workload profiler](fleetops/docs/WORKLOADS.md) with six synthetic application profiles (coding agents, chat, report generation, RAG search, deep research and autocomplete). It can inspect existing request logs or FleetOps request records, report workload fingerprints and export privacy-conscious session replay CSVs compatible with FleetScope.

```bash
node fleetops/tools/workload-profile.mjs list
node fleetops/tools/workload-profile.mjs synth --type coding-agent --sessions 100 --out agent.csv
node fleetops/tools/workload-profile.mjs inspect --input gateway.jsonl --type coding-agent --out profile.json --csv replay.csv
```

## License

[Apache License 2.0](LICENSE). Test data from other projects keeps its own license; see [NOTICE](NOTICE).
To report a security problem, see [SECURITY.md](SECURITY.md); to contribute, [CONTRIBUTING.md](CONTRIBUTING.md).


### Public data validation

[`validation/public`](validation/public/README.md) runs every tool end to end on public traces and logs: Azure LLM, BurstGPT, Mooncake, AcmeTrace, MLPerf v5.0 and the Philly cluster. It checks each outcome against what the data is known to contain, weekly in CI and on demand (`node validation/public/validate.mjs`).

### Private GPU validation

Run the [Lambda private qualification lab](validation/lambda/README.md) on a disposable GPU VM: a plan-only default, real vLLM load sweep, mixed synthetic traffic, and an optional three-node shadow test. No cloud instances are provisioned automatically. Results distinguish measured behavior, failed predictions and outstanding validation.


### Enterprise economics and GPU reliability

The experimental [enterprise reports](docs/ENTERPRISE-ECONOMICS.md) consolidate GPU and API costs with successful outcomes and invoice reconciliation, and screen historical GPU telemetry for persistent thermal/ECC anomalies, device-correlated NCCL incidents and memory pressure. Read-only, with explicit coverage and attribution limits.
