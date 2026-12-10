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
and the `fleet-query` skill.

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

## Findings: one shape across the tools

`fleetops data import findings FILE` reads a diagnostic command's `--json` output into `finding` records:
`{ t, severity: critical|high|warning|note, command, entity: { type, id }, title, action, evidence }`. It knows
`fleetops qos`, `disagg`, `impact` and `dra`, and `aiinfra inference vllm-preflight`, `sglang-preflight`, `keys`,
`policy`, `bom`, `drift`, `survive` and `exit`; any other JSON with a `findings` array whose items have a severity (or
level), a message (or summary, title, reason) and an action (or fix, advice) is read the same way. Items without a
severity or a message are skipped and counted, never guessed. Then `FROM finding` (or the `critical_findings` saved
query) is "what needs a person now" across every tool. On a fleetops server, findings are visible to infra-scoped
tokens only.

## For agents

The order that costs the fewest tokens: `fleet_schema` (what the store holds) → `fleet_saved_query` (if one fits) →
`fleet_query` (otherwise; `explain: true` to check a plan first) → the entity IDs in the rows → `fleetops impact` for the
action. Results come back with the query that ran, its clock, the columns with their units and grain, warnings, and
`status`. Results are read-only: an action still goes through the tool that gates it (gpu-health's approvals,
`aiinfra inference shift`).

## What it is not (yet)

- Local and read-only. There is no REST endpoint and no tenant-scoped query on the fleetops server yet: scoping joins
  per tenant (a team token following a GPU to another team's pod) needs its own design and tests before it ships.
- No `CORRELATE` (a time-window join between two datasets), no streaming or saved alerts, no approximate aggregates.
- Percentiles over raw values only; the hourly rollups are not used for percentiles.
- One process over the existing stores. A distributed backend (ClickHouse) only if a measured workload needs it.

Follow-ups: `CORRELATE … WITHIN`, server mode with per-tenant scoping at every scan and FOLLOW step, rollup-aware
percentiles from histogram buckets, and a query page in the browser tools.
