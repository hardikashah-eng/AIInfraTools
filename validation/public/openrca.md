# OpenRCA Bank: root-cause accuracy against the published RCA-agent

[OpenRCA](https://github.com/microsoft/OpenRCA) (Microsoft, ICLR 2025) gives a system's telemetry and tasks with known
answers: within a 30-minute window, which component failed, why (one of OpenRCA's reason labels) and when (within a
minute). This page measures `fleetops` on the **Bank** system: 136 tasks over 21 days, 14 components (Tomcat, MG, IG,
apache, MySQL, Redis), 8 fault types. It scores the answers the way OpenRCA does and scores the published RCA-agent's
archived answers for the same tasks (`rca/archive/agent-Bank.csv`) the same way.

## How to run it

The telemetry is a Google Drive folder (linked from OpenRCA's README) that a script can't fetch without a browser
session. With the Bank folder downloaded (`record.csv`, `query.csv`, `telemetry/<day>/{metric,trace,log}`):

```bash
fleetops data import openrca dataset/Bank --store s --labels-out labels.jsonl --baseline rca/archive/agent-Bank.csv
fleetops rca eval --store s --labels labels.jsonl
node validation/public/validate.mjs --data C:\datasets --only openrca   # finds openrca/dataset/Bank/Bank under --data
```

The importer reads the raw CSVs, or the per-minute rollups the dataset download script writes. Its output:
- per-component KPIs, only the ones that name a fault (CPU, memory, JVM heap and CPU, disk I/O, file system, network);
- span count and p95 latency per component and minute;
- log lines and error lines per component and minute;
- the service tests' success rate and latency.

The labels are the tasks. Each window is the one the instruction names (all 136 are 30-minute blocks); its failures are
the `record.csv` rows inside it (18 windows hold two). Each task asks for some of the time, component and reason.

## Results

The numbers below come from the rollups of the full Bank telemetry made on 2026-12-13: span and log rollups for all 21
days, and container and host KPIs for the 15 minutes either side of each labeled failure. The validation step re-runs
this on the raw telemetry.

| | Mean task score | Fully correct | Component | Reason | Time (±1 min) |
|---|---:|---:|---:|---:|---:|
| **fleetops `component-fault`** | **0.367** | **25%** | **47%** (39 of 83) | **29%** (25 of 86) | **34%** (32 of 93) |
| Published RCA-agent (archived answers) | 0.222 | 15% | 27% (22 of 83) | 26% (22 of 86) | 19% (18 of 93) |

The share columns count scoring points: a task asks for some elements, of one or two failures. The archive's own
`score` column averages 0.2255; scoring its answers again here gives 0.222.

The gain holds on both kinds of task:
- single-failure tasks: 0.376 against 0.220 (118 tasks);
- two-failure tasks: 0.310 against 0.231 (18 tasks).

Component, by fault type (the first failure of each task that asks for the component):

| Fault | Tasks | Asked | fleetops | RCA-agent |
|---|---:|---:|---:|---:|
| high CPU usage | 33 | 18 | 13 | 8 |
| network packet loss | 30 | 17 | 4 | 2 |
| network latency | 28 | 17 | 1 | 1 |
| high disk I/O read usage | 18 | 12 | 8 | 6 |
| high memory usage | 11 | 3 | 2 | 2 |
| JVM Out of Memory (OOM) Heap | 8 | 2 | 2 | 0 |
| high disk space usage | 5 | 1 | 0 | 0 |
| high JVM CPU load | 3 | 1 | 1 | 0 |

What carries it (the same tasks, scored with only some of the telemetry):

| Telemetry | Mean task score | Component | Reason | Time |
|---|---:|---:|---:|---:|
| all | 0.354 | 43% | 29% | 36% |
| KPIs only | 0.373 | 48% | 30% | 37% |
| spans and logs only | 0.095 | 7% | 0% | 18% |

These use a 30-day calibration range, so "all" differs slightly from the table above (7 days).

The host and container KPIs carry it. Spans cover only Tomcat, MG, IG and four Docker hosts, never apache, MySQL or
Redis. Log error counts move with request volume more than with faults.

## What the evaluation found, and what changed

1. **Nothing in fleetops could read service telemetry.** The rules read GPU devices, jobs, serving pools, fabric and
   storage. There was no record kind for a service's or host's KPI series, so `rca diagnose` had nothing to rank in a
   microservice system and found no cause.
   - **Fixed:** a `metric` record kind (`{ component, metric, family, value }`, shared with RCAEval), an OpenRCA importer, and a
     `component-fault` rule.
2. **A plain "largest deviation" ranking is wrong most of the time.** The first version ranked components by their
   largest robust z-score in the window. It found the component 9% of the time:
   - MySQL has 130 KPIs, so one of them always moves;
   - a disk series flat at zero makes any blip look infinitely unusual.

   **Fixed:** three changes, each measured on these tasks.
   - Calibration: each change is ranked against the same series' changes in its other windows, so a series' routine
     bursts score low. Component accuracy went to 29%.
   - Many series: the best of a family's m series counts as pct^m (Šidák), because a host with six disk series has six
     chances to look unusual. Component accuracy went to 31%.
   - A history-based scale floor and a smoothed share, with ties broken by how far a change exceeds the series'
     largest past change. Component accuracy went to 45% (47% after the onset fix below).
3. **Onsets were a minute early.** The point before a step has mostly post-step points among its next five, so it
   tied with the step and won. **Fixed:** the change must start at the point itself (the smaller of the point's shift
   and the next points' median shift).
4. **Network faults have no reason here.** Latency and packet loss move the same KPIs in Bank (TCP FIN-WAIT, packets),
   and neither span latency nor error counts tell them apart. The rule says "network (latency or packet loss)" and gives
   no reason, rather than picking one. That costs most of the 59 network tasks' reason points. Guessing "packet loss"
   for all of them would score higher, but it would be a guess.

## Limits

- **The KPI windows.** The bundle behind the numbers above has container and host KPIs only for the 15 minutes either
  side of each true failure. Every component has KPIs in every window, so this tells the ranking nothing about which
  component failed. It does narrow the time search slightly, to the part of the 30-minute window with data, and the
  KPI calibration windows are the other failures' windows rather than normal days. The validation step on the raw
  telemetry has neither limit.
- **Calibration uses windows on both sides.** It uses the series' windows before and after the incident (7 days each
  side by default): a postmortem setting. During a live incident only the earlier windows exist.
- **Two failures in one window.** The two top components are given in onset order. The two failures are not separated
  beyond that.
- **Bank only.** Telecom and Market use other KPI names; the family map (`KPI_FAMILIES` in
  `fleetops/src/adapters/openrca.mjs`) needs their names before they are scored.
- **Not comparable to an LLM agent run today.** The RCA-agent row is OpenRCA's archived run, not a run of a current
  model.
