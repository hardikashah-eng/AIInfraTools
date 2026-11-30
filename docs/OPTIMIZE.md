# Optimize across the stack: assess, advise, dry run, gate

Ask for a metric, such as "how do I bring TTFT down?". The answer is not one knob. It is a menu of changes across
every layer that moves that metric:

- prompt layout and prefix caching;
- tool output that bloats the context;
- compaction;
- how many steps an agent takes;
- reasoning budgets;
- the model and its precision;
- speculative decoding;
- routing, disaggregation and the GPU;
- how batch and interactive traffic share the fleet.

Each change is priced on your own recorded calls by the models the other tools already use. You then dry-run the
combination you pick, and the shadow test and quality gate check it before it ships.

```
aiinfra assess traces/                                   # workload classes, token ratios, prefix-cache doctor, the menu per goal
aiinfra advise traces/ --goal ttft                       # every change that moves TTFT, the best combinations
aiinfra advise traces/ --goal ttft --apply prompt-layout,cache-lifetime,tool-output-cap   # the dry run
aiinfra advise traces/ --goal tpot --model deepseek-v3 --gpu H200 --gpus 64 \
    --engine-metrics http://vllm:8000                    # self-hosted: serving, model options, GPU, scheduling too
aiinfra quality --tasks tasks.jsonl --baseline http://old:8000 --candidate http://new:8000 --live   # the quality gate
aiinfra assess --demo                                    # all of it on a synthetic mixed workload
```

The inputs are the ones [harness-ledger](../harness-ledger/README.md) reads:

- Claude Code and Codex logs;
- OpenTelemetry GenAI and OpenInference spans;
- Langfuse exports;
- `llm_call` records.

Two optional connectors make the answer sharper:

- `--requests` takes request bodies from a gateway log. The doctor reads them for hashes and positions only, and keeps
  no text.
- `--engine-metrics` takes the serving engine's Prometheus metrics, so the doctor has the server's own prefix-cache hit
  rate.

## 1. The workload: classes and token ratios

`aiinfra harness-ledger profile` groups sessions into five classes and gives each one its token ratios and what bounds
it. You can pin a class with `--class-map` or `--critical harness:payments-*`. Otherwise the class comes from the
traces:

| Class | How it is recognized | What usually bounds it |
|---|---|---|
| critical | named in the class map | whatever its shape is; it gets priority and a reserve |
| realtime | one or two calls, no tools | prefill, which sets TTFT |
| agentic | tools, or three or more calls | the KV cache: long contexts re-read from cache |
| reasoning | reasoning is 30% or more of output, or long outputs from short inputs | decode, which sets TPOT |
| batch | single-call bursts, or a job-like name (eval, nightly, etl…) | throughput; it can move off-peak |

For each class, the profile reports:

- input:output tokens and the share of input read from cache;
- fresh input tokens per output token;
- context and output percentiles;
- pauses past the cache lifetime;
- the share of context growth that tool results account for.

From these it gives the class's advice. For example, a coding agent at 128:1 input to output with 82% cached is bound
by the KV cache and wants cache-aware routing. A reasoning service at 1:2.4 is bound by decode and wants speculative
decoding.

## 2. The prefix-cache doctor

`aiinfra harness-ledger doctor` reports the cache hit rate now and the rate the same calls could reach, by harness and
model. It then explains the gap:

- From `llm_call` records: misses after a broken prefix, misses after a pause past the cache lifetime, oversized tool
  results, and contexts that restart cold.
- From request bodies (`--requests`): the first point where each request stops matching the previous one in its session,
  and why. The possible causes are:
  - `system-dynamic`: a timestamp or id in the system prompt;
  - `tools-reordered`;
  - `tools-changed`;
  - `json-key-order`;
  - `whitespace`;
  - `system-edited`;
  - `history-edited`;
  - `history-truncated`;
  - `model-switch`.

  It also checks each prompt template for changing values near the front, and for Anthropic requests with no cache
  breakpoint.
- From the engine (`--engine-metrics`): vLLM's `prefix_cache_hits_total / prefix_cache_queries_total`, or SGLang's
  `cache_hit_rate`. These are compared with what the traces could reuse. A large gap means requests land on replicas
  that don't hold their prefix.

On compression and context reduction:

- Trimming a tool result before it enters the context saves its excess on every later call.
- Compacting after a pause past the cache lifetime costs only the summary, because the next call is cold anyway.
- Compacting a warm context throws the cache away. The doctor gives, per model, how many later calls it takes to pay
  that back.

## 3. The optimizer: every change that moves the goal

`aiinfra advise --goal ttft|tpot|e2e|cost|gpus|throughput` evaluates each change by changing the recorded calls the way
the change would change them, then measuring the result. Each change below applies only where the traces show it can
matter:

