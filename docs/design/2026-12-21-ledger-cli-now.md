# gpu-ledger CLI: count work still running up to now

Date: 2026-12-21. Status: draft PR (bug fix).

## Problem

A usage record whose `end` is null is still running: `import slurm` writes one for a job in `RUNNING` state, and
`import k8s` for a pod in `Running` or `Pending` without vLLM counters (`gpu-ledger/src/adapters.mjs`). `ledger()`
takes an `opts.now` for exactly this case: with no `--to`, the window ends at the latest `r.end ?? now ?? r.start`, and
`classify()` takes a running record to end at `min(to, now)`.

The CLI (`gpu-ledger/tools/ledger.mjs`, `build()`) never passed `now`. So:

- with no `--to`, a running record contributed only its own `start` to the window's end, and was then cut at the
  latest end among the other records. A record that started after every other record ended had `start = end` and was
  dropped: a job started at 02:00 next to one that ended at 01:00 read as 0 GPU-hours, and its owner was missing from
  `report`, `showback` and `focus`;
- with a `--to` past the current time, `now` defaulted to `to`, so the report billed a running record for hours that
  hadn't happened yet.

Usage with nothing running was unaffected.

## Goal

The CLI counts a running record up to "now": the current time by default, or the time the usage was exported.

## Design

- `build()` passes `now` to `ledger()`: `--now T` (ISO date or epoch seconds, as `--from`/`--to`) when given, else
  `Math.floor(Date.now() / 1000)`. A `--now` that isn't a time is an error, not a silent `NaN`.
- `--now` is listed in the help next to `--from`/`--to`.
- Nothing in `src/` changes. `ledger()` already did the right thing when given `now`.

## Alternatives

- Fill in `end = now` on running records when loading the usage file: it would also fix the per-period split that
  draft PR #235 fixes in `src/`, but it hides the rule in the CLI and duplicates #235.
- Default `now` to the latest end in the file (the old behaviour, made explicit): it still drops a job that started
  last, which is the bug.
- Record the export time in the usage file at import and read it back: a format change for every adapter. `--now` gives
  the same result for anyone who knows when they exported, without one.

## Testing

`gpu-ledger/tests/cli-now.test.mjs` runs the CLI on synthetic records:

- a running record that started after the other one ended is counted up to `--now` (16 GPU-h, not 0);
- with no `--now`, the window ends at the clock (within the test's run time);
- a `--to` past `--now` keeps the window asked for but counts the running record only up to `--now`;
- a running record that started earlier runs on past the latest end to `--now` (epoch seconds accepted);
- usage with nothing running gives the same JSON whatever `--now` says, or without it;
- `--now yesterday` is an error.

Five of the six fail on `main` (the sixth guards that nothing else moved). Plus the gpu-ledger suite and root
`npm test`.

## Risks

- Output for usage with a running record now depends on when the command runs, unless `--now` is given. That is what a
  running record means, but a report rerun tomorrow on the same file gives more GPU-hours. Scripts that need a fixed
  answer pass `--now` (or `--to`).
- An old export with a running job, read today without `--now` or `--to`, counts that job up to today. Before, it was
  cut at the file's latest end (or dropped). The help says to set `--now` to when the usage was exported.
- On `main`, the per-period splits (`showback --period`, `focus`) still take a running record to end at the window's
  end (`groupBy` and `focusRows` pass `now: L.to`). With no `--to` that window ends at now, so they agree with the
  report. With a `--to` past now they still count up to `--to` until draft PR #235 (which passes `L.now` there) lands;
  this change and #235 touch different files and compose.

## Trade-offs and assumptions

- The clock is the default, not the file's latest end: a ledger read live (the usual case for `import k8s` and
  `import slurm` piped into `report`) should count work up to the moment it's read. Assumes the machine's clock is
  right.
- `import slurm` already uses the clock for a finished job with no `End`; `--now` doesn't change imports.
- The MCP tools (`ledger_report`, `ledger_insights`) run the CLI without `--now`, so they use the clock.

## Follow-ups

- Once #235 merges, `showback`/`focus` with a `--to` past now also stop at now (it reads `L.now`, which this change
  sets); a test for that case belongs with whichever lands second.
- Optionally let `import` write an export time that the readers use as the default `now`.
