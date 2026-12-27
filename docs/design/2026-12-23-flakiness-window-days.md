# gpu-health approval server: `/api/flakiness?days=` is whole days from 1 to 3650, or a 400

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`gpu-health serve` answers `GET /api/flakiness[?days=N][&format=html]` behind the approval token
(`gpu-health/docs/FLAKINESS.md`). The handler in `gpu-health/src/server.mjs` read the window as
`+url.searchParams.get('days') || undefined` and passed it to `flakiness()` unchecked. On main (e2b4672), with one GPU
that left service an hour before:

- `?days=-5` answered **200** with `window.from` five days *after* `window.to`, zero exits and zero GPU-hours: a
  dashboard saying nothing failed, for a window that does not exist.
- `?days=0.5` answered **400** `Cannot read properties of undefined (reading 'out')`: the per-day bar array has
  length 0 and the exit's bar index is -0.5. Every exception in the handler is answered 400, so an internal fault
  reads as the caller's mistake.
- `?days=abc` and `?days=0` answered 200 with the 60-day default, as if 60 had been asked for.
- A huge value builds one object per day for the page's bars (`Array.from({ length: days })`): `days=3000000` took
  under a second, but the size of that array, and the server's memory, is up to whoever holds a token.

## Fix

`windowDays(raw)` in `server.mjs`, exported with `MAX_WINDOW_DAYS = 3650`:

- absent or empty: `undefined`, so `cfg.flakiness.windowDays` applies as before;
- digits only, 1 to 3650: that number;
- anything else (sign, decimal point, exponent, spaces, units, 0, above 3650): a 400
  `days must be a whole number of days from 1 to 3650, not "…"`, the value cut to 32 characters, before any state is
  read. JSON and `format=html` answer the same way, and the page's Flakiness button already shows a non-OK answer's
  `error`.

3650 days (ten years) is longer than a GPU server stays in service: Microsoft and Alphabet depreciate servers over six
years (their FY2022 and FY2023 annual reports; from memory, not re-checked here). It also bounds the per-day array.

## Not changed

- `gpu-health flakiness --days` on the CLI has the same unchecked `+o.days` (`gpu-health/tools/gpu-health.mjs`), but
  open PR #323 edits that file; it can reuse `windowDays` in a follow-up.
- `flakiness()` itself still trusts its caller; the CLI and the server are its only callers with outside input.
- Other server errors are still answered 400 whatever their cause (a corrupt `analysis.json` included). Telling the
  caller's errors (bad JSON body, unknown action, wrong status) from the server's needs the store to throw typed
  errors; a separate change.

## Trade-offs and assumptions

- Whole days only: `1.5` worked by accident before (the bars rounded to one day) and is now refused. The page draws
  one bar per day, so a fractional window had no honest rendering.
- The cap could refuse someone who keeps more than ten years of state; they can still read it with the CLI.
- No `--json` or schema change: the 200 answers are as before.

## Tests

`gpu-health/tests/flakiness-window-days.test.mjs`: bad values (JSON and HTML) are a 400 naming `days`; 1, 30, 3650,
none and empty answer as before with the hour-old exit inside the window; `windowDays` parses the value. The first and
third tests fail on main.
