# gpu-ledger: commitments and capacity dated as ISO dates

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

A commitment (`prices.commitments[]`) and a capacity entry (`capacity[]`) may carry a `from`/`to` period. The config is
a JSON file, and the shipped example (`gpu-ledger/examples/ledger.example.json`) writes the commitment's period as ISO
dates: `"from": "2026-01-01T00:00:00Z", "to": "2027-01-01T00:00:00Z"`. Nothing converted them. `insights()` computed
`Math.max(L.from, c.from)` with the string, which is NaN, so `!(e0 > s0)` held and the commitment was skipped; the
capacity loop in `ledger()` did the same.

Reproduction on `main` (1fccbb4): one usage record, 8 neocloud H100s for the week from 2026-03-02, with the example
config's prices. `gpu-ledger insights --config examples/ledger.example.json` returned no `commitment` insight. With the
same commitment written as epoch seconds it returned "neocloud H100 commitment 13% used" (8 of 64 GPUs; 9,408 of
10,752 committed GPU-hours in the week unused). The CLI's own `--from`/`--to` already take ISO dates (`time()` in
`tools/ledger.mjs`), so the config was the one place that didn't.

## Design

- `epochS(v, what)` in `gpu-ledger/src/ledger.mjs`: a finite number is returned as is; a string of digits is a number
  of seconds; any other string goes through `Date.parse` (the same parser `--from`/`--to` use) and is floored to
  seconds; `null`/`undefined` stay as they are (the whole window).
- `ledger()` normalizes `prices.commitments[].from/to` and `capacity[].from/to` once, on copies, and returns the
  normalized `prices`. `insights()` reads `L.prices.commitments`, so it needs no change and sees numbers.
- A value that is not a date throws an `Error` naming the entry and field (`prices.commitments[0] from: "next spring"
  is not a date …`). The CLI already prints a thrown error and exits 1.
- The change is in `src/ledger.mjs` only, so the generated skill copy affected is `skills/gpu-ledger/…/ledger.mjs`.

## Alternatives

- Convert in `tools/ledger.mjs`'s `loadConfig()`: fixes the CLI (and the MCP tools, which run it) but not a library
  caller, such as a script or the root tests, that passes the same JSON to `ledger()`, and an open PR (#287) rewrites that file's argument handling.
- Skip an unparseable date as before: that is the silent drop this fixes. A wrong period in a price file is a
  configuration error worth stopping on.
- Fix `insights.mjs` and the capacity loop separately: two places to keep in step instead of one.

## Trade-offs and assumptions

- An unparseable date now stops every ledger command that loads the config, not only `insights`, since `ledger()`
  runs for all of them. Before, those commands ran and the entry was silently ignored.
- A date string without a zone (`"2026-01-01 00:00"`) is read by `Date.parse` in the local time zone, as `--from`
  already is; a date alone (`"2026-01-01"`) is UTC (ECMAScript `Date.parse`, date-only forms are UTC). From memory of
  the ECMAScript spec, not re-checked here.
- `L.prices` now holds numbers where the config had strings. Nothing prints `L.prices` in `--json`, so the output schema
  is unchanged.
