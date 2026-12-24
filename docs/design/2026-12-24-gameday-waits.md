# fleetops gameday and inject: a wait they cannot read is a usage error

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`fleetops gameday PLAN.json --live` (`fleetops/tools/cmd/incidents.mjs`) runs a plan of fault injections on a test
cluster one after another, waiting `--cooldown` seconds (else the plan's `cooldownS`, else 900) between faults; each
step holds its fault for the step's `forS` seconds (else 300). `fleetops inject FAULT --live --for S` does the same for
one fault. None of these waits was checked: `--cooldown` became `+o.cooldown`, `--for` became `+o.for`, and `cooldownS`
and `forS` went in as written. Each ends in `setTimeout(ms)` (`gameday` itself, and `run()` in
`fleetops/src/inject.mjs`). Node's `setTimeout` treats a delay that is NaN, negative or below 1 as 1 ms ([Node.js
timers docs, `setTimeout`](https://nodejs.org/api/timers.html#settimeoutcallback-delay-args), from memory; measured
here on Node 22: `setTimeout(f, NaN)` fires after about 1 ms), so an unreadable wait became no wait, exit 0.

Reproduced on main with a fake `kubectl` on `PATH` that writes a timestamp per call, an allowlist of two test nodes
and a plan of two `cordon` steps held 1 s each (gap = uncordon of step 1 to cordon of step 2):

| input | main |
| --- | --- |
| `--cooldown 3` | "cooling down 3 s", gap 3.016 s (correct) |
| `--cooldown abc` | "cooling down NaN s", gap 0.008 s |
| `--cooldown -5` | "cooling down -5 s", gap 0.008 s |
| `--cooldown` (no value) | `+true` = 1: "cooling down 1 s", gap 1.008 s |
| plan `"cooldownS": "15m"` | no cooldown (`"15m" * 1000` is NaN) |
| step `"forS": "abc"` | fault reverted 13 ms after it was applied; the `injection` label still records the step |
| `inject cordon --for abc` | same: applied and reverted back to back |

The cooldown is the settling time between faults on a real cluster: without it the second fault starts while the
first one's effects (a drained node, a recovering NCCL job) are still in the metrics that `gameday` then scores.
A fault held for milliseconds may not reach the collectors at all, and the run still reports it as injected.

## Fix

Two checks in `incidents.mjs`, run before any fault and in a dry run too, so a plan is caught before `--live`:

- `gamedayFlagError(o, plan)`: `--cooldown` must be something `dur()` reads (`900`, `900s`, `15m`, `1h`; `0` means no
  cooldown, as before); the plan's `cooldownS` must be a number of seconds, 0 or more; each step's `forS`, when
  given, must be a number of seconds above 0. A number or a string of digits is accepted for the plan fields, since
  `setTimeout` read a digit string the same way before.
- `injectFlagError(o)`: `--for` must be something `dur()` reads, above 0.

Each problem prints `fleetops gameday: …` / `fleetops inject FAULT: …` to stderr (or `{"error": …}` on stdout with
`--json`, the pattern of `kernels`, `logs` and `data import`) and sets exit code 2. Usable values are converted once
(`dur()` for the flags, `+` for plan fields) so the label's `forS` is a number.

## Trade-offs and assumptions

- `--cooldown` and `--for` now also take a duration (`15m`). That widens what they accept; every value that worked
  before still means the same seconds. The help still shows `--cooldown 900` and `[--for S]`.
- A step `"forS": 0` was read as the 300 s default (`0 || 300`); it is now an error, since a zero-length fault is
  not something a plan should ask for by accident, and a silent 5-minute fault is the worse surprise.
- A bare `--cooldown` was 1 s; it is now an error (a lost argument, not a request for 1 s).
- `--cooldown` is checked before the plan is read; the plan fields after it is parsed, before any step is prepared.
  A plan that is not a list of steps (or `{ "steps": [...] }`) is now a usage error rather than a `TypeError`.

## Not changed

- Two live steps that start within the same second get the same `injection` id (`inj-FAULT-<epoch s>` in
  `inject.mjs`). Seen during the reproduction with sub-second steps; real steps are minutes apart. Separate change.
- `incidents.mjs`' other number flags (`rca bench --min-top1/--min-top3`, `pull`/`backtest --step`) take values the
  same unchecked way; `--min-top1 abc` makes the bar check compare against NaN, which always passes. Separate change.

## Tests

`fleetops/tests/gameday-waits.test.mjs` (fake `kubectl`, nothing real touched): unusable `--cooldown`, plan
`cooldownS`/`forS` and `inject --for` values are exit 2 with the value named and no `kubectl` call or label; the
`--json` error shape; `--cooldown 1s` waits at least 0.9 s between faults and `inject --for 1s` holds the fault at
least 0.9 s; the checks accept `0`, `900`, `15m`, `1.5` and digit strings. Tests 1 to 4 fail on main (exit 0, faults run).
