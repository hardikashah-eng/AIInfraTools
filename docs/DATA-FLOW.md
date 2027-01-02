# Where data goes: data flow, network calls and secrets

A security reviewer asks one question first: what leaves this machine, and when? This page answers it for everything
in the `aiinfra-tools` npm package, the same files the container images and the Helm chart run. The table of network
calls below is checked against the code on every pull request (`tests/egress.test.mjs`): a new call, a removed call,
or a guard the table claims and the code lacks fails CI.

This is the data-flow part of the security whitepaper (backlog item AIT-13). Roles and sign-in are not covered yet:
see [What this page doesn't cover yet](#what-this-page-doesnt-cover-yet).

## The short answer

- **Nothing leaves by default.** The services (`fleetops serve`, `gpu-health serve`, the hybrid-tracing collector)
  listen for data and answer reads. They call out only to places you configure: your Prometheus, your paging or chat
  webhook, your model endpoint, your OTLP backend.
- **No telemetry, no update checks, no licence calls.** Nothing in the package reports usage anywhere.
- **Fixed public hosts appear only in commands you run on purpose**, never in a running service:
  - downloading public datasets (`fleetops/tools/fetch-public-data.sh`, FleetScope's TraceLab replay);
  - re-running a published validation (InferenceX, SWE-bench);
  - installing helm or eksctl for a cloud test deploy, or cloning the repository with `install.sh`.

  Each is listed below with its host.
- **On a cluster with no internet**, set `fleetops.egressAllow` (the chart default is `*.svc.cluster.local`) or run
  `fleetops serve --on-prem`. `aiinfra airgap` writes the mirror plan and the cluster-level security sheet (images,
  ports, ClusterRoles).

## How data moves

```mermaid
flowchart LR
  subgraph yours[Your network]
    EXP[GPU exporters<br/>DCGM, AMD, Gaudi, SambaNova] -->|scrape or push| FO[fleetops serve]
    PROM[Prometheus] -->|pull, guards| FO
    OTEL[OTel collector] -->|OTLP| FO
    NA[node-agent.sh / fleetops send] -->|bundle| FO
    FO -->|query API, Studio, Infrascry| PEOPLE[People and agents<br/>with tokens]
    FO -.->|only if set: paging, webhooks| PAGE[PagerDuty, Opsgenie,<br/>Slack, Lark]
    FO -.->|only if set: Ask fallback| LLM[Model endpoint]
    GH[gpu-health] -.->|approved actions| NODES[Nodes: ssh, kubectl]
  end
  ALLOW{{FLEETOPS_EGRESS_ALLOW<br/>or --on-prem}} -.- PAGE
  ALLOW -.- LLM
```

Dotted lines are off until you configure them. The egress allowlist sits on those dotted lines for fleetops.

## The egress allowlist (fleetops)

`FLEETOPS_EGRESS_ALLOW="host,*.domain"` (the chart sets it from `fleetops.egressAllow`) or `--on-prem [HOSTS]` makes
fleetops refuse outbound calls to any host not listed. This machine (`localhost`, `127.0.0.1`, `::1`) is always
allowed. With neither set, there is no allowlist.

It covers:
- paging and webhooks (`incidents.mjs`, rollout notices);
- Prometheus pulls and SLO guards (`pull.mjs`, `optimize.mjs`);
- the Ask model fallback (`query/llm.mjs`). From this release, a model endpoint outside the list is refused when the
  service starts, before anything is sent. The model would receive the store's catalog: dataset and field names and
  record counts.

It doesn't cover commands where you type the destination on the command line, because typing it is the decision:
- `fleetops shadow replay|answers|quality` (the two arms and `--judge`);
- `fleetops send --to`;
- the serving smoke test after `fleetops serving deploy`.

The in-cluster Kubernetes watch talks to the API server the pod was given. The other tools (gpu-health,
harness-ledger, inference-ops, FleetScope) have no allowlist of their own; each call they make is in the table.

## Every network call in the package

Calls are counted by kind:
- `fetch`, `http-client`, `socket`: outbound from Node.js or a browser page;
- `listen`: a server that accepts connections;
- `subprocess`: a child process, which may reach the network itself;
- `python-net`: a network call from Python;
- `download`, `install`: curl/wget, and git clone, docker pull, helm repo, pip or npm installs in shell scripts.

The `dist/` pages are built from the `src/` files named in their rows. The Python tools (`gpu-qualify.py`,
`sdc-canary.py`, `amd-admit.py`, `tpu-collect.py`, the LiteLLM prefix lint) make no network calls. The Inference Sizer
and Hybrid Path Doctor pages make none either.

<!-- egress:start -->
| File | Calls | When | Where | What is sent | Guard |
| --- | --- | --- | --- | --- | --- |
| `bin/aiinfra.mjs` | subprocess ×1 | every `aiinfra TOOL` command | this machine: runs the tool's own CLI with Node | the arguments you gave | none needed |
| `bin/doctor.mjs` | fetch ×1, subprocess ×2 | `aiinfra doctor` | the fleetops you point at, or a `kubectl port-forward` to it | a fleetops token (the admin token from the cluster's Secret if you give none), GET requests | read-only |
| `bin/down.mjs` | subprocess ×1 | `aiinfra down` | this machine: the uninstall script | nothing | you run it |
| `bin/preflight.mjs` | subprocess ×1 | `aiinfra preflight` | your cluster's API server, through kubectl | read requests | read-only |
| `bin/report.mjs` | subprocess ×1 | `aiinfra report` | this machine: runs the tools' CLIs | nothing | none needed |
| `bin/review.mjs` | subprocess ×1 | `aiinfra review` | this machine: runs the tools' CLIs with Node | nothing | none needed |
| `bin/scan.mjs` | fetch ×1, subprocess ×1 | `aiinfra scan` | services on this machine, or the `--host` you name | GET requests to health and metrics paths | read-only |
| `inference-sizer/tools/migrate.mjs` | subprocess ×1 | `node inference-sizer/tools/migrate.mjs --from … --to …` | this machine: runs the sizer's CLI with Node, once per config | the two sizer input files you give, on the sizer's standard input | none needed |
| `bin/plan.mjs` | subprocess ×1 | `aiinfra plan`, `aiinfra up --plan` | none: git on this machine, for the commit of a clone (`clone_image_tag` in `deploy/cloud/lib.sh`) | nothing | never leaves the machine |
| `bin/up.mjs` | subprocess ×3 | `aiinfra up` | this machine: the install scripts; docker or helm then pull images from your registry | nothing of yours | you run it; `aiinfra plan` shows it first |
| `deploy/cloud/check.sh` | download ×7 | cloud test deploy check | services on 127.0.0.1 | GET requests, the read token | read-only |
| `deploy/cloud/grafana-check.mjs` | fetch ×3 | cloud test deploy check | the Grafana `--url` you give | admin GET requests | read-only |
| `deploy/cloud/lib.sh` | download ×4 | cloud test deploy, only if helm or eksctl is missing | `https://get.helm.sh`, `https://github.com` (eksctl releases) | nothing of yours | checksums verified |
| `deploy/cloud/up.sh` | download ×2 | cloud test deploy | 127.0.0.1 health and metrics | GET requests | read-only |
| `fleetops/deploy/shadow-live/run.sh` | download ×1 | the shadow live demo | 127.0.0.1 | a demo verdict | local only |
| `fleetops/dist/infrascry/index.html` | fetch ×1 | the Infrascry page in a browser | the fleetops that served it | queries, the user's token | same origin |
| `fleetops/dist/studio/index.html` | fetch ×1 | the Studio page in a browser | the fleetops that served it | queries, the user's token | same origin |
| `fleetops/install/install-docker.sh` | download ×6 | single-machine install | 127.0.0.1 health checks | GET requests | local only |
| `fleetops/install/install.sh` | install ×2 | `install.sh` | git clone of `--repo` (default GitHub); npm registry for the optional Parquet backend | nothing of yours | you run it; `--repo` and `--ref` choose the source |
| `fleetops/src/incidents.mjs` | fetch ×1 | an incident pages someone (live mode only) | PagerDuty, Opsgenie or the webhook you configure | incident title, cause, links | `checkEgress` |
| `fleetops/src/ingest.mjs` | listen ×1 | `fleetops serve` | accepts writes: Prometheus remote write, OTLP, bundles | (inbound) | tokens; request content redacted at ingest |
| `fleetops/src/inject.mjs` | subprocess ×1 | `fleetops inject --live` (fault injection) | nodes you allowlisted, over ssh | the injection command | allowlist file and `--live` |
| `fleetops/src/k8s-stream.mjs` | http-client ×1, fetch ×1 | `fleetops serve --watch-k8s` and `fleetops cluster-watcher`, in a pod | the Kubernetes API server the pod was given; the fleetops hub it is given | the service-account token, list and watch requests; pod, node, event and DRA records, the hub token | in-cluster; you name the hub |
| `fleetops/src/k8s-watch.mjs` | http-client ×1 | fleetops in a pod with the watch on | the Kubernetes API server the pod was given | the service-account token, watch requests | in-cluster only |
| `fleetops/src/live.mjs` | fetch ×1 | the `/live` dashboard in a browser | the fleetops that served it | the user's token | same origin |
| `fleetops/src/oidc.mjs` | fetch ×1 | `fleetops serve` or Studio with OIDC sign-in configured | the identity provider you configure (`issuer`): discovery, JWKS and token endpoints | the authorization code, client ID and secret; no fleet data | only when OIDC is configured; the discovery document must name the configured issuer |
| `fleetops/src/optimize.mjs` | fetch ×1 | a staged change's Prometheus guard | your Prometheus | a PromQL query | `checkEgress` |
| `fleetops/src/pull.mjs` | fetch ×1 | `fleetops pull --prom` | your Prometheus | PromQL queries, optional auth header | `checkEgress` |
| `fleetops/src/query/api.mjs` | listen ×1 | `fleetops query ui` | accepts query requests | (inbound) | tokens and tenant scopes |
| `fleetops/src/query/llm.mjs` | fetch ×1 | Ask with the model fallback turned on | the `--llm-endpoint` you give | the question and the store's catalog (names, types, counts), never a record | https or this machine; `egressAllowed` |
| `fleetops/src/query/page.mjs` | fetch ×1 | the Infrascry page (source of the built page) | the fleetops that served it | queries, the user's token | same origin |
| `fleetops/src/serving.mjs` | fetch ×2, subprocess ×3 | `fleetops serving deploy` | your cluster through kubectl and helm; the deployed endpoint for a smoke test | manifests; one short completion | `--apply` to change anything |
| `fleetops/src/shadow-canary.mjs` | subprocess ×1 | `fleetops shadow canary --live` | your cluster through kubectl | the traffic-split patch | `--live` |
| `fleetops/src/shadow-gate.mjs` | listen ×1 | the shadow gate service | accepts verdict requests from Argo Rollouts | (inbound) | 127.0.0.1 by default; tokens needed on any other host |
| `fleetops/src/shadow-quality.mjs` | fetch ×2 | `fleetops shadow quality --live` | the baseline and candidate URLs you give | task prompts from your file | `--live`; you name both arms |
| `fleetops/src/shadow-replay.mjs` | fetch ×4 | `fleetops shadow replay` or `answers` | the baseline and candidate URLs you give | prompts from your trace or prompt file | `--live`; you name both arms |
| `fleetops/src/studio/page.mjs` | fetch ×1 | the Studio page (source of the built page) | the fleetops that served it | queries, the user's token | same origin |
| `fleetops/tools/cmd/data.mjs` | fetch ×1 | `fleetops send --to URL` | the fleetops you name | the bundle you name | you name the target |
| `fleetops/tools/cmd/k8s.mjs` | listen ×1 | `fleetops cluster-watcher` | the kubelet's health checks | (inbound) counts of records sent and waiting | no records, no token; read-only |
| `fleetops/tools/cmd/shadow.mjs` | fetch ×1 | `fleetops shadow ... --judge URL` | the judge you name | both arms' answers | you name the judge |
| `fleetops/tools/collect.sh` | download ×4 | collecting a node or serving snapshot | exporters and vLLM `/metrics` you list | GET requests | read-only |
| `fleetops/tools/fetch-public-data.sh` | download ×5 | you fetch public datasets for validation | `https://media.githubusercontent.com`, `https://raw.githubusercontent.com` | nothing of yours | you run it |
| `fleetops/tools/loop-demo.mjs` | subprocess ×1 | the loop demo | this machine: the fleetops CLI | nothing | local only |
| `fleetops/tools/node-agent.sh` | download ×3 | the node agent sends a snapshot | the hub URL you configure | the node's bundle, the hub token | you name the hub |
| `fleetscope/dist/index.html` | fetch ×1 | FleetScope live mode in a browser | the Prometheus URL you type | PromQL range queries | you type the URL |
| `fleetscope/tools/fleetscope-plan.mjs` | subprocess ×3 | FleetScope plan in CI | git on this machine; GitHub through `gh` only with `--comment` | the plan text as a PR comment | `--comment` |
| `fleetscope/tools/live-twin.mjs` | fetch ×2 | `live-twin --prom` and `--webhook` | your Prometheus; the webhook you give | PromQL queries; predicted breaches | you name both |
| `fleetscope/tools/tracelab-data.mjs` | fetch ×1 | TraceLab replay without a local file | `https://github.com` (TraceLab v0.0.2 release) | nothing of yours | SHA-256 pinned; `TRACELAB_FILE` skips it |
| `gpu-health/src/executors.mjs` | fetch ×1, subprocess ×1 | an approved action runs (live) | the webhook you configure; argv templates on nodes | the action and its reason | approval queue, `--live` and `policy.dryRun: false` |
| `gpu-health/src/scrape.mjs` | fetch ×1 | `gpu-health watch --scrape URL` | the exporters you list | GET requests (Basic auth when the URL carries `user:password@`) | read-only |
| `gpu-health/src/server.mjs` | fetch ×2, listen ×1 | `gpu-health serve` and its page | accepts reads and approvals; the page calls the same server | (inbound); the user's token | tokens |
| `harness-ledger/src/opencost.mjs` | fetch ×1 | cost from OpenCost's Prometheus metrics | your Prometheus | PromQL queries | you name it |
| `harness-ledger/src/suggest.mjs` | fetch ×2 | suggestions sent to Langfuse (`--live`) | the Langfuse host you configure | suggestion text, Langfuse keys | `--live` |
| `harness-ledger/tools/harness-ledger.mjs` | fetch ×2 | engine metrics or OpenCost given as a URL | the URL you give | GET requests | you name it |
| `harness-ledger/tools/validate-swebench.mjs` | subprocess ×1 | re-running the SWE-bench validation | `https://github.com` (SWE-bench/experiments, pinned commit) | nothing of yours | you run it |
| `hybrid-tracing/src/service.mjs` | fetch ×1, listen ×1 | the hybrid-tracing collector | accepts OTLP; forwards to the downstream you configure | the spans it received | you name the downstream |
| `inference-ops/src/cli.mjs` | fetch ×1 | inference-ops commands given `--prom` | your Prometheus | PromQL queries | you name it |
| `inference-sizer/tools/validate-inferencex.mjs` | subprocess ×1 | re-running the InferenceX validation | `https://github.com` (SemiAnalysisAI/InferenceX-app, pinned commit) | nothing of yours | SHA-256 pinned |
| `mcp/server.mjs` | subprocess ×1 | an agent calls a tool through MCP | this machine: the tool's CLI | the tool's arguments | catalog refuses unsafe flags |
<!-- egress:end -->

## Secrets

The tools read secrets from environment variables, or from Kubernetes Secrets mounted as environment variables. They
never write secrets to the store, logs, JSON output or a browser page.

| Variable | Used by | For |
| --- | --- | --- |
| `FLEETOPS_TOKEN` | `aiinfra doctor`, `fleetops send` | a fleetops API token |
| `AIINFRATOOLS_HUB_TOKEN` | `aiinfra up` in site mode | the hub's collector token, written to a temporary values file (mode 0600) and never onto the command line |
| `GPU_HEALTH_TOKEN`, `GPU_HEALTH_TOKENS` | `gpu-health serve` | read and approval tokens, compared in constant time |
| `PAGERDUTY_ROUTING_KEY`, `OPSGENIE_API_KEY` | fleetops paging | paging, only in live mode |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | harness-ledger | sending suggestions to Langfuse |
| named by `--llm-key-env` | fleetops Ask fallback | the model key, read at call time and never echoed |

`aiinfra doctor` reads the fleetops admin token from the `fleetops-tokens` Secret with kubectl when you don't give
one. The node agent reads its hub token from the file given with `--token-file`.

## Threat model (data paths)

| Threat | Where | What stops it today |
| --- | --- | --- |
| Fleet data sent to a third party by mistake | outbound calls in the table | nothing is on by default; fleetops' allowlist covers paging, Prometheus and the model; CI fails on an unlisted call |
| A model endpoint receives tenant records | Ask fallback | only the catalog is sent (names, types, counts), never a record; the endpoint must be https or local and on the allowlist |
| A stolen token reads another tenant's data | fleetops read API | tokens carry tenant scopes; reads are audited (`<store>/audit/api.jsonl`) |
| Prompts or completions stored by accident | fleetops ingest | request content is redacted at ingest |
| A tool changes infrastructure without a person | gpu-health and fleetops actions | dry run unless `--live` and `policy.dryRun: false`; the approval queue |
| Code run from imported data | executors, inject | argv templates, values matched against safe patterns, no shell |
| A tampered download | public datasets and validations | pinned commits and SHA-256 checks where the row says so |

## What is checked, and what isn't

- **Checked in CI:**
  - the table against the packed files (`tests/egress.test.mjs`);
  - the allowlist on paging and pulls (`fleetops/tests/service.test.mjs`, `fleetops/tests/gaps.test.mjs`);
  - the allowlist on the model endpoint (`fleetops/tests/query-ask-llm.test.mjs`).
- **Not checked:**
  - The scan matches text. A call made another way, such as a variable that holds `fetch` or an `eval`, isn't seen.
    Review catches those.
  - Image pulls by docker compose or the kubelet go to the registry you configure. They aren't calls in this code;
    `aiinfra airgap` covers them.
  - No packet capture on a real air-gapped cluster has confirmed the table yet. That is the validation step for
    AIT-13.

## What this page doesn't cover yet

Roles (viewer, operator, approver, admin: AIT-08) and sign-in with your identity provider (AIT-06, AIT-07) change who
can read what, and get their own sections when they land. So do the full security questionnaire answers (AIT-14).
