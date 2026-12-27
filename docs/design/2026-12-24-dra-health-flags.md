# fleetops dra-health: an --at, --lookback or --stuck it cannot read is a usage error

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`fleetops dra-health` (`fleetops/tools/cmd/dra-health.mjs`) takes three values: `--at` (the moment the stuck-eviction
checks judge, by default the newest timestamp in the input), `--lookback` (how far back the store's evidence is read,
default 24 h) and `--stuck` (how long an eviction may run before it is critical, default 10 minutes;
`fleetops/docs/DRA-HEALTH.md`). None was checked. `dur()` in `fleetops/tools/cmd/common.mjs` reads only `N`, `Ns`,
`Nm`, `Nh`, `Nd` and gives `undefined` otherwise, and the command read `dur(v) ?? default`; `time()` gives `null` for a
time it cannot parse (`toEpoch` in `fleetops/src/adapters/time.mjs`), and `draHealth()` read `at ?? newest`. Every
unreadable value became the default, with exit 0. Reproduced on main with `fleetops/tests/fixtures/dra-health.json`,
where DeviceTaintRule `drain-node-b-gpu-0` has had `EvictionInProgress=True` since 11:10 and the newest timestamp is
11:40 (30 minutes of eviction):

| flags | main (exit 0 in every row) |
| --- | --- |
| `--stuck 2h` | `NOTE eviction-in-progress` (as asked: 30 min is inside 2 h) |
| `--stuck 2hours`, `--stuck 30min`, a bare `--stuck` | `CRITICAL eviction-stuck ... evicting for 30 min`: judged against 10 minutes |
| `--lookback 7days`, a bare `--lookback` | store evidence compared over 24 h, not 7 days |
| `--lookback 0` | an evidence window of 0 s: the store's evidence before `--at` is not read |
| `--at yesterday`, a bare `--at` | judged at the snapshot's newest timestamp |

The `--stuck` rows are the visible harm: a user who gave a longer grace period gets a critical finding they asked
not to see (or, with a shorter one such as `5mins`, gets no finding for an eviction 5 to 10 minutes old), and
nothing says the value was dropped.

## Fix

`draHealthFlagError(o)` checks the three flags before anything is read and returns the first problem, or `null`:

- `--at`: a value, and one `time()` reads (a date, an ISO time, epoch seconds).
- `--lookback`: a value `dur()` reads, above 0.
- `--stuck`: a value `dur()` reads (0 allowed).

`draHealthCmd` prints `fleetops dra-health: <problem>` to stderr (or `{"error": …}` on stdout with `--json`, as the
entry point's error handler does) and sets exit code 2. This is the local `*FlagError` pattern of `logsFlagError`
(`fleetops/tools/cmd/logs.mjs`) and of the open `memtier` and `impact` fixes. The shared `dur()` is not changed: other
commands rely on its `undefined`, and each is being fixed on its own.

## Trade-offs and assumptions

- `--stuck 0` stays valid: it has a meaning (no grace, every eviction in progress is stuck) and main accepted it.
  `--lookback 0` is an error, as in `fleetops impact`: an empty evidence window reads as "no evidence", the failure
  this fix removes.
- A bare flag is an error rather than the default: a flag with no value is more likely a lost argument.
- `--lookback` is checked even without `--store`, where it is unused: a typo is still a typo.
- `--at` and `--lookback` are validated as `fleetops impact` validates them, so the two commands accept the same values.
- `--json` output on success is unchanged; only the error path is new.

## Not changed

- `fleetops backtest --lookback` (`fleetops/tools/cmd/incidents.mjs`) has the same `dur(o.lookback) ?? 26h` fallback;
  it pulls from Prometheus and Loki, so it is left to its own change.
- A bare `--emit` is still ignored (no file written, the report says "give --emit FILE").
