# fleetops power: a `--cap`, `--max-slowdown` or other number it can't read is exit 2, not a wrong plan

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`fleetops power` (`fleetops/tools/cmd/capacity.mjs`, `powerCmd`) reads seven numeric flags with `+v` or
`parseFloat` and no check:

```js
now = o.now ? +o.now : …
from = time(opt('from')) ?? to - (opt('hours') ? +opt('hours') * 3600 : 24 * 3600)
opts = { …, alphaCompute: +opt('fit-alpha'), maxSlowdown: +opt('max-slowdown'), gpuShare: +opt('gpu-share') }
capW = j => /%$/.test(cap) ? parseFloat(cap) / 100 * j.limitW : parseFloat(cap)
saveKw: opt('save-kw') ? +opt('save-kw') : null
```

On main, on the power demo (`fleetops power demo`, rack r1 over its 24 kW budget), all exit 0:

- `power predict --cap abc` printed "cap NaN W → 0.0% slower, −– kW IT" for every job; `--cap -5%` a −35 W cap and
  "NaN% slower"; `--cap 0W` "Infinity% slower".
- `power plan --max-slowdown 1%` (or `abc`) read NaN. `Power.plan` skips a level when `p.slowdown > O.maxSlowdown`,
  which is false against NaN, so no slowdown was too much: the plan capped pretrain-13b at 560 W, 4.7% slower, and
  queued it for approval. With `--max-slowdown 0.01` the same plan keeps only chat-70b's 0.4% cap.
- `--fit-alpha abc` printed "NaN% slower"; `--gpu-share 0` divided IT power by zero and `--gpu-share abc` by NaN, so
  every kW in `report` read –.
- `--hours abc` made `from` NaN and the window empty; `--save-kw abc` was NaN, falsy, and dropped without a word.
- A bare flag (`--hours`, `--fit-alpha`, `--max-slowdown`, `--gpu-share`, `--save-kw`) fell back to its default
  silently; a bare `--now` was `+true`, 1, so `plan` queued its stages at 1970-01-01 and `verify` measured from then.

## Change

`powerFlagError(o)` in `capacity.mjs` checks each of the seven flags that is present, in one table, before anything
is read, planned or queued; `powerCmd` throws main's `usageError` (`fleetops/tools/cmd/common.mjs`, exit 2) with
`fleetops power CMD: --flag takes … (got "…")` or `(no value)`, the same shape `whatifFlagError` (#345) and
`bakeFlagError` use. `fleetops.mjs` prints it as `error: …` on stderr, or `{"error": …}` on stdout with `--json`.

| flag | accepted | why |
|---|---|---|
| `--cap` | `N%` or `N`/`NW`/`Nw`, N a plain decimal above 0 | the two forms `POWER.md` documents; 0 W is "Infinity% slower" |
| `--now` | epoch seconds (plain decimal) | what `+o.now` already read; ISO times were NaN before too |
| `--hours` | decimal above 0 | a window of 0 or fewer hours reads nothing |
| `--fit-alpha` | decimal, 0 or more | `slowdown = (draw/cap)^α`; 0 means compute-bound work doesn't slow, a negative α would speed it up |
| `--max-slowdown` | decimal, 0 or more | a fraction (`POWER_DEFAULTS.maxSlowdown` is 0.05); 0 allows no slowdown |
| `--gpu-share` | above 0, at most 1 | IT power = GPU power / share; the GPUs can't draw more than the node |
| `--save-kw` | decimal above 0 | a target of 0 kW asks for nothing |

The examples in the messages come from `POWER_DEFAULTS` in `fleetops/src/power.mjs` (α 0.35, max slowdown 0.05,
GPU share 0.7), so they can't drift from the model.

## Not changed

- The shared `time()` helper, so `--from abc` / `--to abc` still read as no bound; that is a cross-command change.
- `power predict` with no `--cap` at all still throws a plain error (exit 1), as before.
- `--max-slowdown` above 1 (over 100% slower) and `--cap` above 100% of the limit still go through: they are odd but
  readable, and the model answers them (no saving above the limit).
- `--options FILE` JSON values (`alphaCompute`, `maxSlowdown`, `gpuShare`) are not checked.

## Tests

`fleetops/tests/power-flags.test.mjs` (fails on main: `powerFlagError` doesn't exist, and each CLI case exits 0):
each flag unreadable or bare is exit 2 with the flag named and nothing on stdout; `plan` with a bad `--max-slowdown`
or `--save-kw` writes no plan file and queues no stage; usable values read as before (`70%` is 0.7 × limit, `490W`
and `490w` agree, `--fit-alpha 0` and `--max-slowdown 0` are accepted, and `--max-slowdown 0.01` keeps every cap at
or under 1%).
