# AIInfraTools as an MCP server

Every tool as [Model Context Protocol](https://modelcontextprotocol.io) tools, for any MCP client: Claude Code,
Claude Desktop, Cursor, VS Code, your own agents. Node.js 22+, no dependencies, stdio transport.

## Add it

**Claude Code**

```bash
claude mcp add aiinfra -- npx -y aiinfra-tools mcp
```

**Claude Desktop, Cursor and others** (the client's MCP config file):

```json
{
  "mcpServers": {
    "aiinfra": { "command": "npx", "args": ["-y", "aiinfra-tools", "mcp"] }
  }
}
```

From a clone instead of npm: `"command": "node", "args": ["/path/to/AIInfraTools/mcp/server.mjs"]`.

## Tools

| Tool | What it answers | Output schema |
| --- | --- | --- |
| `list_catalog` | GPU and model ids the sizer knows | `sizer.list` |
| `size_inference` | GPUs and layout to serve a model at TTFT/TPOT targets; or several GPUs ranked | `sizer.plan` / `sizer.compare` |
| `what_fits` | every model that fits on given GPUs, and the load each carries | `fleetops.serving.fit` |
| `model_capacity` | the most load one model carries on given GPUs | `fleetops.serving.capacity` |
| `fleetscope_templates` · `fleetscope_run` · `fleetscope_ask` | simulate a hybrid fleet; plain-English what-ifs | `fleetscope.*` |
| `gpu_health_analyze` | health problems, idle and underused GPUs, savings; proposals into the approval queue | `gpu-health.analyze` |
| `ledger_report` · `ledger_insights` | GPU-hours and cost by owner (useful, idle, lost); ranked savings | `ledger.*` |
| `harness_waste` | where agent harnesses (Claude Code, Codex, OTel, Langfuse) waste tokens and money, by cause, tool and session | – |
| `infra_report` | plan → verify → account on one page: the sizer's GPU count before and after the store's calibration, the last shadow verdict, canaries awaiting approval, agent economics | `aiinfra.report` |
| `agent_economics` | cost per resolved agent task, fixes ranked by what they save per resolved task, self-hosting vs the API (break-even GPU-hour price; or OpenCost's measured cost) | `harness-ledger.economics` |
| `workload_assess` | one report on an agent workload: classes (critical, realtime, agentic, reasoning, batch) with input:output token ratios and what bounds each, the prefix-cache doctor, and the optimizer per goal | `harness-ledger.assess` |
| `optimize_metric` | every change across the stack that moves TTFT, TPOT, cost or GPUs, the best combinations, and a dry run of chosen changes (`simulate`; nothing is changed) | `harness-ledger.advise` |
| `list_suggestions` | the changes worth making to an agent workload, ranked: effect, risk, counted or modelled, the sessions most affected, the dry-run command (reads only; no suggestion state) | `harness-ledger.suggest` |
| `shadow_verdict` | an infra change judged against the baseline at matched load: from store records, or a canary's vLLM metrics in Prometheus; records the verdict, and with a plan refits the sizer's calibration | `fleetops.shadow.compare` / `fleetops.shadow.prom` |
| `canary_status` | where an llm-d canary stands: share, status, a step waiting for approval (advancing and approving stay with a person) | `fleetops.shadow.canary` |
| `fleet_schema` · `fleet_saved_query` · `fleet_query` | what the fleet store holds; twelve saved questions; any read-only query (JSON tree or text) with FOLLOW from a GPU to its pod, GPUs, node or pool at that moment, DEGRADATIONS and DRIVERS ([QUERY.md](../fleetops/docs/QUERY.md)) | `fleetops.query.schema` / `fleetops.query.run` |
| `fleet_ask` | a plain-English question about the fleet ("What is the TTFT in EU?", "When did TTFT degrade, and was it concurrency or context length?") as the queries it means, run on the same engine, with a few sentences from their results; no model; names matched against the store, never guessed | `fleetops.query.ask` |
| `rca_detect` · `rca_diagnose` | incidents in a window; ranked root causes with evidence | `fleetops.rca.diagnose` |
| `power_report` · `power_plan` | power against budget; a plan of GPU power caps | `fleetops.power.*` |
| `fix_trace_skew` | clock offsets and ordering violations in OTLP traces | `fix-skew.demo` |
| `hybrid_diagnose` · `hybrid_doctor` | Hybrid Path Doctor: which attempt cost first-content time, where each attempt ran, dispatch-policy and quota findings, whether KV placement evidence supports a call; preflight of a LiteLLM OTel v2 export | – |
| `hybrid_lint` | trace conformance and privacy of an OTLP export: service and site attributes, GenAI semantic-convention attributes, schema versions, clock order, captured content, values that look like PII or credentials (masked) | – |
| `hybrid_ttft_timeout` | LiteLLM's `stream_ttft_timeout` replayed on recorded gateway attempts: per deployment the successful streams a value would cut, the stalls it would end sooner, the smallest safe value; configured deadlines below p99 or that cut a fallback again; writes a `model_list` patch only when asked | – |
| `hybrid_token_limits` | LiteLLM's `itpm`/`otpm` deployment limits replayed on recorded requests or spend logs with its reservation model: per deployment the 429s a value would cause, how many are output reservations only, the reservation ratio and the smallest values that fit; `tpm` set alongside, a missing `enforce_model_rate_limits`; writes a `model_list` patch only when asked | – |
| `inference_spec_decode` | the draft-token count that is fastest at the measured batch, and when to turn speculation off | – |
| `inference_kv_tiers` | how much each KV tier (HBM, DRAM, NVMe, shared store) serves, and how big to make it | – |
| `inference_spill` | where on-prem overflow should go (reserved, on-demand, API) and the LiteLLM config | – |
| `inference_residency` | gateway paths, fallbacks included, that leave a data class's allowed regions (LiteLLM or Agent Router / Envoy AI Gateway) | – |
| `inference_policy` | one policy gate for a LiteLLM config and serving manifests: residency, approved models, limits, fallbacks, registries, digests, forbidden flags, region pins; writes SARIF when asked | – |
| `inference_keys` | gateway keys and teams: data-class access, budgets, expiry, stale and unowned keys | – |
| `inference_evidence` | the tools' reports packed with hashes, a chained root and an optional signature, mapped to ISO/IEC 42001, SOC 2, NIST AI RMF and EU AI Act families; or a pack verified | – |
| `inference_lora` | LoRA adapter placement and vLLM's LoRA limits | – |
| `inference_coldstart` | scale-up time per site, and the cheapest way to meet a target | – |
| `inference_mig` | small models packed onto MIG instances, and the mig-parted config | – |
| `inference_shift` | deferrable inference scheduled across sites and hours by price and grid carbon | – |
| `inference_survive` | whether peak demand survives a site, zone or provider going down, and the cheapest fix | – |
| `inference_exit` | whether each provider could be left on its notice: concentration, shortfall, the additions that cover it, lead time against notice | – |
| `inference_drift` | engine settings that differ between sites for one model, and what each changes | – |
| `inference_bom` | an AI bill of materials across sites: model revisions, engines, images, adapters, gateway routes; skew, unpinned parts, OSV advisories; CycloneDX 1.6 | – |
| `run_command` | any other read-only CLI command (imports, demos, goodput, tuning, rollout and admission checks, prompt lint, agentic sizing, live-twin, enterprise finops…), by name and arguments | – |

The `inference_*` tools are listed when their command is installed (`inference-ops/src/commands/`).

## Every command

[catalog.mjs](catalog.mjs) lists every CLI command and how it is reached: a typed tool, `run_command`, or excluded
with the reason. The test suite reads each tool's `--help` and fails on a command that isn't listed, so a new command
can't ship without a decision. Excluded are the commands that act on infrastructure or on people (deploy, inject
faults, send traffic to live endpoints, page, approve, execute, record a person's decision), servers and loops,
Claude Code hooks, and credential management. `run_command` also refuses `--live`, `--apply`, `--execute`,
`--record`, `--kubectl` and the Slack, Lark, webhook and Langfuse senders.

Where a tool has an output schema ([../schemas](../schemas/README.md)), it declares it as `outputSchema` and returns
the result as `structuredContent` too.

## What it won't do

This server reads, simulates and plans. Nothing it exposes changes a cluster, pages anyone or approves an action:
no tool takes `--live`, `--apply`, `approve` or `execute`, and the server refuses any argument that would smuggle one
in. Proposals (gpu-health actions, power plans) wait for a person to approve and apply them outside the model's reach,
as described in [SECURITY.md](../SECURITY.md).
