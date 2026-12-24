# fleetops data import requests: a gateway log past 125,000 rows no longer crashes

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`fleetops data import requests FILE` (`fleetops/tools/cmd/data.mjs`, the `requests` case of `importSource`) reads a
gateway or proxy request log through FleetScope's parser (`FSIN.parseTrace`, `fleetscope/src/ingest.js`) with
`maxRows: 5000000`. The parser turns times into offsets from the first request (`r.t`), so the import places the log in
time itself: from `--start T` when given, else so that the last request lands at the file time (`--t`, or the file's
mtime):

```js
const t0 = time(o.start) ?? tOf(f) - Math.max(0, ...parsed.trace.map(r => +r.t || 0));
```

The spread passes every row as an argument. Node 22 (V8) throws `RangeError: Maximum call stack size exceeded` above
about 125,000 arguments, the limit the 0.8.0 entry "inputs past 125,000 items no longer crash" names. So without
`--start`, a log past that size failed with exit 1 and nothing stored. 125,000 rows is about 23 hours of one gateway at
1.5 requests/s.

Reproduced end to end on main (`c866c75`):

| input (no `--start`) | main | this branch |
| --- | --- | --- |
| 130,000-row LiteLLM-style JSON lines (`startTime`, `endTime`, `usage`) | `Error: Maximum call stack size exceeded`, exit 1 | `request: 130000 written`, exit 0 |
| 130,000-row canonical CSV (`timestamp,input_tokens,…`) | the same error, exit 1 | `request: 130000 written`, exit 0 |
| either file with `--start 2026-12-01T00:00:00Z` | works (`??` never evaluates the spread) | works, unchanged |

## Fix

`Math.max(0, maxOf(parsed.trace.map(r => +r.t || 0)))`, with `maxOf` from `fleetops/src/stats.mjs`. `maxOf` is a loop
over `Math.max` that returns what `Math.max(...a)` returns (`-Infinity` when empty, so the outer `Math.max(0, …)` still
gives 0). The values are never NaN (`+r.t || 0`). Results are unchanged: a 2,000-row CSV imported with
`--t 2026-12-02T00:00:00Z` gives a byte-identical store on main and on this branch (`diff -r`).

The skill copies (`skills/fleetops`, `skills/fleet-query`) are rebuilt with `node scripts/build-skills.mjs`.
`data.mjs` is not bundled into any committed dist page (`fleetops/build-infrascry.mjs` lists `src/` modules only).

## Test

`fleetops/tests/import-requests-large.test.mjs` runs the CLI on 200,000 rows, as JSON lines and as CSV, without
`--start`, and checks exit 0, the count written, and that the first and last requests land at `--t` minus their
offsets. Both tests fail on main with the RangeError.

## Trade-offs and assumptions

- Kept to the one line that crashes. The parser (`fleetscope/src/ingest.js`) also has spreads, but over per-instance or
  per-call arrays, not rows, and it is bundled into the FleetScope dist page, which this fix does not touch.
- The ~125,000 threshold is V8's argument limit on Node 22 as measured by this repo's earlier fixes
  (`fleetops/tests/large-inputs.test.mjs`); it depends on stack size, so the test uses 200,000.
- Not changed, noted for a follow-up: the parser drops absolute times, so a log whose rows carry their own
  `startTime` is still placed by `--start` or the file time, not by those times. The help documents `--start`.
