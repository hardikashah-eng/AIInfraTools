# harness-ledger economics: the "never cheaper" note names the volume the sweep reached; `aiinfra report` names the break-even price

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`breakEvenVolume` (`harness-ledger/src/economics.mjs`) finds the volume from which self-hosting is cheaper per
resolved task. It sweeps `x`, a multiple of today's volume, from 1/64 to `hi` = 256 in steps of √2. Today's volume is
the volume `economics()` already planned for: `monthly` is scaled by `--tasks-per-day`, and `base` = `scale ×
tokenScale` only tells the sizer how many arrivals that is relative to the raw trace (`gpusFor(stats, s, base * x)`),
while the API cost is `apiMonthly × x`. So the last point checked is 256× today's volume, whatever `base` is.

When no point is cheaper, the note read:

```js
`not cheaper anywhere up to ${hi / base >= 1 ? Math.round(hi / base) : hi}× today's volume`
```

dividing by `base` as if `x` were a multiple of the raw trace. On main,
`harness-ledger economics --demo --self-host-model llama33-70b --gpu H200 --gpu-rate 1000 --tasks-per-day 400`
(scale ×66.7) prints "never with this workload's own bursts, up to 4× today's volume" after checking up to 256×, and
`--token-scale 8` prints "up to 32×". The same string is `selfHost.volume.note` and `selfHost.volumeTypical.note` in
`--json`. A reader takes "up to 4×" as "it might be cheaper at 10×", which the run already ruled out.

Second, smaller: `aiinfra report` (`bin/report.mjs`) prints the break-even GPU-hour price with `money()`, which says
"under $0.01" for amounts below half a cent. The sentence already says "below", so `aiinfra report --demo` printed
"cheaper per resolved task below under $0.01 a GPU-hour" and named no price (the demo's is $0.00020).

## Fix

- The note prints `hi` (256): the bound the loop ran to. `base` still scales the sizing as before.
- `bin/report.mjs` gets `rate()`: a price above 0 and under half a cent keeps two significant digits (`$0.00020`), as
  `harness-ledger economics` prints the same number (`r$` in `economicsText`); anything else goes through `money()` as
  before.

## Trade-offs and assumptions

- The note's wording is unchanged apart from the number, so scripts matching "not cheaper anywhere" keep working; the
  `--json` shape is unchanged (a string's content only), so the schemas need no update.
- `rate()` is local to the report's break-even line. `money()` stays as it is for amounts ("per resolved task",
  "a month", "per M output tokens"), where "under $0.01" reads correctly.
- A price under 1e-6 would print in exponent form (`$1.0e-7`), as `harness-ledger economics` already does; no real GPU
  price is that small.
- Open PR #386 changes how `--tasks-per-day` turns into a scale (tasks, not sessions). It changes the scale, not the
  sweep, so the note stays 256× after it merges; the two PRs touch different lines of `economics.mjs` (checked with
  `git merge-tree`).

## Tests

- `harness-ledger/tests/economics-volume-bound.test.mjs`: as measured, `--tasks-per-day 400` and `--token-scale 8`;
  the note (text and `--json`, both the busiest-day and typical-day sweeps) names the last point of the curve, 256×.
  Fails on main for the two scaled runs.
- `tests/report-breakeven-rate.test.mjs`: `render()` with break-even prices under, at and above half a cent, and
  `report --demo`. Fails on main ("below under $0.01").
