# fleetops memtier: a window or threshold it cannot read is a usage error

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`fleetops memtier` (`fleetops/tools/cmd/memtier.mjs`) builds its window from `--from`, `--to` and `--window` and
judges each KV-cache tier against `--full-at` and `--near-at` (`fleetops/docs/MEMORY-TIERS.md`; defaults 0.05 and
0.15 in `fleetops/src/memtier.mjs`). None of these values was checked. The shared helpers return `undefined` or
`null` for what they cannot read (`dur` in `fleetops/tools/cmd/common.mjs` reads only `N`, `Ns`, `Nm`, `Nh`, `Nd`;
`time` gives `null` for an unparsable time), and the code that followed turned that into a different report with
exit 0. Reproduced on main with a store holding a DRAM tier at 18:00 and a CXL tier last seen a week earlier:

| flags | main (exit 0 in every row) |
| --- | --- |
| `--window 2days`, `--window 90min` | `to - undefined` is NaN; the store applies no lower bound, so every record is read: the week-old CXL tier is reported FULL as if now, and the header reads `– → 2026-12-08T18:30:00Z` (`"from": null` in `--json`) |
| `--window` with no value, `--window 0` | the default hour / an empty window |
| `--from yesterday`, `--to soon` | `time()` is `null`, so `??` falls back to the default hour or to now, silently |
| `--full-at 5%`, `--near-at abc` | `+'5%'` is NaN; `headroom < NaN` is false, so that verdict never fires |
| `--full-at 5`, bare `--full-at` (`+true` is 1) | headroom is a fraction 0..1, so every tier with a capacity is FULL |

## Fix

`memtierFlagError(o)` in `memtier.mjs` checks the five flags before the store is read and returns the first
problem, or `null`:

- `--from`, `--to`: a value, and one that `time()` reads.
- `--window`: a value that `dur()` reads, above 0.
- `--full-at`, `--near-at`: a plain decimal from 0 to 1.

`memtierCmd` prints `fleetops memtier: <problem>` to stderr (or `{"error": …}` on stdout with `--json`) and sets exit
code 2, the same shape as `logs` (`logsFlagError`) and `rollout` (`bakeFlagError`). With the flags known good, the
`--window` and threshold reads test `!== undefined` rather than truthiness.

`dur()` itself is not changed. It is shared by `logs`, `rollout`, `whatif`, `impact`, `incidents`, `training`,
`dra-health`, `server` and `data`, several of which rely on `undefined` to mean "use the default" (`dur(x) ?? 7 *
86400`). Making it throw would change all of them at once, and `whatif.mjs`, `rollout.mjs` and `server.mjs` are in
open pull requests. Each command checks its own flags, as `logs` and `rollout` already do.

## Trade-offs and assumptions

- `--window 0` is an error rather than an empty report: "none in the store" with exit 0 is the failure this removes.
- `5%` is refused rather than read as 0.05, so a threshold has one spelling; the message gives `0.05 for 5%`.
- `--full-at 0` and `--near-at 0` are allowed (judge on allocation failures only); `1` is allowed (every tier with
  less than 100% free). A `--near-at` below `--full-at` is still accepted; near-full then never fires, as before.
- Usable values read exactly as before. No `--json` shape changes.

## Not checked

`impact --lookback` and `whatif --window` read durations the same unchecked way; `whatif` is in open PR #345, and
`impact` is a separate change.

## Tests

`fleetops/tests/memtier-flags.test.mjs`: eleven unusable values exit 2 with the flag named and nothing on stdout,
the `--json` error shape, a 1-day window keeping the week-old tier out and an 8-day window bringing it in, and the
thresholds moving the verdict. The first test fails on main (`--window 2days` prints a report, exit 0).
