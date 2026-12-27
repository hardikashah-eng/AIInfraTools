# FleetScope optimiser: stop growing a pool that no longer changes anything

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`optimizeIter` in `fleetscope/src/optimize.js` starts with a feasibility step: while the targets are missed, grow the
pool that breaks first (or, with no bottleneck, the largest pool) by 25%, for up to 40 steps or the simulation budget.
Nothing checked whether growing helped. When it didn't, the pool grew 1.25^40 ≈ 7,500 times and each simulation grew
with it. The same code runs in `fleetops optimize candidates --graph` (`fromFleetScope`, default target 0.99) and in the
editor's Plan → Optimise ("Find the cheapest setup").

The `infeasible` result also showed the runaway graph as "the closest found", with **Apply to the canvas** offering
changes such as "On-prem H100: instances 4 → 39484".

Reproduced on main (`O.optimizeIter` on the built-in templates, one process each):

| Template, target | What growing did | Result on main |
| --- | --- | --- |
| Coding agent fleet, 99% or 100% | SLO 98.53% from 55 on-prem H100s on, exactly | past 18,800 instances, 2.5 GB RSS, still running after 107 s |
| Cross-site P/D split, any of 90–100% | SLO 35.09% from the start, exactly | `infeasible` after 40 steps at 71,718 decode instances |
| Two neoclouds, 90–100% | SLO 76.19% from 35 Cloud A H200s on | `infeasible` after 40 steps, 20–24 s, or past 25 s |
| Hybrid chat burst, 95% with an 80% N-1 floor | SLO 100%, N-1 SLO 24.9% once on-prem (the grown pool) is the largest, which the N-1 check takes down | `infeasible` after 544 s and 4.6+ GB at 39,484 on-prem H100s ($110,555/h), N-1 still 24.9% |
| On-prem disaggregated, 95% with an 80% N-1 floor | SLO 100% from 5 prefill instances, N-1 SLO 0% | killed by the kernel for lack of memory (15 GB machine, three runs at once) |
| Replay an agent log, 100% | SLO 99.80% from 15 instances on | `infeasible` after 263 s at 31,587 instances ($44,222/h) |

`fleetops optimize candidates --store S --graph agent.json` (the agent template, default target) did not finish in 30
s on main.

## Fix

The simulator is deterministic, so an outcome that is *exactly* the same after a growth step means the grown pool no
longer limits anything that is measured. The feasibility loop now compares each step's outcome (SLO attainment, N-1
SLO, residency breaches and the first bottleneck's pool) with the step before. After `FLAT_STEPS = 3` such steps in a
row on the same pool (about 2× its size), it stops, returns the graph from before the flat run with status `stalled`
and a `stalled` field (`pool`, `name`, `size`, `slo`, `n1`), and yields a progress line saying so. The editor's result
card names the pool and the size past which it changes nothing; `fromFleetScope` still returns no candidate for a
result that misses the target, as it did for `infeasible`.

### Why exact equality, and why three steps

- An "is it improving?" rule would stop reachable targets: on the agent template the SLO falls from 46.5% to 30.0% on
  the first step before reaching 96.1% on the third; on Two neoclouds it stays below its first-step 71.8% for three
  steps (69.7%, 70.4%, 70.6%), then reaches 71.9% and 76.2%. Exact equality never fires on such noise.
- Every flat run measured stayed exactly flat as far as it was run: to the 40-step limit on Cross-site P/D split,
  Training shares the link, Two neoclouds, Hybrid chat burst with the N-1 floor and Replay an agent log at 100% (the
  final `infeasible` result has the same SLO and N-1 as the first flat step), and to 422 instances (18 steps) on the
  agent template. So three steps lose nothing there.
- 3 is a judgement call, not a sourced constant: one or two equal steps could in principle precede a threshold effect;
  three steps (×1.95) keep the cost small (at most three extra simulations, each at most twice the pool size).

## Checked

A matrix of 96 runs, main against this branch: the eight built-in templates × targets 90/95/99/100% × {plain,
GPU swaps (H100/H200/B200, budget 70), 80% N-1 floor (budget 60)}, 25 s limit per run.

- All 32 runs that met their target on main return the identical status, evaluation count, result and changes.
- The 12 Blank canvas runs throw on both (no pool to grow; see below).
- The other 52 now end `stalled` within 4–13 simulations and 14 s; on main 28 of them ended `infeasible` after 40
  steps (4–24 s) and 24 ran past 25 s.

Regression tests: `fleetscope/tests/optimize-growth-stall.test.mjs` (stalled status and pre-flat graph on the
Cross-site P/D split template, bounded growth on the agent template at 100% and 99%, and the agent template at 95%
unchanged). The first two fail on main within seconds: the helper fails a test as soon as a growth step passes 1,000
instances.

## Trade-offs and assumptions

- The search still grows only the bottleneck pool (or the largest). Where growing another pool would help, as in the
  N-1 case above, it now stops quickly instead of running away, but it still doesn't find that setup. Out of scope.
- The `stalled` graph is the one from before the flat run, not the cheapest graph with the same SLO seen during growth
  (Replay an agent log at 100% reports "past 15" though 9 instances gave the same SLO). Same as `infeasible`'s
  "closest found".
- A new `status` value (`stalled`) where `infeasible` was returned before. No `--json` schema covers the optimiser's
  result (`optimize candidates` drops unmet results); the editor handles both.
- Tested on synthetic template traffic only; no real-trace graph was run.

## Not changed

Trim, GPU swap and router steps; `capacityPlan`; `migPlan`. `fleetscope/dist/index.html` is rebuilt (it inlines
`optimize.js` and the result card); the skill copies of `optimize.js` and `index.src.html` are regenerated.

## Also found, not fixed

Optimise on the Blank canvas (or any graph with no pool) throws `Cannot read properties of undefined (reading 'cfg')`
in the feasibility step, on main and here.
