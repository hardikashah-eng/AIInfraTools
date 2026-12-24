# aiinfra inference retire --usage: a request count or spend it can't read is exit 2, not a group nobody calls

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`--usage` ranks the affected model groups by traffic and marks a group nobody calls as low priority
(`audit()` in `inference-ops/src/retire.mjs`: `priority = requests > 0 ? 'high' : 'low'`). `readUsage()` read each row as:

```js
const req = Number(cell(r, ['requests', 'count', 'request_count'], 0)),
  spend = r.spend === undefined || r.spend === '' ? null : Number(r.spend);
// ... spend: Number.isFinite(spend) ? spend : null
```

So, on main, with exit 0:

- A row with no `requests`, `count` or `request_count` counted 0 requests. A LiteLLM spend-log export has one row per
  call and no count column (from memory of LiteLLM's `LiteLLM_SpendLogs` table: `model_group`, `spend`, token counts,
  times), and the docs name "LiteLLM's spend logs" as a source. Given one, every affected group came out with 0
  requests and priority `low`: the plan said nobody calls `coding-agent`, a group losing 40% of its rpm.
- A negative count (`-120000`) was kept, and also marked the group low priority.
- A `spend` the reader couldn't parse (`$8,400.50`, `1,200`, `12 USD`) became `null`. With two rows for the group,
  the group's spend was the readable row alone (12 instead of 8,412.50); with one, it read as unknown.

This is the same class as #353 (mig), #359 (lora) and #360 (coldstart): a cell that can't be read turns into a plan
on a default.

## Change

`readUsage()` reads both figures through one local `figure()`: a JSON number, or a string that is a plain decimal
(`1200`, `8400.50`, `1.2e5`, surrounding spaces allowed). Then:

- The request count is the first of `requests`, `count`, `request_count` holding a value (the blank-cell rule of
  `cells.mjs`). None is `error: FILE row N (GROUP): needs requests (or count, request_count); write 0 for a group
  nobody called`.
- A count or spend that isn't a number 0 or more is `error: FILE row N (GROUP): COLUMN must be a number, 0 or more,
  …(got VALUE)`.
- A blank or missing `spend` is still unknown (`null`).

Errors are the command's `UsageError`: message and usage on stderr, nothing on stdout, exit 2.

## Decisions

- **`$` and thousands separators are refused, not stripped.** The comma is the thousands separator in en-US and the
  decimal mark in de-DE and fr-FR, so `1,200` is 1200 or 1.2; a currency sign says which currency only the row knows,
  and the spend total adds rows together. The request count already refused `1,200` on main (`Number` gives NaN);
  this makes spend match. A spreadsheet export can drop the formatting; LiteLLM writes spend as a bare float.
- **A row must state its request count.** Only a 0 may say "nobody calls this group", because that is what lowers its
  priority. Counting one request per row instead would guess the file's shape; a metrics export with a blank cell would
  be counted as one call.
- **Fractional counts stay accepted** (an averaged rate from a metrics query); only the sign is checked.
- **Rows that aren't objects are still skipped**, as before: CSV rows are always objects, and this change is about cells.

## Not changed

Text and `--json` output for readable files are byte-identical (checked on `examples/retire-usage.csv`); the JSON
shape is unchanged, so `schemas/` doesn't move. `retire.mjs` isn't bundled into a skill or a dist page. The MCP tool
`inference_retire` runs the same CLI and gets the same errors.
