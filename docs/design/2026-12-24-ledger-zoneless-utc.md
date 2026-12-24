# gpu-ledger: a time with no zone is UTC

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

gpu-ledger reads two kinds of times as ISO dates: the CLI's `--from`, `--to`, `--now` and `import maas --origin`
(`time()` in `gpu-ledger/tools/ledger.mjs`), and a commitment's or a capacity entry's `from`/`to` in the config
(`epochS()` in `gpu-ledger/src/ledger.mjs`). Both passed the string to `Date.parse`. ECMAScript reads a date alone
(`2026-11-10`) as UTC but a date-time with no offset (`2026-11-10 00:00`, `2026-11-10T00:00:00`) in the local time zone
of the machine (from memory of the spec; seen in the reproduction below). [2026-12-22-ledger-iso-windows.md](2026-12-22-ledger-iso-windows.md)
noted this as a trade-off and left it.

Everything else in gpu-ledger is UTC: the importers append `Z` to a zone-less time (`t()` in `src/adapters.mjs` and
`src/cloud.mjs`, `epochOf()` in `src/focus-import.mjs`), and `report` prints its window as `… UTC`. So the window moved
against the records by the machine's offset.

Reproduction on `main` (c866c75): one usage record, 8 neocloud H100s from 2026-11-10 00:00 UTC for 24 h, priced with
`gpu-ledger/examples/ledger.example.json`;
`gpu-ledger report --from "2026-11-10 00:00" --to "2026-11-11T00:00:00" --json`:

| `TZ` | `from` | GPU-seconds | cost |
| --- | --- | --- | --- |
| UTC | 1794268800 (00:00 UTC) | 691,200 | $478.08 |
| America/Los_Angeles | 1794297600 (08:00 UTC) | 460,800 | $318.72 |

The same file and command billed a third less on a laptop in Los Angeles, and the report still called its window UTC.

## Design

- `isoMs(s)` in `src/ledger.mjs`: a string matching `YYYY-MM-DD`, then `T` or a space, `HH:MM`, optional seconds and
  fraction, and nothing after, is read as that time in UTC (`…Z`); any other string goes to `Date.parse` as before
  (`Z`, offsets, a date alone, and an unreadable value, which stays NaN). Non-strings are NaN.
- `epochS()` uses it, so config periods are UTC; `time()` in `tools/ledger.mjs` imports it, so `--from`, `--to`,
  `--now` and `--origin` are too. One reader for both, so a config period and a CLI window written the same way agree.
- The help line says that a time with no zone is UTC.
- The same pattern as #425 does for `aiinfra inference keys` (an open PR at the time of writing); no code is shared with it,
  since the tools don't import each other's modules.
- `src/ledger.mjs` and `tools/ledger.mjs` are copied into `skills/gpu-ledger/`, so that copy is regenerated. Neither is
  bundled into a `dist/` page.

## Alternatives

- Read zone-less times in the local zone on purpose and print the window in local time: the records are UTC (the
  importers say so), so the report would still compare the window with UTC records, and the same command would still
  give a different bill on each machine.
- Refuse a zone-less date-time: safer against a user who meant local time, but it breaks a command line that works today
  under UTC (CI, containers), and a date alone is already accepted as UTC.

## Trade-offs and assumptions

- Someone who wrote a zone-less time meaning their own local time now gets UTC. A machine already running in UTC
  (containers, CI) sees no change. A date alone, `Z`, offsets and epoch seconds read as before.
- Other `Date.parse` forms with no zone (`Nov 10 2026 00:00`, RFC 2822 without an offset) still go to `Date.parse` and
  stay local: they are not ISO dates, which is what the help and the docs offer.
- #374 (open) wraps `time()` to refuse impossible dates; it calls `time()`, so it picks up this reader unchanged.

## Tests

`gpu-ledger/tests/zoneless-utc.test.mjs` runs the CLI in a child process under `TZ=UTC`, `America/Los_Angeles` and
`Asia/Kolkata`: `report --from/--to` with zone-less times bills the same window, `--now` with no zone ends the window at
the same instant for a running record, and a capacity entry dated without a zone counts the same GPU-hours, with
identical `--json`. A unit test checks `isoMs` keeps `Z`, offsets and dates alone. On main the file fails to import
`isoMs`; with a stand-in `isoMs` that calls `Date.parse` as main did, all four tests fail (the three CLI tests in the
Los Angeles and Kolkata runs).
