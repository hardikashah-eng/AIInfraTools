# `fleetops impact` on an `--at` or `--lookback` it cannot read

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`fleetops impact TARGET [--at T] [--lookback 24h]` (`fleetops/tools/cmd/impact.mjs`) passed `--lookback` through
`dur()` from `fleetops/tools/cmd/common.mjs`, which reads `N`, `Ns`, `Nm`, `Nh` or `Nd` and returns `undefined` for
anything else. `undefined` then took `impact()`'s default of 24 h (`fleetops/src/impact.mjs`). `--at` went through
`time()`, which returns `null` for text it cannot parse, and `impact()` reads a missing `at` as "the newest record in
the store". So on main, with a hard Xid 79 log 40 h before the newest record on a GPU that runs a pod:

| flags                         | verdict on main       | exit |
|-------------------------------|-----------------------|------|
| `--lookback 2d`               | DRAIN (xid79 evidence) | 0   |
| `--lookback 2days`, `48hours`, `-2d`, bare `--lookback` | NO-EVIDENCE (24 h used) | 0 |
| `--lookback 0`                | NO-EVIDENCE (empty window) | 0 |
| `--at junk`, bare `--at`      | answer for the newest record | 0 |

A person (or an agent over MCP `run_command`) asking for a 2-day look-back was told there is nothing to do.

## Fix

`impactFlagError(o)` checks both flags before anything is read, following the local pattern of `logsFlagError`
(`fleetops/tools/cmd/logs.mjs`) and `kernelsFlagError`:

- `--at` must be a value `time()` reads (an ISO time, a date or epoch seconds); a bare `--at` is "no value".
- `--lookback` must be a duration `dur()` reads and above 0 (as `--window` in the memtier fix on the open PR #364).

A bad value is exit 2 with `fleetops impact: --FLAG takes … (got "VALUE")` on stderr, or `{"error": …}` on stdout with
`--json`, and nothing else on stdout. The shared `dur()` is unchanged, so no other command moves. The flag check runs
before the missing-TARGET check, so a bad flag is exit 2 either way.

The `fleetops` and `fleet-query` skills carry copies of `tools/cmd/impact.mjs`, rebuilt with
`scripts/build-skills.mjs`. `tools/cmd/` is not bundled into any dist page.

## Tests

`fleetops/tests/impact-flags.test.mjs` (new): each bad value is exit 2 naming the flag with nothing on stdout (and an
`error` object with `--json`); `--lookback 2d` and `--at … --lookback 48h --json` still see the 40 h old Xid and say
drain, the default still says no evidence; `impactFlagError` passes the formats `time()` and `dur()` read. The file
fails on main (it imports `impactFlagError`, and the CLI there exits 0).

## Trade-offs

- `--lookback 0` is now refused. It never gave a useful answer (an empty evidence window), but a script passing it
  will now stop with exit 2.
- `time()` still rolls over an out-of-range date (`--at 2026-13-45` is read as 2027-02-14) because `toEpoch()` in
  `fleetops/src/adapters/time.mjs` uses `Date.UTC`. That is shared by every command and left for its own change.
- Weeks (`1w`) are still not a duration; the message lists the forms that are.
