# Pilot intake

The questions a maintainer asks before a design-partner pilot, so the first call is about your decision and not
about filling in a form. Fill in a copy privately and send it through the channel agreed on your **Pilot request**
issue ([SUPPORT.md](../../SUPPORT.md#where-to-ask)). Don't put it in a public issue or a pull request. Skip anything
you can't share; "don't know" is a fine answer.

Status: no outside team has run a pilot yet. The pilot plan, data checklist and success metrics that follow this
intake are on the roadmap, not written ([ROADMAP-2027H1.md](../product/ROADMAP-2027H1.md#5-26-weekly-chunks), weeks
15 and 20).

## 1. The decision

| Question | Your answer |
| --- | --- |
| Which offering: Neocloud Fleet Evidence, Hybrid Inference Review, or not sure | |
| The decision the pilot should help make, and who makes it | |
| What you do today to make it, and what is missing | |
| What would make the pilot a success, in your words | |
| Any date the decision is due by | |

The two offerings are described in [the roadmap](../product/ROADMAP-2027H1.md#3-two-offerings-instead-of-seven-tools):
**Neocloud Fleet Evidence** (accept nodes, keep goodput high, show each tenant its SLA, health and usage) and
**Hybrid Inference Review** (what runs where across on-prem, neocloud and API, at what cost per token, within
residency policy).

## 2. The fleet

| Question | Your answer |
| --- | --- |
| Accelerators: vendor, model and count of each | |
| Nodes, and accelerators per node | |
| Interconnect between nodes (InfiniBand, RoCE, Ethernet) and between sites | |
| Sites: on-prem, neocloud, public cloud, managed APIs | |
| Orchestration and versions (Kubernetes, Slurm, VMs) | |
| Serving engines, gateways and versions (vLLM, SGLang, llm-d, Dynamo, KServe, LiteLLM) | |
| Tenants or teams sharing the fleet | |

## 3. Data the pilot could read

Each row names the tool that reads that kind of data, so the pilot can start from what you already collect.

| Data you may have | Read by | Do you have it, and where |
| --- | --- | --- |
| GPU telemetry (DCGM exporter, AMD's device metrics exporter, a cloud's accelerator metrics) | [gpu-health](../../gpu-health/README.md) | |
| Diagnostics and burn-in results from your own jobs (DCGM diag, the ROCm Validation Suite), as JSON lines | [gpu-health](../../gpu-health/README.md) | |
| Serving metrics (vLLM, OpenTelemetry GenAI) and request traces | [fleetops](../../fleetops/README.md), [hybrid-tracing](../../hybrid-tracing/README.md) | |
| Gateway logs and configs (LiteLLM, Envoy AI Gateway) | [inference-ops](../../inference-ops/README.md) | |
| Scheduler accounting, OpenCost, cloud bills | [gpu-ledger](../../gpu-ledger/README.md) | |
| Models, traffic and latency targets to plan for | [inference-sizer](../../inference-sizer/README.md), [fleetscope](../../fleetscope/README.md) | |

## 4. Constraints

| Question | Your answer |
| --- | --- |
| Air-gapped, or allowed to reach the internet | |
| Identity provider for sign-in (Okta, Entra ID, Google, Keycloak, none) | |
| Data residency or data-handling rules | |
| Security review or change control before an install, and how long it takes | |
| May a Helm chart with cluster-wide read access be installed? A privileged DaemonSet? | |
| What, if anything, may leave your environment (none, anonymized exports, aggregates) | |

## 5. Logistics

| Question | Your answer |
| --- | --- |
| Earliest start date | |
| Hours a week your side can give | |
| Roles of the people involved (no names needed here) | |
| How you'd like to be updated (issue, call, email) | |

## What happens next

A maintainer reads the intake, says what the tools can and can't show for your decision today, and proposes a scope
that uses data you already collect. Anything the pilot finds that differs from the published results goes back into
the tools as a test or a fix. Nothing from your fleet is published unless you agree to it.
