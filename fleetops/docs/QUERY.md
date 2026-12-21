# One query layer over the fleet store

The fleetops store already holds what the fleet's tools see: DCGM samples, kernel and NVSentinel logs, Kubernetes and
DRA placements, serving and flow-control windows, KV-cache tiers, gateway spend, jobs, fabric counters, requests and the
findings of every diagnostic command. Before this, asking a question across them meant knowing which of about 170
commands to run, and joining their outputs by hand (or in an agent's context window).

`fleetops query` is one read-only way in:

1. **`fleetops query schema`**: what can be asked. One dataset per record kind, each field's type, unit, and whether it
   is a window percentile or a cumulative counter; and what *this* store holds of each (records, days, time range,
   sources, how often each field is filled). A dataset with nothing stored is listed as absent: not answerable here,
   not zero.
2. **`fleetops query run NAME`**: the questions asked most, named and parameterized ([saved queries](#saved-queries)).
3. **`fleetops query run --query '…'`** or **`--tree '{…}'`**: any other question, as text or as a JSON tree.

```bash
fleetops query demo                                                # a synthetic two-site fleet, three saved queries on it
fleetops query schema --store fleet-data                           # what the store can answer
fleetops query run gpu_blast_radius --param node=gpu-07 --param gpu=3 --store fleet-data
fleetops query run --store fleet-data --query 'FROM log | SINCE 24h | WHERE severity = "hard" | SUMMARIZE n = count() BY node | SORT n DESC'
```

Agents reach the same through MCP: `fleet_schema`, `fleet_saved_query` and `fleet_query` (see [mcp/README.md](../../mcp/README.md)),
and the `fleet-query` skill. People can use the page in the browser: `fleetops query ui` ([In the browser](#in-the-browser)).

## The language

A query is one dataset and a pipeline of stages. Keywords are case-insensitive; names are case-sensitive.

```text
FROM dataset [AS a]
| SINCE 1h                                  the window (clock - 1h, clock]
| BETWEEN "2026-12-01T00:00:00Z" AND "…"    the window [from, to); times are ISO 8601 or epoch seconds
| WHERE expr
| EXTEND name = expr [, …]
| FOLLOW holder|gpus|node|pool AS b         what each row names, at the row's own time
| SUMMARIZE name = agg(expr) [, …] [BY [name =] expr [, …]]
| SELECT path [, …]
| SORT path [ASC|DESC] [, …]
| LIMIT n
```

- **Values:** `"text"` or `'text'` (escapes `\" \' \\ \n \t`), numbers, durations (`500ms`, `30s`, `5m`, `6h`, `7d`, as
  seconds), `true`, `false`, `null`.
- **Paths:** `field`, `alias.field`, `field.nested` (for example `stages.queue` on requests, `entity.id` on findings).
- **Operators:** `= != <> < <= > >=`, `AND OR NOT`, `x IN (…)`, `x NOT IN (…)`, `x IS [NOT] NULL`, `+ - * /`.
- **Functions:** `safe_ratio(n, d)` (no value when `d` is 0 or missing), `bin(t, 1h)`, `contains(text, "part")`.
- **Aggregates:** `count()`, `count(x)` (rows where x has a value), `count_distinct(x)`, `sum`, `avg`, `min`, `max`,
  `p50`, `p95`, `p99`.
- Comments start with `#` or `--`.

`SUMMARIZE` and `SELECT` change what a row is: after them, rows have only the named columns. `FOLLOW` comes before them.

### The JSON tree

Every text query compiles to a JSON tree, and the tree is what runs. Agents and programs can send the tree directly
(`--tree`, `--json-query FILE`, the MCP tool's `query` object); it is described by
[schemas/fleetops.query.tree.schema.json](../../schemas/fleetops.query.tree.schema.json):

```json
{ "from": "log", "stages": [
  { "since": "24h" },
  { "where": { "op": "=", "args": [{ "field": "severity" }, { "lit": "hard" }] } },
  { "summarize": { "aggs": [{ "name": "n", "fn": "count" }], "by": [{ "name": "node", "expr": { "field": "node" } }] } },
  { "sort": [{ "field": "n", "desc": true }] } ] }
```

Expressions are `{ "lit": v }`, `{ "field": "path" }`, `{ "op": "=", "args": [...] }` (ops: `= != < <= > >= + - * /
and or not neg in isnull notnull`) and `{ "fn": "safe_ratio", "args": [...] }`. `--explain` prints the tree, its text
and the plan, and scans nothing.

**Nothing in a query is code.** There is no `eval`, no regular expression, no file path and no SQL anywhere: the
engine walks the tree. Names that would reach an object's prototype (`__proto__`, `constructor`, `prototype`) are
refused as fields, aliases and columns, and fields resolve through a record's own properties only.

## Rules that keep an answer honest

- **The query clock.** `SINCE` counts back from the clock: `--at T`, or by default the latest record of the dataset
  in the store (an offline store is history, not now). Every result says which clock it used. Without `SINCE` or
  `BETWEEN`, the window is the 24 hours before the clock, and the result says so.
- **Unknown is not zero.** A comparison with a missing value is unknown, and so is `NOT` of it (three-valued logic);
  `WHERE` keeps only rows where the condition is true. Aggregates skip missing values and the result says how many. A
  field that no scanned record has is reported as missing, not as zero. A division by zero gives no value and a note.
- **Exact percentiles** over raw values (linear interpolation between the closest ranks). A field the catalog marks as
  already a percentile over a window (`ttftP99`, `waitP99`) can't be averaged or percentiled again: that is not a
  percentile of requests. Take its `max()`, or query raw `request` records for a true percentile.
- **Counters are not summed.** A cumulative counter (`eccDbeTotal`, port error totals, KV-tier `hitTokens`) is a running
  total: adding samples counts the same errors many times. Take its growth per series:
  `SUMMARIZE hi = max(x), lo = min(x) BY series | EXTEND grew = hi - lo` (assuming no reset in the window).
- **Grain.** A `FOLLOW` that fans out (`gpus`) repeats each row once per GPU; after it, `sum`, `avg` and percentiles of
  the root's fields are refused, because each root row would count several times. `count_distinct` the root's key
  instead, or aggregate before the `FOLLOW`. Each result states its grain (`one row per node`, `one meaningful log line,
  once per row FOLLOW gpus returned`).
- **Budgets.** At most 2,000,000 records scanned (the FOLLOW lookups count too), 1,000 rows returned (up to 10,000), and
  a 10-second deadline, checked while scanning. A caller can lower them (`--max-rows`, `--max-scan`, `--deadline-ms`;
  the MCP tools take `maxRows`), never raise them. Running out is an error, never a partial aggregate. Returning fewer
  rows than matched says `status: "truncated"`; a `LIMIT` you asked for does not.

The engine reads through `store.scan` with the time window pushed down, so it answers the same on the JSON-lines
store and on the Parquet (DuckDB) backend; the tests check that. Aggregation happens in process over what the scan
returns.

## FOLLOW: one identity across the sources

`FOLLOW` goes from each row to what it names, **at that row's time**, not now. It resolves names the way
`fleetops impact`, `logs` and `evidence` do: they share `src/identity.mjs`.

| Relation | From | To |
| --- | --- | --- |
| `holder` | a row naming a GPU: `node` + `gpu`, a GPU or MIG UUID (`gpuUuid`), or a PCI address on a node | the pod or job holding that GPU at the row's time |
| `gpus` | a placement, or a row with `pod` or `job` (or the previous FOLLOW's holder) | its GPUs, one row each (fans out) |
| `node` | a row with `node` (or a GPU it resolves) | the node's inventory valid at that time |
| `pool` | a row with `pool` (or the previous FOLLOW's holder) | the pool's latest serving window, at most an hour old |

Relations chain from the previous FOLLOW: `FOLLOW holder AS h | FOLLOW gpus AS g` goes from a fault on one GPU to its
holder to every GPU the holder has; `FOLLOW holder AS h | FOLLOW pool AS s` to the holder's pool's latency at that
moment.

Every followed object carries `certainty` and `via`:

- **observed**: the sources name it. A placement lists this GPU (by node/index, or by UUID resolved through inventory),
  or the row names the node or pool.
- **inferred**: one candidate, not named. The only placement on the node, when it doesn't list its GPUs (a Kubernetes
  pod with `nvidia.com/gpu` limits); inventory taken after the row's time (the earliest one after it).
- **unknown**: nothing covers it, or more than one candidate does. Candidates are listed (`candidates`), never chosen
  between, and the row is kept.

A placement holds a GPU from its start (inclusive) to its end (exclusive), so a fault at the moment one pod leaves and
the next arrives belongs to the next. A MIG UUID resolves to its parent GPU, and the holder of a MIG slice shares the
GPU (`shared: true`); it doesn't own it. The same GPU index on two nodes is two GPUs.

## Saved queries

`fleetops query saved` lists them with their parameters. Parameters are bound into the tree as typed values (number,
text, duration, time), never spliced into the text; an unknown parameter is refused.

| Name | What it answers | Parameters |
| --- | --- | --- |
| `critical_findings` | critical and high findings from every diagnostic command, newest first | `since` (7d), `limit` |
| `hottest_gpus` | the hottest GPUs, with how many samples had a temperature | `since` (1h), `min_c`, `limit` |
| `gpu_faults_by_node` | hard faults per node, distinct codes, the latest | `since` (24h) |
| `gpu_blast_radius` | faults on one GPU, its holder at each, and all of the holder's GPUs | `node`, `gpu`, `since` (24h) |
| `xid_timeline` | every XID and who held the GPU when it happened | `since` (24h) |
| `pools_over_ttft` | pools whose TTFT p99 went over a target: how many windows, how bad | `target_s` (1), `since` (24h) |
| `flow_shed_by_band` | what each pool and priority band shed (llm-d, Inference Gateway) | `since` (24h) |
| `kv_tier_pressure` | KV-cache tiers' peak use and evictions in the window | `since` (24h) |
| `slow_request_stages` | the slowest requests and where their time went | `min_ttft_s` (1), `since` (24h), `limit` |
| `gateway_spend_by_model` | gateway spend per model, worst failure rate | `since` (7d) |
| `failed_jobs_by_cause` | failed, timed-out and killed jobs by cause, with their GPUs | `since` (7d) |
| `noisy_ports` | fabric ports whose error counters grew | `since` (24h) |

Each one runs on the synthetic fleet in `examples/query/fleet.json` in the tests, with its result checked against what
the fleet is known to hold.

## DEGRADATIONS and DRIVERS: when a series got worse, and what moved with it

Two stages read records in time order, one series per `BY` key, before any `SUMMARIZE` or `SELECT`:

```text
FROM serving | SINCE 1d | DEGRADATIONS ttftP99 BY pool | SORT start
FROM serving | SINCE 1d | DRIVERS ttftP99 FROM running, islMean BY pool
```

- **`DEGRADATIONS metric [BY key] [THRESHOLD k]`**: the baseline is the median of the metric over the window and the
  spread is its MAD (median absolute deviation) × 1.4826. A window is degraded when it is above baseline + k × spread
  (k = 3 by default); when the spread is 0 (most windows identical), when it is above 1.5 × the baseline. Neighbouring
  degraded windows are one episode: `start` (the start of its first window: t − windowS when the records carry
  `windowS`), `end`, `windows`, `peak`, `peakAt`, `baseline` and `peakRatio`. A median and a MAD, not a mean and a
  standard deviation, so the degradation does not raise the baseline it is measured against. A series with fewer than
  6 windows gets no verdict, and the result says so.
- **`DRIVERS metric FROM f1, f2, … [BY key] [THRESHOLD k]`**: for each field, Spearman's rank correlation `rho` with
  the metric over the windows that have both (ties get their average rank), its mean in degraded windows (the same
  rule) against its mean in the others (`lift`), `n` and `coverage`, and a `verdict`: **moves with it** (rho ≥ 0.6 and
  lift ≥ 1.3), **moves against it** (rho ≤ −0.6, lift ≤ 0.77), **no relation** (|rho| < 0.3 and lift within 15%, or a
  field that never changed), **weak** (in between), **not enough data** (under 6 windows with both, under half the
  windows, or a metric that never changed; `reason` says which).

Both refuse what would make them wrong: a non-numeric field, a cumulative counter (its level only grows), any use after
`SUMMARIZE` or `SELECT`, and any use after a `FOLLOW` that fans out (a window repeated per GPU would weigh several
times). The method goes in the result's `notes`. A `DRIVERS` verdict is correlation over one window of one series, not
a cause: it says where to look next.

## Plain-English questions: `query ask`

```bash
fleetops query ask "What is the TTFT in EU?" --store fleet-data
fleetops query ask "When did TTFT degrade, and was it concurrency or context length?" --store fleet-data --json
```

`query ask` (`fleet_ask` over MCP, `POST /api/fleet-query/ask`, the Ask box in Infrascry) reads a question with a fixed
vocabulary, writes the queries it means in this language, runs them on the same engine, and answers in a few sentences
built only from their results. **No model, no API key, no network**: the same question gives the same queries and
answer every time, offline and in the hosted page. It always returns the queries it ran (text and tree), so the answer
can be checked, rerun and refined in the editor; and what it understood, in a list.

On the demo fleet:

> **What is the TTFT in EU?** In eu-west, pool chat-eu, over the 24 h to 2026-12-01 03:00 UTC, TTFT p99 per 5-minute
> window ranged from 0.43 s to 2.73 s across 36 windows. These are p99s of each window from the serving engine, not a
> p99 over requests. Over 12 requests in pool chat-eu, TTFT was p50 0.43 s, p95 2.08 s and p99 2.26 s (exact, from
> request records).
>
> **When does TTFT degrade, and is it related to concurrent sessions or a large context window?** TTFT p99 in pool
> chat-eu degraded 01:25–01:50 UTC (5 windows, peak 2.73 s at 01:50, 5.8× its 0.47 s baseline). … In pool chat-eu,
> concurrent requests (running) rose with it (ρ 0.82, 2.7× higher in degraded windows) and mean prompt length
> (islMean) showed no relation (ρ 0.11, about the same in degraded windows). … In pool docs-us, mean prompt length
> (islMean) rose with it (ρ 0.86, 7.7× higher in degraded windows) and concurrent requests (running) showed no relation
> (ρ −0.03, about the same in degraded windows). This is correlation over one window, not proof of cause; check queued
> and kvUsage next.

What it understands:

| | |
| --- | --- |
| Measures | TTFT, TPOT, queue wait, end-to-end latency, concurrency (running), queue depth, prompt length (islMean), output length, KV cache usage, preemptions, prefix-cache hits, request rate, GPU temperature, power and utilization, GPU faults and XIDs, gateway spend, requests shed, with their usual synonyms |
| Places | any region, site, pool, model or node **the store holds**, matched case-insensitively; region words (EU/Europe, US, APAC/Asia) match values such as `eu-west`, `europe-west4`, `ap-south-1`. "US" counts as a place when written in capitals or after "in", "for", "vs" |
| Times | last N minutes/hours/days/weeks, N h ago, today, yesterday, since 2026-12-01T02:00; otherwise the 24 h before the latest record of the dataset (the query clock), and the answer says which |
| Shapes | a value (best and worst window, average and peak, a total, a count), a comparison ("EU vs US", "by pool"), a trend ("over time", "hourly"), a ranking ("which pools have the worst …", "top 5"), and degradations with their drivers ("when did … degrade", "spike", "why is … high", "related to", "because of") |

What it does on purpose:

- **Names are never guessed.** A place that matches nothing runs nothing: "There is no region or site … matching 'APAC'
  in this store's serving records; regions: us-west, eu-west; …". A word that matches several values uses them all and
  says so ("chat" matched 2 pools: chat-70b, chat-eu).
- **The query layer's rules hold.** A window p99 is reported as best and worst windows, never averaged ("average TTFT"
  says why); exact request percentiles come from `request` records, in the pools the place covers, and are left out
  when grouping by a field requests don't carry (region). Missing data is said to be missing, not zero.
- **What it didn't understand is listed**, not dropped. A question with nothing to measure gets three saved queries and
  three example questions instead of an answer.
- **Drivers from another dataset are named, not mixed in**: "GPU temperature is in device records, not in these
  serving windows, so it is not compared here."

What it doesn't do: free-form language beyond that vocabulary, joins across datasets, or a cause. For questions
outside the vocabulary, an operator can turn on a model that writes the query (next section); the deterministic
interpreter stays the default, and comes first.

### Model-written queries (optional)

Off by default. When the operator turns it on, a question the patterns above do not understand (nothing they can
measure) goes to a model on any OpenAI-compatible endpoint, which writes **one query in this language**. The query is
parsed and checked like any other, runs on the same engine with the same budgets, and the answer is labelled
model-written, with the query shown so a person can check it.

```bash
# OpenAI
export OPENAI_API_KEY=…
fleetops query ask "which owners run the most placements" --store fleet-data \
  --llm-endpoint https://api.openai.com/v1 --llm-model gpt-5-mini --llm-key-env OPENAI_API_KEY

# a LiteLLM gateway (one of its model groups; a virtual key)
fleetops serve --tokens tokens.jsonl --llm-endpoint https://litellm.internal.example.com/v1 \
  --llm-model fleet-query --llm-key-env LITELLM_KEY

# a vLLM on this machine (http is allowed on localhost only; no key unless vLLM runs with --api-key)
fleetops query ui --store fleet-data --llm-endpoint http://127.0.0.1:8000/v1 --llm-model Qwen/Qwen3-32B
```

`fleetops serve` and `fleetops query ui` also read `FLEETOPS_LLM_ENDPOINT`, `FLEETOPS_LLM_MODEL`,
`FLEETOPS_LLM_KEY_ENV` and `FLEETOPS_LLM_MODE`; `fleetops query ask` takes the flags only. `--llm fallback` (the
default) calls the model only for questions the patterns don't understand; `--llm always` has it write every query.

**What is sent, and what isn't.** The model gets the question; the catalog of what the caller's store holds (dataset
and catalogued field names, types, units, flags, record counts, time ranges and how often each field is filled); the
query language; and a few saved queries as examples. **No record and no value from a record**: not a node, pod, pool,
tenant or log line, unless the person typed it into the question. Fields the catalog doesn't document stay home,
since a field name can be a value. A scoped token's catalog counts only its own records, and its query runs on its
scoped view, so a team never learns another team's coverage. The answer's sentences are written from the results by
fleetops, not by the model.

**What is checked.** The reply must be a JSON object with a `query` (text or tree), or `cannot`. It is parsed and
checked as any query; the engine's rules (no percentile of a percentile, no sum of a counter, budgets) apply when it
runs. An invalid query gets **one** retry with the error; a second invalid one means the question is not answered
(with `fallback`, the patterns' own answer and suggestions come back with a note). Nothing unchecked runs, and there is
no code in a query to run.

**The key.** `--llm-key-env NAME` names the environment variable that holds the key; it is read at each call, sent
only as the endpoint's bearer token, and never stored, logged, put in an error, written to output or sent to the
page. The endpoint must be https, or http on localhost; credentials in the URL, a query string and redirects are
refused. A call times out after 30 s and a reply over 256 KB is refused. A server that rejects JSON mode
(`response_format`) is asked again without it. With an egress allowlist set (`FLEETOPS_EGRESS_ALLOW`, or `--on-prem`),
the endpoint must be on it too, or the fallback is refused before anything is sent.

**Where it runs.** On the server or the CLI, never in the browser: the Ask box on a connected server shows a note when
the server has the fallback on (a flag only: no endpoint, model or key) and labels model-written answers; the hosted
demo and offline files never call a model. `fleet_ask` over MCP stays rules-only (an agent is already a model; give it
`fleet_schema` and `fleet_query`), and `run_command` refuses the `--llm` flags.

The output gains `generatedBy` (`llm` or `rules`) and `model` (`{ name }`, with `error` when the model could not
answer); a model-written answer has one run, `purpose: "model"`. With nothing configured, the output is unchanged.

Limits: one query per question (no joins beyond FOLLOW); the model may misread a question into a valid query that
answers something else, which is why the query is always shown and labelled; no streaming; the catalog of a store with
every dataset is about 20 KB of prompt.

## Findings: one shape across the tools

`fleetops data import findings FILE` reads a diagnostic command's `--json` output into `finding` records:
`{ t, severity: critical|high|warning|note, command, entity: { type, id }, title, action, evidence }`. It knows
`fleetops qos`, `disagg`, `impact` and `dra`, and `aiinfra inference vllm-preflight`, `sglang-preflight`, `keys`,
`policy`, `bom`, `drift`, `survive` and `exit`; any other JSON with a `findings` array whose items have a severity (or
level), a message (or summary, title, reason) and an action (or fix, advice) is read the same way. Items without a
severity or a message are skipped and counted, never guessed. Then `FROM finding` (or the `critical_findings` saved
query) is "what needs a person now" across every tool. On a fleetops server, findings are visible to infra-scoped
tokens only. `fleetops data export otel-metrics|datadog --out FILE` writes each command's current findings as gauges
for an OpenTelemetry collector or Datadog (docs/FINDINGS-METRICS.md in the repository).

## For agents

The order that costs the fewest tokens: `fleet_schema` (what the store holds) → `fleet_saved_query` (if one fits) →
`fleet_ask` (a plain-English question; read the queries it returns) → `fleet_query` (otherwise, or to refine what
`fleet_ask` wrote; `explain: true` to check a plan first) → the entity IDs in the rows → `fleetops impact` for the
action. Results come back with the query that ran, its clock, the columns with their units and grain, warnings, and
`status`. Results are read-only: an action still goes through the tool that gates it (gpu-health's approvals,
`aiinfra inference shift`).

## In the browser: Infrascry

[Intelligence Studio](STUDIO.md) runs on the same routes: what needs a person, the fleet map and the questions to start from, on the sample, your server (live or a past range) or a snapshot file, with every number linking here on the same source.

Infrascry, the query page (`aiinfra query ui`), runs queries and shows the results as a table, without the command
line. It is in three places, all the same page:

- **On the Pages site**, [hardikashah-eng.github.io/AIInfraTools/infrascry/](https://hardikashah-eng.github.io/AIInfraTools/infrascry/):
  the engine runs in the page on the synthetic demo fleet, and nothing is sent anywhere. **Your fleetops** connects
  the same page to your own server (below).
- **On your machine**: `fleetops query ui` serves it with the query API, and nothing else.
- **On the fleetops service**: `fleetops serve` serves it at `/query`.

```bash
fleetops query ui --store fleet-data                 # http://127.0.0.1:9401/query, this machine only
fleetops query ui --store /tmp/fq --demo             # the synthetic two-site fleet, to look around
fleetops serve --store /data --tokens tokens.jsonl   # the same page at /query on the fleetops service
fleetops query run xid_timeline --store fleet-data --html xid.html   # one result as a standalone page, to attach or share
```

The name is one constant (`NAME` in `src/query/page.mjs`); the commands stay `fleetops query …` and `aiinfra query …`.

- **Left:** the datasets with what this store holds of each (records, days, sources); one with nothing stored is
  greyed, "not in this store". Open one for its fields, type, unit and how often each is filled; a click puts the name
  in the editor. The **Saved queries** tab has a form for each saved query's parameters, Run, and Open in editor.
- **Editor:** Run (or Ctrl/⌘ + Enter), Explain (the plan, nothing scanned), the query clock `at` and max rows. An error
  names the line and column, and the editor selects the spot.
- **Results:** a table with each column's unit (a time column says UTC, as its cells show it), numbers right-aligned, missing values as *unknown* (not
  blank, not zero), `*.certainty` as observed / inferred / unknown badges. Click a header to sort. Click a node, GPU,
  pod, job or pool to add `| WHERE col = "value"` and run again. Above the table: the clock and what it was taken from,
  rows, records scanned, time, complete or truncated, and every warning. Export CSV or JSON. The query and its
  parameters are in the page's address, so a link reopens it (the token never is).

The page holds no data. It asks the API with a bearer token kept in that browser tab only, and its
Content-Security-Policy lets it run only its own script and talk only to its own server. Every value is put on the page
as text, so a log line with markup in it shows as text. `fleetops query ui` serves only the page and the query API: no
ingest, no agent, no other routes. Like `fleetops serve`, it refuses to listen beyond this machine without `--tokens`.
The side menu links to the other browser tools on the Pages site (the server doesn't host them).

### The hosted page and your own fleetops

On the Pages site, Infrascry starts on the **Demo fleet**: the query engine (`src/query/*.mjs`, the same code the
command line runs) and `examples/query/fleet.json` are built into the page with a store in memory
(`npm run build` in `fleetops/` writes `dist/infrascry/index.html`; CI checks it is up to date, and a test checks every
saved query gives the same rows in the page as on the command line). **Your fleetops** sends the same requests to a
server you name, with a read token kept in that tab only. The server has to allow the page's origin:

```bash
fleetops serve --store /data --tokens tokens.jsonl --cors-origin https://hardikashah-eng.github.io
fleetops query ui --store fleet-data --cors-origin https://hardikashah-eng.github.io      # on your laptop: http://localhost:9401
FLEETOPS_CORS_ORIGINS=https://hardikashah-eng.github.io,https://grafana.example.com fleetops serve …
```

- CORS is **off** unless `--cors-origin` (repeatable) or `FLEETOPS_CORS_ORIGINS` (comma-separated) names an origin.
  Only exact origins: `*` is refused at startup, since any site could then use a signed-in token. It applies only to
  the `/api/fleet-query` routes; the preflight allows `GET`, `POST`, `Authorization` and `Content-Type`, and every
  answer carries `Vary: Origin`. Tokens and tenant scoping are unchanged: the page still sends a token, the server still
  checks it.
- A page on https can call a server on `localhost` (browsers treat it as secure); when the browser asks first
  (`Access-Control-Request-Private-Network: true`), an allowed origin gets `Access-Control-Allow-Private-Network: true`.
  Any other server has to be https for an https page to reach it.
- The hosted page's policy (a `<meta>` Content-Security-Policy) lets it connect only to `https:` servers and
  `http://localhost` / `http://127.0.0.1`; in Demo mode it makes no request at all.

### The API

On `fleetops serve` and `fleetops query ui`, role `read`, every call audited:

| Route | Body / returns |
|---|---|
| `POST /api/fleet-query` | `{ query: "text" \| {tree}, at?, maxRows?, maxScan?, deadlineMs?, explain? }` → what `query run --json` returns |
| `GET /api/fleet-query/schema[?dataset=X]` | what `query schema --json` returns |
| `GET /api/fleet-query/saved` | the saved queries and their parameters |
| `POST /api/fleet-query/saved` | `{ name, params?, at?, maxRows? }` → a saved query's result |

A bad query is a 400 with `{ error, line, column }`; running out of a budget is a 422, never a partial result; a body
over 64 KiB is a 413. The budgets are the command line's, and a caller can only lower them.

**Per-tenant scoping.** A token scoped to namespaces, owners, pools or clusters queries a view of the store that holds
only its tenant's records, applied to every record before the query sees it (the same rule as `/api/query`). Filters,
aggregates, FOLLOW hops and the schema's coverage counts are all built from those records. A hop to a record the token
may not see is *unknown*, exactly like a hop to a record that is not there, so a query cannot be used to learn that a
hidden record exists. GPU samples, logs, inventory and findings are infrastructure: an infra-scoped token sees them, a
team token does not. A scoped token is not told the store's path.

**Grafana.** With the Infinity data source (as `deploy/grafana-dashboard.json` uses), a saved query becomes a table
panel:

```text
Type: JSON · Parser: Backend · Source: URL · Method: POST
URL: http://fleetops:9400/api/fleet-query/saved
Headers: Authorization: Bearer <read token>, Content-Type: application/json
Body: {"name": "pools_over_ttft", "params": {"target_s": 1}}
Rows/root: rows
```

## What it is not (yet)

- Read-only, one process. Scoped per tenant on the server (see [The API](#the-api)), but the scoped view filters as it
  scans, so a team token's query reads as much of the store as an unscoped one.
- No `CORRELATE` (a time-window join between two datasets), no streaming or saved alerts, no approximate aggregates.
- `query ask` understands a fixed vocabulary, not any sentence; `DRIVERS` compares fields of one dataset's series.
- Percentiles over raw values only; the hourly rollups are not used for percentiles.
- One process over the existing stores. A distributed backend (ClickHouse) only if a measured workload needs it.

- The hosted page's Demo fleet is synthetic. Connect needs a server that allows the page (`--cors-origin`).

Follow-ups: `CORRELATE … WITHIN`, rollup-aware percentiles from histogram buckets, and pushing the tenant filter down
to the Parquet backend.

## Data scope: live and historical investigations

The **Data scope** panel above Ask applies to plain English, FleetQL, Explain and
saved queries. Select Query/latest record (the original offline behavior), a rolling
live window (15 min, 1 h, 24 h, 7 d), or an explicit custom UTC range. A selected
range replaces any query/question time clause; From is inclusive and To exclusive.
Live fixes a new wall-clock range on each run, not a streaming subscription.
Use **Refresh data & rerun** to query newly ingested records. The demo is historical;
custom dates default to its last day. Select infrastructure region, serving region,
site, serving pool and service type/workload class. Values come from the read
token's visible records in a bounded sample, so the catalog can be incomplete.

The server applies filters to root records before aggregation, degradation analysis,
and explicit FOLLOW stages. Infrastructure region is a node's region (or an
explicit infrastructureRegion on serving records); serving region is the serving
record's region, or its explicit servingRegion. For a request that names a pool,
serving-region and service-type attribution use only matching values observed in
the preceding hour; conflicting values are unknown. Hardware record region can
come from the node inventory at event time; a workload class/pool from an observed
holder. Unknown/inferred labels are excluded, and when all candidate records
are unknown the query refuses to answer. Scope is **not** an authorization
mechanism: token visibility applies first. Scope details and the effective UTC
range are shown with answers and included in JSON exports. Replaying generated
queries requires the same scope; the time clause is included in effective query
results but dimensions are separate typed context, not concatenated query text.

### Feed the selectors with real data

Use Prometheus target labels `site`, `pool` (or `llm_isvc_name`),
`serving_region` (or `region`), `infrastructure_region`, and `service_type`
on vLLM metric series. Use stable, preferably globally unique pool/node identities
across sites. Streaming remote_write and the historical Prometheus range pull
preserve these labels rather than adding an inferred geography. Kubernetes node
inventory imports preserve `topology.kubernetes.io/region`. Explicit service
types can be e.g. chat, coding-agent, embedding, report-generation; placement
class can be inference/batch. These are source labels, not guesses from names.

For an import from a saved scrape:
```sh
fleetops data import vllm after.prom --before before.prom --pool chat-eu \
  --site eu1 --region eu-west --infrastructure-region eu-central \
  --service-type chat --t 2026-12-01T10:00:00Z --store fleet-data
```
For existing Prometheus history, `fleetops pull` imports a bounded range; for an
exported JSON range, `fleetops data import prom-range FILE --field ttftP99`
also accepts the same labels as options. See [INSTALL.md](INSTALL.md) for the
remote_write and OTel endpoints. Filters require collected labels or verified
relationships; unsupported service data does not become zero. No new telemetry
adapter is implied by a selector.

### API

All existing query POST routes accept optional `scope`:
```json
{"question":"What is the TTFT?", "scope":{"from":"2026-12-01T00:00:00Z","to":"2026-12-02T00:00:00Z","servingRegion":"eu-west","serviceType":"chat"}}
```
POST the example to `/api/fleet-query/ask`. The same scope works with
`/api/fleet-query` (text or JSON tree) and `/api/fleet-query/saved`.
`POST /api/fleet-query/scope` accepts a date-only scope and returns bounded visible
selector values. The versioned query tree is unchanged; scope is an optional
HTTP/engine context. Scope selection is currently for the browser and HTTP API;
CLI/MCP retain their existing explicit query syntax and permissions.


### Choose your source: live, historical, or offline

Infrascry's hosted and standalone browser page now helps a non-expert start
with **Connect fleet**, **Open offline file**, or **Try sample data**. Connecting
a fleet uses its existing read-only server API; the **Time range** selector
offers live rolling wall-clock ranges and historical date/time ranges (UTC).
The default connected range is the last hour; click **Refresh & rerun question**
to update coverage and run against freshly collected data. The overall coverage
line reports observed timestamps, not a guarantee that every dataset is complete.
If no latest data is collected, select historical dates rather than treating
the result as zero. Pick a suggested question or type your own; the advanced
FleetQL editor is collapsed until needed. Plain-English support is deterministic,
limited to supported question patterns, and does not depend on an LLM.

To investigate without a network connection, first export a **normalized** JSON
snapshot on a trusted machine with authorized filesystem access:

```sh
fleetops query snapshot --store /data --from 2026-12-01T00:00:00Z \
  --to 2026-12-02T00:00:00Z --out investigation.json
```

This is an administrator's local export, not a public API. The time interval is
inclusive at the start and exclusive at the end. Export includes raw normalized
records (potentially sensitive identifiers, logs and traces); review and redact
as appropriate before sharing. The command refuses empty, oversized or invalid
snapshots and will not overwrite an existing output. The browser accepts up to
10 MiB and 50,000 records; the export uses a conservative size budget. Include
enough preceding inventory/placement records for event-time joins.

Save `fleetops/dist/infrascry/index.html` from the repository/build and open that
file in a browser (or use the hosted page while online). Select **Open offline
file**, choose the JSON, and use the same selectors, saved queries, and Ask.
The file is parsed locally into a separate memory store; no network query or
upload occurs in offline mode. No snapshot content is saved in browser storage;
changing sources clears the snapshot and results. Reload requires reopening
the file. Local snapshot questions are not put in the shareable URL. The sample
fleet remains separate. Live intervals are disabled for frozen snapshots;
choose a historical range or relative to the latest record instead. This workflow
does not parse arbitrary Prometheus/CSV files directly; use FleetOps adapters to
normalize those first. Large exports belong in a local FleetOps store served by
`fleetops query ui`. The server's own /query page uses its attached store rather
than a browser upload. The CLI snapshot command does not enforce tenant ACLs:
only authorized administrators with store access should use it.
