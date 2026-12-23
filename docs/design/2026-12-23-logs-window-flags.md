# fleetops logs: a window or --limit it cannot read is a usage error

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`fleetops logs` (`fleetops/tools/cmd/logs.mjs`) builds its window from `--from`, `--to`, `--around`, `--window` and
`--since`, and cuts the result with `--limit N` ("keeps the last N", `fleetops/docs/LOGS.md`). None of these values
was checked. The shared helpers return `undefined` or `null` for what they cannot read (`time` and `toEpoch` in
`fleetops/src/adapters/time.mjs` give `null` for an unparsable time; `dur` in `fleetops/tools/cmd/common.mjs` gives
`undefined` for anything but `N`, `Ns`, `Nm`, `Nh`, `Nd`), and the arithmetic that followed turned that into a
different view with exit 0. Reproduced on main with a store of one hard `xid79` at T and four soft events after it:

| flags | main (exit 0 in every row) |
| --- | --- |
| `--since abc` | `to - undefined` is NaN; the store's `t <= NaN` test is false, so every event is shown |
| `--around T --window abc` | `c ± undefined` is NaN on both bounds: every event is shown |
| `--around junk` | `time('junk')` is `null`, read as 0: a window around 1970, "nothing in the window" |
| `--from junk`, `--to junk` | `null` is the open bound: the flag is silently dropped |
| `--since`, `--around` with no value | ignored (`o.x !== true` guard) |
| `--limit -3` | `ev.slice(3)`: the 3 **oldest** events are dropped, the `xid79` that opens the story with them |
| `--limit 0`, `--limit abc` | `ev.slice(0)` / `ev.slice(NaN)`: everything kept |

The `--limit -3` row is the worst: the story line ("First: … on …") then names a later event as where the failure
started.

## Fix

`logsFlagError(o)` checks the six flags before anything is read and returns the first problem, or `null`:

- `--from`, `--to`, `--around`: a value, and one that `time()` reads (a date, an ISO time, epoch seconds).
- `--window`, `--since`: a value, and one that `dur()` reads.
- `--limit`: digits only, 1 or more.

`logsCmd` prints `fleetops logs: <problem>` to stderr (or `{"error": …}` on stdout with `--json`, as the entry
point's error handler does) and sets exit code 2. With every flag known good, the window code no longer needs its
`!== true` guards, so they go.

The check is local to `logs.mjs`: `fleetops/tools/cmd/common.mjs` and `fleetops/tools/fleetops.mjs` are being
changed in another open pull request (`--header`), which adds a shared `usageError` and an exit-2 path in the
entry point. Setting `process.exitCode` here gives exit 2 with or without that change.

## Trade-offs and assumptions

- `--limit 0` is an error rather than "show nothing": an empty view with exit 0 reads as "no events", which is the
  failure this fix removes. `--limit 2.5` and `--limit 1e3` are errors too (whole numbers only).
- A bare `--window` after `--around` is now an error; before, it fell back to the 30-minute default. A flag with no
  value is more likely a lost argument than a request for the default.
- `--window` without `--around` and `--since` with `--around` are still ignored, as before; only their values are
  checked.
- Usable values read exactly as before, including the shorthand `2026-12-09T03:00Z` that `LOGS.md` shows.

## Not changed

Other fleetops commands take numbers the same unchecked way (`kernels --top`, `calibrate serving --every`,
`rollout --price`/`--bake`, `whatif --gpus`). They are separate changes.

## Tests

`fleetops/tests/logs-flag-values.test.mjs`: twelve unusable values exit 2 with the flag named and nothing on stdout,
the `--json` error shape, and usable `--limit`, `--around/--window`, `--to/--since` and `--from` values still
selecting the expected events. The first test fails on main (`--limit -3` prints two events, exit 0).
