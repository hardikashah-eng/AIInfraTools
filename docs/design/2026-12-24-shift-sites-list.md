# `inference shift`: a job's `sites` may be a list

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra inference shift --jobs` reads JSON, JSON lines, YAML or CSV (`readRecords` in `inference-ops/src/cli.mjs`).
`normalizeJobs` in `inference-ops/src/shift.mjs` read a job's allowed sites as
`String(sites).split(/[|;\s]+/)`. That fits the CSV cell `dc1|neocloud-west`, but in JSON or YAML the natural way
to write two sites is a list, `["dc1", "neocloud-west"]` or `sites: [dc1, neocloud-west]`, and `String()` of an array
joins it with a comma: one pattern, `dc1,neocloud-west`, that no site matches. The job then had no slot in its window,
so the plan, and the run-now baseline, put none of its work anywhere: `$0`, every GPU-hour reported late ("Not enough
free GPUs before the deadlines"), exit 0, while the slots had free GPUs. A one-item list worked by accident
(`String(["dc1"])` is `dc1`), which made the failure depend on how many sites a job was allowed.

Reproduced on main with `inference-ops/examples/shift-slots.csv` and one job (150 GPU-hours, hours 0–24, 16 wide) given
three ways: the CSV with `dc1|neocloud-west` ran it on dc1 for $27.30; the same job as JSON or YAML with a two-item
list reported 150 GPU-hours late at $0.

## Fix

A small `sitePatterns` helper: the value goes through the same blank-cell rule as every other field (left out, null
or blank → `*`, every site); a list is read item by item, and each item, like a string, may hold `|`, `;` or
space-separated patterns. A string or a number is a name, as before.

An empty list, an item that is empty, or an item that is not a string or number (an object, null, a boolean) is a
"bad job" error, as a missing `name` already is. A job limited for data residency must not run on every site because
its list came out empty, and running it nowhere without a word is the bug being fixed.

## Trade-offs and assumptions

- `[]` is an error, not "every site". The blank-cell rule reads a left-out or blank `sites` as every site, and an
  empty list could be read the same way; but in a residency field an empty list more often means "nowhere yet" or a
  template not filled in, and silently widening it to every site is the one outcome that breaks residency. An error
  is easy to reverse later if people want the other reading.
- `sites: true` used to become the pattern `true`; it is now an error. Nothing documents a boolean there.
- Commas inside a string are still not a separator. The docs name `|`, and the CSV reader keeps a quoted `"a,b"`
  cell whole; adding comma would change the meaning of an existing quoted cell. A string `"dc1,neocloud-west"` in JSON
  still matches nothing, as before.
- A pattern that matches no slot site (a typo) still reports the job's work as late, not as a bad site name. That is
  a separate, older behaviour, left for its own change.
- The plan itself, the `--json` output and its schema are unchanged.
