# fleetops rollout plan / optimize plan: a `--bake` they can't read is exit 2, not a rollout with no bake

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

The bake time is the wait between applying a wave (or an optimization stage) and judging it. Both `advance` loops
check it the same way (`fleetops/src/rollout.mjs` and `fleetops/src/optimize.mjs`):

```js
if (now - last.appliedAt < last.bakeS) return /* still baking */;
```

`fleetops/tools/cmd/rollout.mjs` read the flag with no check:

- `rollout plan` used a local `hours()`: `/h$/` → `parseFloat × 3600`, `/m$/` → `parseFloat × 60`, else `+s`.
- `optimize plan` used `o.bake ? +o.bake : 1800`.

So, on main:

- `rollout plan --bake abc` (or `-1h`, `2d`, `30x`) put `bakeS: NaN` in every wave. The plan file is JSON, so it is
  stored as `null`. On the next `advance`, `now - appliedAt < null` is `now - appliedAt < 0`, which is false: the
  wave is judged the moment it is applied. The plan printed `(bake NaN h)` and exited 0.
- `rollout plan --bake 6h30m` matched `/m$/` and read `parseFloat("6h30m") × 60` = 360 s, a 6-minute bake.
- `optimize plan --bake abc` (or `30m`) wrote `null` in the same way; a bare `--bake` read `+true` = a 1-second bake.
- `optimize candidates --price abc` priced every candidate and the fleet at `$NaN`; a bare `--price` read
  `+true` = $1/GPU-hour.

A wave judged with no bake meets the canary checks with almost no exposure. `rollout advance` still waits for
`minGpuHours` of work on the new version, so a driver wave usually waits anyway, but the floor the person asked for is
gone. `optimize advance` has no such floor: a stage with a guard is judged on the first serving record after the
change (`guardCheck` takes the median of whatever is there), and a stage with no guard is verified at once, so each
`advance` call applies the next approved stage without waiting.

## Fix

Two small checks in `fleetops/tools/cmd/rollout.mjs`, run first in the subcommand that reads the flag, before any
plan is written or queued:

- `bakeFlagError(o)`: `--bake` must parse with fleetops' shared `dur` (`fleetops/tools/cmd/common.mjs`): a number of
  seconds, or a number with `s`, `m`, `h` or `d`. No sign, so a negative bake is refused. `0` stays allowed (no bake,
  said on purpose).
- `priceFlagError(o)`: `--price` must be a plain decimal above 0.

A failure prints `fleetops rollout plan: --bake takes a duration … (got "abc")` (or `(no value)`) on stderr, nothing
on stdout (`{"error": …}` with `--json`), and sets exit code 2, the same shape as the open fixes for `fleetops logs`
and `fleetops calibrate`. Both commands then read the value with `dur`, so `rollout plan` and `optimize plan` take the
same forms.

## Trade-offs and assumptions

- **Wider accepted forms.** `rollout plan` now also takes `90s` and `2d`; `optimize plan` takes `30m`, `6h`, `2d`
  where it took only seconds. Every value that worked before reads the same, except `6h30m`, which is refused
  instead of read as 6 minutes. Compound durations are not added: `dur` doesn't take them anywhere else in fleetops.
- **`--price 0` is refused.** A zero price makes every candidate worth $0/week, so ranking by savings means nothing;
  a person who wants GPU-hours rather than dollars reads `baselineWeekly / price` anyway. If a free tier needs it,
  allowing 0 is a one-character change.
- **Checked only where read.** `--price` is checked in `optimize candidates`, `--bake` in the two `plan`
  subcommands. `optimize advance`/`verify` and `rollout advance`/`status` don't read them, so a stray flag there is
  still ignored, as every other flag is.
- **Plans written before this fix** with `bakeS: null` are not repaired; `advance` still reads them as no bake.
  Re-plan them. Changing the `advance` loops would collide with open PRs on `src/rollout.mjs` and `src/optimize.mjs`.

## Tests

`fleetops/tests/rollout-bake-price-flags.test.mjs` (fails on main: the helpers don't exist, `--bake abc` exits 0 and
writes a plan, and `--bake 2d` is NaN):

- each unusable `--bake` on `rollout plan` is exit 2 with the message, nothing on stdout and no plan file; `--json`
  gives `{"error": …}`;
- usable values (`90m`, `6h`, `1800`, `1.5h`, `2d`) give the expected `bakeS`, and a freshly applied canary says
  "baking until …" on the next `advance` at the same moment;
- `optimize candidates --price abc|0|-4|(bare)` and `optimize plan --bake abc|(bare)` are exit 2; `--price 2.49`
  still works.
