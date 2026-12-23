# fleetops CSV imports: quoted fields, fully quoted files and a byte order mark

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

Six fleetops importers split each CSV line on every comma (`line.split(',')`):

| Importer | Code | What went wrong on main |
| --- | --- | --- |
| `data import acme` | `src/adapters/public.mjs` `acme` | a quoted comma moved every later column, so the row's `state` was not a status and the job was dropped; a fully quoted file imported 0 jobs, with no error; a byte order mark made the header `\uFEFFjob_id`, so every job was `acme:undefined` |
| `data import azure-llm` | `public.mjs` `azureLlm` | a quoted header (`"TIMESTAMP"`) stopped the import with "expected TIMESTAMP, ContextTokens, GeneratedTokens columns" |
| `data import gentd26` | `public.mjs` (its own `csvRows`) | a quoted comma in `lora_request_trace.csv` shifted `checkpoint_model_version_id` and the status; a quoted header dropped every row |
| `data import rcaeval` | `src/adapters/rcaeval.mjs` `metricsWide` | a quoted header stopped the import ("expected a time (or timestamp) column"); `logs.csv` and `traces.csv` in the same adapter were already read as RFC 4180 |
| `data import philly-machines` | `src/adapters/philly.mjs` `machines` | quotes stayed in node names, and a quoted GPU count or memory read as NaN |
| `data import racks` | `src/adapters/topology.mjs` `racks` | `n1,r1,"San Jose, CA"` gave the site `"San Jose`; a quoted header stopped the import ("racks file needs a node column") |

RFC 4180 section 2 (https://www.rfc-editor.org/rfc/rfc4180) lets any field be quoted and a quoted field hold commas,
doubled quotes and line breaks. Such files are common (from memory, not tested here): spreadsheets and CMDB exports
quote a value with a comma, PowerShell's `Export-Csv` quotes every field, DuckDB's `COPY … TO` quotes all with
`FORCE_QUOTE`, and Excel's "CSV UTF-8" writes a byte order mark. A racks file, the one CSV here a person usually
writes by hand or exports from an inventory tool, is the likeliest to carry a comma in a site or PDU name.

## Fix

fleetops already had a streamed RFC 4180 reader: `csvRows(chunks)` in `src/adapters/openrca.mjs`, which `data import
openrca` uses on large log files. CONTRIBUTING.md asks for no copies of shared helpers inside a tool, so the fix
reuses it rather than adding another reader:

- `openrca.mjs` gains `csvRecords(chunks)`, the same state machine yielding records as arrays of cells (header
  included); `csvRows` is now `csvRecords` plus the header-keyed objects, with the same output as before except that
  a record of whitespace-only cells is skipped (an all-blank line carries no data; the old line-split importers
  skipped such lines too).
- `azureLlm` and `acme` read records lazily, so `--limit` still stops early on a large trace; the header is trimmed,
  which also removes a byte order mark (`String.prototype.trim` strips U+FEFF).
- `gentd26`'s private `csvRows` copy is gone; it uses the shared one.
- `metricsWide`, `machines` and `racks` read arrays, so positional columns, empty header names and repeated names
  behave as before.

`philly.gpuUtil` is left on `split(',')`: it takes lines from `readLines` (the file is read line by line, many GB for
the full trace), its cells are a timestamp, a machine ID and numbers, and a quoted line break could not be honoured
there anyway.

## Checked

- `fleetops/tests/csv-quoted.test.mjs` (new, 7 tests): six fail on main; all pass with the fix.
- `cd fleetops && npm test`: 613 tests, 597 pass, 16 skipped, 0 fail.
- `node build-infrascry.mjs --check` and `node build-decide.mjs --check`: these adapters are not bundled into a page.
- Speed on 1,000,000 synthetic Azure rows: about 1.8 s on main, about 3.0 s with the reader (character by
  character), with lower heap use (about 323 MB vs 444 MB) since lines are no longer split into one big array.

## Trade-offs and assumptions

- Slower per row (about 1.6x on the Azure synthetic file) for correctness; still about 3 s per million rows.
- An unterminated quote now swallows the rest of the file into one cell, as RFC 4180 readers do; before, the line
  split kept later lines. The files these importers read are machine-written, so that should not occur.
- A header-only Azure file with the right columns returns no records, as before; one with wrong columns still errors.
