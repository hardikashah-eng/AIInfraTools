# `query ask`: "since DATE HH:MM:SS" starts the window at that second

## Problem

`fleetops query ask` (also MCP `fleet_ask` and the Ask box in Infrascry) reads "since 2026-12-01", "since
2026-12-01T02:00" and "since 2026-12-01 02:00:30" in `readTime` (`fleetops/src/query/ask.mjs`). The matched text was
normalized with a chain of replaces; the first one, `/(\d{2}:\d{2})$/ → '$1:00'`, meant to complete `HH:MM`, also
matches the last two pairs of `HH:MM:SS`. So `02:00:30` became `02:00:30:00`, `Date.parse` returned `NaN`, and
`timeStages` fell back to `SINCE 1d` with no note. The answer covered the 24 h up to the latest record, not the
window asked for; the only hint was the interpretation line "When: since … (the 24 h up to the latest serving record)".

Reproduced on main with the demo store (`fleetops query demo --store S`): "TTFT since 2026-12-01T02:00" runs
`BETWEEN "2026-12-01T02:00:00Z" AND …`; "TTFT since 2026-12-01T02:00:30" and "… 2026-12-01 02:00:30" run `SINCE 1d`.

## Change

- The regex captures the date, `HH:MM` and an optional `:SS` as separate groups, and the ISO string is built from
  them: `DATE` + `T` + (`HH:MM` or `00:00`) + (`:SS` or `:00`) + `Z`. Same UTC reading as before.
- If the built string still does not parse (for example a seconds field of 61), `readTime` drops the time and adds a
  note: `"since …" is not a date and time this reads (…): using the last 24 h`. This mirrors the existing note for a
  relative span outside 1 s to 400 days.

## Not changed

- A `since` date after the latest record still falls back to the last 24 h in `timeStages` (the interpretation line
  says so). That depends on the clock, which `readTime` does not have; left as is.
- Out-of-range calendar dates that V8 rolls over (`2026-02-30` reads as 2026-03-02) are not checked here.
- No `--json` shape changes: `window`, `runs`, `interpretation` and `notes` keep their fields.

## Trade-offs

- A question whose `since` value cannot be read now gets an extra note. Callers that compare `notes` exactly would
  see it; no test in the repository pins the old silent fallback.
- `fleetops/dist/infrascry/index.html` and `fleetops/dist/studio/index.html` bundle `ask.mjs` and are rebuilt.

## Tests

`fleetops/tests/query-ask-since-seconds.test.mjs`: `T`, space and `Z` forms with seconds start the window at
02:00:30 UTC (fails on main); `HH:MM`, `HH:MMZ` and date-only read as before; an unreadable time notes the fallback
(fails on main); the CLI's `--json` window starts at the asked second (fails on main).
