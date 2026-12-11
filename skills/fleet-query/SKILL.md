---
name: fleet-query
description: Answers questions about a GPU and inference fleet from one fleetops store, read-only, instead of choosing among many tool commands. Lists what the store holds (datasets for GPU samples, kernel and NVSentinel logs, placements, serving and flow-control windows, KV-cache tiers, gateway spend, jobs, fabric ports, requests, findings), runs saved questions (hottest GPUs, faults by node, a GPU's blast radius, XID timeline, pools over a TTFT target, shed by priority band, KV tier pressure, slow request stages, spend by model, failed jobs by cause, noisy ports, critical findings), and runs any other query as text or a JSON tree, following a row to the pod, GPUs, node or pool it names at that moment. Use when asked what is wrong in the fleet, which workload a GPU fault hit, where latency or cost went, or anything that spans several data sources.
license: Apache-2.0 (see LICENSE.txt)
---

# Fleet query

One read-only query layer over a fleetops store. Requires Node.js 22+. The tool is
`scripts/fleetops/tools/fleetops.mjs` (below: `F`). Every command takes `--store DIR` and `--json`.

## The order that costs the fewest tokens

1. **What can be answered here.** `node F query schema --store DIR --json`. A dataset under `absent` has nothing stored:
   say so; don't answer from it. Field `fill` says how often a field is present.
2. **A saved query, if one fits.** `node F query saved --json` lists them; run one with
   `node F query run NAME --param k=v --store DIR --json`.
3. **Otherwise a query.** `node F query run --store DIR --query '…' --json`, or the JSON tree with `--tree '{…}'`.
   Add `--explain` to check the plan without scanning.
   For a simple question, `node F query ask "What is the TTFT in EU?" --store DIR --json` (MCP `fleet_ask`) writes the
   queries itself, with no model: it returns `answer`, `interpretation`, `unknown` and `runs` (each query as text and
   tree, with its result). Read the queries before repeating the answer; refine one with `query run` for anything
   more. It never guesses a name: when nothing matches it runs nothing and says what the store holds.
   `DEGRADATIONS ttftP99 BY pool` finds when a series rose above its baseline; `DRIVERS ttftP99 FROM running, islMean
   BY pool` says which fields moved with it (correlation, not cause).
4. **Act through the gated tools.** Rows carry node/GPU, pod and pool names: pass them to
   `node F impact TARGET --store DIR --json` for the blast radius and the one action, which a person takes through
   gpu-health's approvals. A query never changes anything.

No store yet? `node F query demo --store /tmp/fq --json` loads a synthetic two-site fleet; say that it is synthetic.

For a person who wants to look for themselves: Infrascry, the query page (`node F query ui --store DIR`), serves at
http://127.0.0.1:9401/query (datasets and coverage, saved-query forms, an editor, results as a sortable table with CSV
and JSON export); https://hardikashah-eng.github.io/AIInfraTools/infrascry/ is the same page on a synthetic demo fleet
in the browser; and `node F query run … --html FILE` writes one result as a standalone page. Suggest these; don't
start a server on someone's behalf.

## Ten queries

```text
FROM log | SINCE 24h | WHERE severity = "hard" | SUMMARIZE n = count() BY node, code | SORT n DESC
FROM log | SINCE 24h | WHERE contains(code, "XID") | FOLLOW holder AS h | SELECT t, node, code, h.pod, h.certainty
FROM log | SINCE 24h | WHERE node = "gpu-07" | FOLLOW holder AS h | FOLLOW gpus AS g | SELECT t, code, h.pod, g.gpu
FROM device | SINCE 1h | SUMMARIZE hot = max(tempC), p = max(powerW) BY node, gpu | SORT hot DESC | LIMIT 10
FROM serving | SINCE 6h | WHERE ttftP99 > 1 | SUMMARIZE windows = count(), worst = max(ttftP99) BY pool
FROM request | SINCE 6h | SUMMARIZE p99 = p99(ttft), q = p99(stages.queue) BY pool
FROM flow | SINCE 24h | SUMMARIZE shed = sum(shed), arr = sum(arrivals) BY pool, priority | EXTEND share = safe_ratio(shed, arr)
FROM memtier | SINCE 24h | EXTEND used = safe_ratio(usedBytes, capacityBytes) | SUMMARIZE peak = max(used) BY server, tier
FROM job | SINCE 7d | WHERE status IN ("failed", "timeout") | SUMMARIZE n = count() BY cause
FROM finding | SINCE 7d | WHERE severity IN ("critical", "high") | SELECT t, command, entity.id, title, action
```

## Rules to repeat to the user

- **Missing is unknown, not zero.** Comparisons with a missing value fail, aggregates skip it and `warnings` say how
  many. Report a gap as a gap.
- **The clock.** `SINCE` counts back from `clock.at`: by default the dataset's latest record, not now. Say which.
- **Window percentiles.** `ttftP99` is already a p99 per window: the engine refuses `p99()` or `avg()` of it. Use
  `max()`, or `FROM request` for a true percentile.
- **Counters.** `eccDbeTotal`, port errors and KV `hitTokens` are running totals: use `max - min` per series, never `sum`.
- **Grain.** After `FOLLOW gpus`, each row repeats once per GPU; `count_distinct` the root, don't sum it. Each result
  says its `grain`.
- **Certainty.** Followed objects say `observed`, `inferred` or `unknown` and `via`. Never present an inferred holder as
  fact, and never pick one of several `candidates`.
- `status: "truncated"` means more rows matched than came back: summarize or filter.

Reference: [QUERY.md](references/QUERY.md) (the language, the tree, FOLLOW, saved queries, findings).
