---
name: hybrid-path-doctor
description: Explains slow or policy-breaking AI inference requests that cross sites (on-prem, neocloud, public cloud, managed APIs). From local, payload-free evidence or a saved LiteLLM OpenTelemetry v2 export, it shows which attempt cost the request its first-content time, where each attempt actually ran, out-of-policy dispatch and combined gateway quota overruns, fabric correlations, and whether KV placement evidence is strong enough for a recommendation. Read-only, offline. Use when a request missed its TTFT SLO after spilling to another site, when asked where a request really ran or why a fallback happened, when checking whether a LiteLLM trace export has enough evidence to diagnose, or when deciding whether to colocate, move or recompute KV across sites.
license: Apache-2.0 (see LICENSE.txt)
---

# Hybrid Path Doctor

Read-only diagnosis of one logical inference request across sites. It reads local JSON and prints a report. It never
probes networks, reroutes traffic, reads payloads or changes infrastructure.

Requires Node.js 22+. Paths below are relative to this skill's folder. The tool is
`scripts/hybrid-tracing/tools/hybrid.mjs`.

## Pick the entry point

| The user has | Run |
| --- | --- |
| A saved LiteLLM OTel v2 trace (OTLP/JSON, message capture off) | `doctor` first, then `diagnose --preset litellm-v2` |
| Path Doctor evidence JSON (requests or `otlp`, plus optional `kv`, `fabric`, `fallback`) | `diagnose` |
| curl `-w '%{json}'` or blackbox_exporter probes between sites, or records of model loads | `diagnose` with a `network` or `storage` section (example: `assets/path-network-storage.json`) |
| Nothing yet | `diagnose` on `assets/path-evidence.json` to show what the report looks like, and say it is synthetic |

```bash
# preflight a LiteLLM export: what is visible, what is missing, what to capture next
node scripts/hybrid-tracing/tools/hybrid.mjs doctor --input assets/litellm-v2-trace.json --sites assets/litellm-sites.json --json

# full report on an evidence file
node scripts/hybrid-tracing/tools/hybrid.mjs diagnose --input assets/path-evidence.json --json
```

- **Site map (`--sites`):** a JSON object from destination `host[:port]` to a site name, e.g.
  `{"vllm-a.onprem.internal:443": "on-prem", "gpu.neocloud.example": "neocloud"}`. Ask the user for it; without it,
  attempts are reported as unmapped. The output carries site names only, never hostnames.
- **`--service NAME`:** only if the gateway's `service.name` is not `litellm`.
- `--sites` and `--service` are refused without the LiteLLM preset or `doctor`.
- The command exits 1 on malformed input, not on findings.

## Read the report

- `paths[]`: one per logical request. `attempts` are in dispatch order with `site`, `outcome` (`failed`, `succeeded`,
  `canceled`, `unknown`) and `elapsedMs`. `failedAttemptMs` is time spent on attempts that did not win.
  `diagnosis` is the large component behind first content: `fallback` (failed attempts), `engine` (includes
  queueing), `delivery`, `multiple`, `no-large-component`, or `unknown` when evidence is missing (see `gaps`).
  `candidates` gives each large component's milliseconds (threshold `pathOptions.thresholdMs`, default 100).
  `slo` is `met`, `missed` or `unknown` against `pathOptions.sloMs`. `gaps` lists missing evidence.
- `preflight` (LiteLLM): `checks` counts gateway requests, attempts, unmapped attempts, ordered fallbacks and which
  timings are present; `next` says what to capture.
- `fallback`: per-request residency verdicts on **observed** dispatch, estimated egress, and `proxyWindows` comparing
  admitted requests across gateway replicas with the combined limit.
- `kv`: per cohort, colocate vs move vs recompute on p99 TTFT and cost per SLO-meeting request. `recommendation` is
  `null` when matched pairs are below the floor (default 100) or the comparison is incomplete.
- `fabric`: incidents correlated with NIC and switch-port evidence, with the coverage of each.
- `network` (when supplied): per site pair, the DNS, connect, TLS, server and transfer phases at p50 and p95, the
  failure classes, and a `lead`: `failing`, `dns`, `handshake` (new connections pay connect + TLS), `distance`,
  `server` (the destination's time to first byte; never blamed on the network), `ok` or `insufficient` (fewer than
  20 samples).
- `storage` (when supplied): per destination and source site, the weights pulled, median GB/s and load time, an
  estimated charge from the rate card, and a `lead` (`remote-and-slow`, `cross-site`, `slow-store`, `ok`);
  `coldHits` lists requests whose attempt landed on a replica that was still loading.

## How to report it

- Lead with the request: first-content time vs the target, the attempt chain (`on-prem [failed] -> neocloud
  [succeeded]`), and how much time failed attempts consumed.
- **`unknown` is an answer.** Missing client, engine or delivery timing means no verdict. Never call the remainder
  "WAN delay", never treat gateway duration as client TTFT, and never treat missing evidence as a pass.
- A residency verdict covers observed dispatch only, not a provider's downstream processing. Estimated network
  charges are not billed charges.
- A withheld KV recommendation means more matched pairs are needed; say how many are present and required.
- Fabric correlations are leads, not hardware replacement decisions.
- Network leads come from probes, which may take a different path than production traffic: say so. A cold hit
  explains first-content time only for the attempt it names.
- Point to `next` (or the `gaps`) for what to capture, and to the two-site pilot plan in the repository when the user
  wants a placement decision rather than an incident explanation.

Input format, OTLP attribute conventions and qualification limits: [references/PATH-DOCTOR.md](references/PATH-DOCTOR.md).