| Layer | Change | What it does to the calls or the fleet | Risk |
|---|---|---|---|
| prompt | `prompt-layout` | cache misses from a broken prefix become hits | none |
| cache | `cache-lifetime` | misses after long pauses become hits (1-hour writes on APIs, KV offload self-hosted) | none |
| harness | `tool-output-cap` | oversized tool results trimmed; every later call re-sends less | quality |
| harness | `unused-tools` | tool definitions loaded on demand | none |
| context | `compact-cold` | compaction where the next call is cold anyway | quality |
| agent | `step-cap` | sessions stopped after N calls (needs outcomes; successes lost are counted) | successes |
| model | `output-budget` | reasoning effort lowered on the reasoning class | quality |
| model | `model-<id>` | another model (`--alt-models`) | quality |
| model options | `fp8-weights`, `fp4-weights`, `fp8-kv` | the sizer at that precision | quality |
| model options | `spec-decode` | speculative decoding (3 drafted tokens at 70% acceptance by default) | none |
| serving | `prefix-routing` | the engine's hit rate moves toward what the traces could reuse | none |
| serving | `disaggregate` | prefill/decode split (as GPUs needed) | none |
| GPU | `gpu-<id>`, `add-replica` | another GPU at the same count; one more instance | none |
| scheduling | `priority` | interactive classes ahead of batch (non-preemptive priority queueing) | none |
| scheduling | `batch-offpeak` | batch moved out of the peak (and `--batch-discount`) | none |

How each scenario is measured depends on where the model runs.

**Hosted API:**

- Cost comes from the calls' prices.
- TTFT comes from a fit of recorded time to first token (`ttftS`) to prefilled and cached tokens, or of call duration
  when TTFT isn't recorded.

**Self-hosted:**

- TTFT and TPOT come from the Inference Sizer's operating point at the fleet's size and the busiest minute's arrival
  rate, with prefix-cache hits shortening prefill.
- GPUs needed come from compute and the KV working set (FleetScope's agentic sizing).
- Cost is those GPUs at the GPU-hour price.

The answer lists every change with its effect on the goal and on the other metrics. It then gives three combinations,
each built greedily:

- the best;
- the best at no extra cost;
- the best with no quality risk.

`--max-cost-increase 0.2` caps the best combination's cost increase.

```
Optimize TTFT (self-hosted deepseek-v3 on 64 × H200): now 540 ms

  change            layer               ttft   risk       also
  prefix-routing    serving             -48%   none       gpus -50%
  compact-cold      context             -44%   quality    tpot +2.5%
  tool-output-cap   harness             -37%   quality
  gpu-B300          gpu                 -28%   none       tpot -25%, gpus -50%, cost +100%
  ...
At no extra cost: prefix-routing + compact-cold + tool-output-cap + unused-tools → 95 ms (-82%, cost 0.0%)
No quality risk: prefix-routing + gpu-B300 + unused-tools + add-replica → 189 ms (-65%, cost +300%)
```

## 4. The dry run

`--apply ids` (or `--apply best` / `--apply safe`) gives the following:

- before and after for every metric;
- how to make each change (the engine flag, the harness change or the routing component);
- how to verify it;
- `--out changes.json`, the change set.

Changes with quality risk name the quality gate as their next step.

## 5. Gates in CI

`--fail-if` turns the dry run into a gate: `ttft>+5%` fails on a relative change, and `gpus>16` on an absolute value.
The command exits 3 when a bound is crossed. The repository is also a GitHub Action, which writes the Markdown report
to the job summary:

```yaml
- uses: hardikashah-eng/AIInfraTools@v0.5.0
  with:
    command: advise
    args: traces/ --goal ttft --apply prompt-layout,cache-lifetime --fail-if "ttft>+5%,cost>+0%"
- uses: hardikashah-eng/AIInfraTools@v0.5.0
  with:
    command: assess
    args: traces/ --goals ttft,cost --engine-metrics metrics.txt
```

Arguments are split into words without a shell evaluating them. `fail-on-gate: 'false'` keeps the job green and exposes
the exit code as `steps.<id>.outputs.exit-code`.

## 6. The quality gate

A faster change that answers worse is not an improvement. `aiinfra quality` (that is, `fleetops shadow quality`)
replays real tasks with pass checks on both endpoints and pairs the results by task. It passes the candidate when the
lower 95% bound of the drop in success rate is within `--max-drop` points. `shadow compare --quality` folds the result
into the promote, roll back or extend decision. See [SHADOW.md](../fleetops/docs/SHADOW.md#quality-gate).

## Raised where people look

`aiinfra suggest` turns this menu into suggestions, each raised once. They go to:

- Claude Code;
- pull requests;
- the LiteLLM gateway;
- Grafana;
- Slack and Lark/Feishu;
- Langfuse.

See [SUGGEST.md](SUGGEST.md).

## For agents

The MCP server has two read-only tools for this:

- `workload_assess`;
- `optimize_metric`, whose `simulate` runs the dry run and changes nothing;
- `list_suggestions`, the ranked changes worth making.

Their `--json` output is described by `schemas/harness-ledger.assess.schema.json` and
`schemas/harness-ledger.advise.schema.json`.

## What it doesn't know

These are models. Some effects follow from your traces directly: tokens, cache hits, cost at list prices. Others are
modelled:

- speculative decoding's acceptance rate;
- what routing recovers of the cache gap;
- what quantization or compaction does to answers;
- latency at a fleet the sizer has not been calibrated on.

Measure them with `fleetops shadow` and the quality gate. A promoted shadow test's calibration feeds back into the sizer
(`--calibration`).
