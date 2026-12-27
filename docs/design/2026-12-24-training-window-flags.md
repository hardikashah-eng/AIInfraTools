# fleetops goodput, sdc and tune: a window flag they cannot read is a usage error

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`fleetops goodput`, `fleetops sdc` and `fleetops tune` (help text in `fleetops/tools/cmd/help.mjs`:
`[--from T] [--to T | --days 7]`) all built their window in `fleetops/tools/cmd/training.mjs` as
`time(opt('from')) ?? to - (opt('days') ? +opt('days') : 7) * 86400`, with `to = time(opt('to')) ?? defaultTo(store)`,
and checked nothing. Reproduced on main with the demo training week (`fleetops demo --training`: three jobs, about
58,600 GPU-hours):

| flags | main |
| --- | --- |
| `goodput --days 7 --json` | 3 jobs, goodput 0.68 |
| `goodput --days abc --json` | window `from: null` (NaN), 0 jobs, goodput `null`, exit 0 |
| `goodput --days abc`, `tune --days abc` (markdown) | `error: Invalid time value`, exit 1, flag not named |
| `tune --days abc --json` | exit 0, and `<store>/tune/last.json` overwritten with 0 recommendations (it held 4) |
| `sdc --days abc` | "No evidence of silent data corruption in the window", exit 0 |
| `--days 0`, `--days -3` | an empty or backwards window, exit 0 |
| `--days` (no value), `--days ''` | the default 7 days, without a word |
| `--to yesterday`, `--from junk` | `time()` returns null, read as no bound: the default window |
| `tune holdout --split junk` | split at the midpoint |
| `tune verify --before abc` | `dur()` returns undefined: 7 days |
| `tune apply ID --at junk` | `could not record the change: #1: t must be epoch seconds`, exit 1, flag not named |

`goodput --days abc --json` is the worst: an agent reading it sees a fleet with no training and no badput.

## Fix

`trainingFlagError(o, area, sub)` checks the flags each command reads before anything is read, and each command
prints `fleetops goodput: --days takes a number of days above 0, such as 7 (got "abc")` (or the command and flag
given) to stderr, or `{"error": …}` on stdout with `--json`, and sets exit code 2. This is the local `*FlagError`
shape of the open fixes for `memtier` (#364), `impact` (#365), `dra-health` (#366) and `qos` (#376); `common.mjs` is
left alone.

- `--days`: digits with an optional fraction, above 0 (`0.5` is half a day).
- `--from`, `--to`, `tune holdout --split`, `tune apply --at`: a time `time()` reads.
- `tune verify` / `tune list` `--before` / `--after`: a duration above 0 as `dur()` reads it (`7d`, `36h`, `604800`).
- After the flags, the window itself: `--from` must be before the window's end (`--to`, or the newest data), and a
  holdout `--split` must be inside the window, since `Tune.holdout` recommends on `[from, split)` and checks on
  `[split, to)`.

`tune verify`, `list` and `models` do not read the window, so their `--days`/`--from`/`--to` are not checked.

## Trade-offs

- `--days 7d` and `--days 1e2` are refused: `+'7d'` was NaN before, and the help says `--days 7`. Every use in the
  repo's docs and skills passes whole days (searched for `goodput|sdc|tune … --days`).
- `--from` with `--days` still ignores `--days`, as before; that is not a wrong window, only an unused flag.
- Other bare flags (`--job`, `--targets`, `--format`, `--out`) still fall back to their default; none of them gives a
  report on another window.
- `defaultTo` still decides the end of the window when `--to` is not given (the store's newest record when it is more
  than a day old), so `--from` is compared with that end.

## Tests

`fleetops/tests/training-flags.test.mjs` (new), on the demo week: `goodput --days 7` and `0.5` run; `abc`, `0`, `-3`,
`''`, `7 days`, `1e2` and a bare `--days` are exit 2 naming the flag; `--to yesterday`, `--from junk` and a `--from` in
2099 are refused, and `--from`/`--to` dates give that window; `sdc` and `tune --days abc` are refused and
`tune/last.json` keeps its recommendations; `holdout --split` junk and outside the window, `apply --at junk`,
`verify --before abc|0`, `--after -1d|''` and a bare `list --before` are refused, and `verify --before 3d|36h|604800`
runs. All four tests fail on main.
