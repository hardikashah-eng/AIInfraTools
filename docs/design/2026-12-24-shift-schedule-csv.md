# `inference shift --schedule-out`: quote names in the schedule CSV

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra inference shift` reads its `--slots` and `--jobs` CSVs with `parseCsv` in `inference-ops/src/cli.mjs`, which
follows RFC 4180: a quoted cell may hold commas, doubled quotes and line breaks. So a job named `"evals, nightly"` or a
site named `"dc1, rack 4"` is read, planned and printed correctly. `--schedule-out` then wrote each schedule row as
`${job},${site},${hour},${gpus}` with no quoting (`inference-ops/src/commands/shift.mjs`).

Reproduced on main with `inference-ops/examples/shift-slots.csv` and a jobs CSV whose first job is
`"evals, nightly",240,0,10,32,*`: the table and `--json` show the job `evals, nightly`, but the file's rows read
`evals, nightly,dc1,0,32`, five cells under the four-column header `job,site,hour,gpus`. Read back with the same
`parseCsv`, the row is job `evals`, site `nightly`, hour `dc1`, gpus `0`. A batch scheduler that follows the file
(the docs name Kueue, Slurm and Ray) would get the wrong job, site and hour, or reject the file. A name with a double
quote came out bare too, which an RFC 4180 reader treats as the start of a quoted cell.

## Fix

A small `csvCell` in `commands/shift.mjs`: a cell holding `,`, `"`, CR or LF is wrapped in double quotes with its quotes
doubled (RFC 4180 section 2, rules 6 and 7); any other cell is written as before. The header and the line endings are
unchanged. The file now reads back, through `parseCsv`, as exactly the rows in the `--json` schedule.

## Trade-offs and assumptions

- Only the schedule file changes. The printed table and `--json` are untouched, so no schema update.
- Line endings stay LF, not RFC 4180's CRLF, so files from plain names are byte-identical to before; `parseCsv` and
  common CSV readers accept LF.
- No spreadsheet formula guard (a leading `'` before `=`, `+`, `-`, `@`, as fleetops' query page does for its CSV
  export). This file is for a batch scheduler, not a spreadsheet, and the guard would change the name a scheduler
  reads; a negative hour would also be altered. Left for a separate change if the file is ever meant for humans.
- The helper is local to `commands/shift.mjs` rather than in `cli.mjs`, which other open work touches and which is
  vendored into skills; there is no other CSV writer in `inference-ops` to share it with today.
- `--schedule-out` still does not create a missing directory (`--out` does). Separate, older behaviour.
