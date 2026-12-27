# gpu-health's Markdown report: one escape for every table cell

Date: 2026-12-21 · Area: gpu-health (report) · Status: draft PR

## Problem

`gpu-health report` (and `report.md` from `analyze`/`demo`) writes values from the user's own files straight into
Markdown table cells: job names from the scheduler, GPU keys from node names, and the `why` text, which carries the
free-text `detail` of a diag or burn-in result (`--results`, README: `{ kind: diag, pass, level?, detail? }`). Only the
Actions reason was touched, and lossily (`|` became `/`).

GitHub Flavored Markdown splits a row on every unescaped `|` and a row ends at its line break
([GFM spec, tables](https://github.github.com/gfm/#tables-extension-)). So a diag detail like
`Memory | Fail` (the shape of `dcgmi diag` output) pushed the row's later cells into extra columns, and a multi-line
detail cut the row short and left the rest as a stray paragraph or a broken row. The HTML report already escaped
every value; the Markdown one didn't.

## Change

One helper in `src/report.mjs`, `cell()`, used for every string cell of every table in `markdown()`:

1. `\` becomes `\\` first, so a value's own backslash can't escape the pipe escape after it (`C:\|x` stays one cell).
2. `|` becomes `\|`, which GFM renders as `|`.
3. Any run of line breaks, with the spaces around it, becomes one space.

Numbers the report formats itself (`$`, `pc`, `gb`, counts) don't go through it. The bullets under the tables
(recommendation text, fragmentation, partition plans) are not table cells and are unchanged.

## Tests

`gpu-health/tests/report-cells.test.mjs` puts `|`, a line break and a `\|` into a job name, a usage job, a GPU key, a
health `why`, a risk `why` and an action reason, and checks that every row of every table has as many cells as its
header and that the text survives escaped. It fails on main (the Savings row gets 9 cells for 8 columns). The demo
report is byte-identical before and after.

## Trade-offs and assumptions

- **Line breaks fold to a space, not `<br>`.** `<br>` keeps the layout on GitHub but shows as raw text in renderers
  that strip HTML and in a terminal; a space reads everywhere. Multi-line diag output loses its line structure in the
  Markdown report; the HTML report and `--json` keep it.
- **The Actions reason keeps `|` now** (escaped) instead of turning it into `/`. Anyone grepping old reports for `/`
  in a reason will see `\|` in the raw file.
- **Backslashes in the action id's code span show doubled** in a rendered report, because GFM doesn't unescape `\\`
  inside code spans. Action ids are built from node and GPU names, which in Kubernetes can't hold `\`, so this is
  accepted rather than special-casing the one cell.
- Not changed: the Markdown "Failure risk" table lists the top 5 and the HTML one the top 8. Nothing in the docs or
  tests says which is intended, so it is left as is.
- Not changed: `src/flakiness.mjs` builds its own Markdown tables (device keys, job names, fault classes) without
  escaping; same class of bug, left for its own change.
