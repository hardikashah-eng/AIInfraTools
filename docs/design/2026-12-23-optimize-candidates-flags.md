# fleetops optimize candidates: a `--max-attempts` or `--target` it can't use is exit 2, not a wrong candidate

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`fleetops/tools/cmd/rollout.mjs` read both flags of `optimize candidates` with `+v` and no check:

```js
maxAttempts: o['max-attempts'] ? +o['max-attempts'] : 2
target: o.target ? +o.target : 0.99
```

`--max-attempts` is the retry cap. `fromRetryStorms` (`fleetops/src/optimize.mjs`) counts attempt `i` (from 0) of a
job as avoidable when `i >= maxAttempts`, and `fleetops/docs/OPTIMIZE.md` says "the first attempts still run". On a
store with 2 jobs × 3 failed attempts of 1 h on 4 GPUs (the fixture in the new test), on main, all exit 0:

| flag | retry-cap candidate |
|---|---|
| (none) or `2` | $176/week, "capping at 2 attempts … avoids 2 attempts, 8 GPU-hours" |
| `abc` | $0/week, "capping at NaN attempts", `"maxAttempts": null` (`i >= NaN` is always false) |
| `0` or `-1` | $528/week: every attempt, the first included, counted as savings |
| `1.5` | the cap of 2, but the text and the plan's webhook say 1.5 |
| bare `--max-attempts` | `+true` = 1, a cap the person did not give |

`--target` is the SLO attainment FleetScope's optimizer must keep (`s.slo >= opt.target`,
`fleetscope/src/optimize.js`), a fraction. `abc` (NaN) or `99` (a percentage) can never be met, so the optimizer's
feasibility step keeps growing the pool that breaks first (×1.25 a step) for up to 40 evaluations. With `--graph` set to
the `burst` template with `on` at 12 instances (as in `fleetops/tests/optimize.test.mjs`), `--target 0.95` answers in a
few seconds; `--target abc` and `--target 99` gave no answer within 60 s (`timeout 60`, exit 124), and one
`--target abc` run held 4.7 GB of resident memory after about 8 minutes, when it was stopped.

## Fix

`candidateFlagError(o)` in `fleetops/tools/cmd/rollout.mjs`, run with the existing `priceFlagError` before anything is
read or written:

- `--max-attempts`: digits only, value 1 or more (`1` means no retries).
- `--target`: a plain decimal above 0 and at most 1 (`0.99`, `.9`, `1`).

A failure prints `fleetops optimize candidates: --max-attempts takes … (got "abc")` (or `(no value)`) on stderr,
nothing on stdout (`{"error": …}` with `--json`), exit 2, and writes no `--out` file. The reads now test
`!== undefined` rather than truthiness, which only matters for values the check already refuses.

## Trade-offs and assumptions

- **Same printer as `--price`.** The command already reports a bad `--price` through the file's local `usage()`
  (no `error: ` prefix). The new flags use it too, so one command keeps one error format, rather than `usageError`
  from `common.mjs`, which the entry point prints as `error: …`. Exit code and `--json` body match either way.
- **`--target 1` is accepted.** It is a fraction someone may mean ("every request"); a graph that can't reach 100%
  still makes the optimizer search for a long time, as any unreachable target does. Bounding that search is a
  separate change in FleetScope's optimizer, which the browser editor shares.
- **`--target 0` is refused.** Any graph meets it, so the "cheapest graph that meets the target" is the smallest one
  the optimizer can trim to, which no one means by an SLO target.
- **Checked only in `optimize candidates`.** `optimize plan`'s `--save-pct` and `--baseline-weekly`, and
  `optimize verify --days`, are still read with `+v`; see the PR's notes.
