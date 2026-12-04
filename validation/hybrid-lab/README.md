# The hybrid lab: planning commands checked against a running hybrid gateway

The `aiinfra inference` planning commands make predictions: this much traffic spills, this fallback leaks EU data,
this much capacity is left with a site down, these sites answer differently, a replica is ready in this long. The lab
checks each prediction against a small hybrid deployment on one machine, with no GPU and no cloud account:

- **sites** are stand-in engines ([backend.mjs](backend.mjs)): OpenAI-compatible servers that act like vLLM where it
  matters here. They carry at most their capacity and answer 429 past it. They refuse prompts past
  `--max-model-len`. They refuse auto tool choice without `--enable-auto-tool-choice` and a parser, and return tool
  calls as text without a parser. They report `vllm:cache_config_info`, and they download their weights before
  `/health` turns 200;
- **the gateway** is a real LiteLLM proxy, run with the configs the commands write or audit;
- **an object store** is a throttled weights server ([weights-server.mjs](weights-server.mjs));
- **an outage** is a killed site.

```bash
pip install 'litellm[proxy]==1.112.1'          # in a virtualenv
node validation/hybrid-lab/lab.mjs             # all scenarios, about 4 minutes
node validation/hybrid-lab/lab.mjs --only spill,drift --litellm /path/to/venv/bin/litellm --out report.json
```

| Scenario | Prediction | Check |
| --- | --- | --- |
| `spill` | the share of requests that spills, from `spill`'s plan | `spill`'s LiteLLM group under more load than on-prem's capacity; requests per site counted over whole minutes (LiteLLM counts rpm per minute) |
| `residency` | `residency` flags the fallback from an EU group to a US group, and is clean without it | the EU site killed: with the fallback, EU requests reach the US site; without it, none do |
| `survive` | requests/s left with a site down, from `survive` | load at peak demand through the gateway, before and after a site is killed |
| `drift` | the behavior settings `drift` flags from a manifest, a command line and a live `/metrics` scrape | each site probed directly with an auto tool call and a 40k-token prompt: the answers differ exactly where drift is flagged |
| `coldstart` | `coldstart`'s cold-start time for the site's bandwidth and engine start | a replica started against the throttled store, timed to its first healthy `/health` |

Each scenario runs only when its command is installed (`inference-ops/src/commands/`). The lab exits 1 when a
prediction misses: 10% (or 3 points) for spill shares, 15% for rates and times. CI runs it on every change to
`inference-ops/` and weekly, against a pinned LiteLLM, and puts the table in the job summary.

## Streaming path evidence

The [Hybrid Path Doctor](../../hybrid-tracing/docs/PATH-DOCTOR.md) has a separate CPU-only SSE experiment:

```bash
node validation/hybrid-lab/path-lab.mjs --out /tmp/path-evidence.json
node bin/aiinfra.mjs hybrid diagnose --input /tmp/path-evidence.json
```

It uses local synthetic HTTP services, not LiteLLM or a live WAN.

## What it has found

- **`spill` wrote a config that never spilled.** The rpm limits on the on-prem deployment were meant to push the
  overflow to `order: 2`. Under LiteLLM's default routing (`simple-shuffle`) they don't filter at all: every request
  went to on-prem, at 2.5× its limit. Under `usage-based-routing-v2` the deployment is skipped once its minute's rpm is
  used, and the measured spill (60.3%) matched the plan (60.0%). `spill` now writes that strategy.
- **Self-hosted deployments need vLLM's provider.** An `openai/…` deployment with no `api_key` fails inside LiteLLM
  before any request is sent, and an order fallback hides it: everything quietly went to the API. Use
  `hosted_vllm/…` for vLLM endpoints.
- **Spreading load across sites needs `simple-shuffle`.** With `least-busy`, one site took almost every request and
  the 429s were not retried on the other.

## What it doesn't show

The stand-ins share the commands' model of an engine (capacity as a rate, the context limit, the tool-call flags),
so the lab checks the plumbing and the gateway's behavior, not the engine numbers. Those need real GPUs: see the
Lambda validation in [../lambda](../lambda/README.md) and [../../docs/RESULTS.md](../../docs/RESULTS.md).
