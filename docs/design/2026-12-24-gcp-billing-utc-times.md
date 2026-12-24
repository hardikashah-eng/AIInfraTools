# gpu-ledger gcp-billing: BigQuery's `UTC` timestamps are times, not skipped lines

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`gpu-ledger import gcp-billing` reads the Cloud Billing export to BigQuery as JSON lines or a JSON array
(`gpu-ledger/src/cloud.mjs`, `gcpBilling`). Its time parser `t()` added `Z` to any time without `Z` or a numeric offset
after swapping the first space for `T`. BigQuery writes a `TIMESTAMP` in a saved JSON result as
`2026-11-20 10:00:00 UTC` (from memory of BigQuery's JSON output; the repo already reads this form in FOCUS exports:
`gpu-ledger/src/focus-import.mjs` `epochOf` and `gpu-ledger/examples/focus/gcp-bill.json`). The parser turned it into
`2026-11-20T10:00:00 UTCZ`, which `Date.parse` rejects, so `start` and `end` were `NaN` and every GPU or TPU line was
counted as `notUsage`.

Reproduced on main by rewriting the repo's own fixture `tests/fixtures/gcp/billing-export.jsonl` to the `UTC` form:

```
gcp-billing: 0 GPU/TPU line(s); skipped {"notAccelerator":1,"commitmentFee":1,"notUsage":5}
0 usage record(s), 0 GPU-h → usage.jsonl
```

exit 0, against 5 records and 25 GPU-hours for the same rows written as ISO. An empty ledger with exit 0 reads as "no
GPU spend".

## Fix

`cloud.mjs` reads times with `epochOf` from `focus-import.mjs`, the parser the FOCUS importer already uses: it strips a
trailing `UTC`, reads `YYYY-MM-DD hh:mm:ss` as UTC, keeps `Z` and numeric offsets, and gives `null` for a time it can't
read. Both callers (`gcpBilling`, `awsCur`) already skip a line whose start or end is `null`, so an unreadable time is
still skipped as `notUsage`. The skill copy (`skills/gpu-ledger/scripts/gpu-ledger/src/cloud.mjs`) is rebuilt; the
skill already ships `focus-import.mjs`.

## Tests

`gpu-ledger/tests/cloud-bq-times.test.mjs` (new): the `UTC` form, with and without fractional seconds, gives the same
records as the ISO form; an unreadable or empty time is still skipped; AWS CUR's ISO, space-separated and `+00:00`
dates keep their meaning; and the CLI end to end writes the records. The `UTC` and CLI tests fail on main.

## Trade-offs and assumptions

- One parser for both importers, rather than a second regex in `cloud.mjs`. A change to `epochOf` now changes the cloud
  importers too; that is the intent (one reading of a bill's times).
- `epochOf` also reads plain epoch seconds (a number, or 9–11 digits). Before, those were `NaN` and skipped; now they
  are times. Epoch milliseconds are not: a 13-digit string is still skipped, and a JSON number in milliseconds would be
  read as seconds. The repo's fixtures for both exports write these fields as strings (that the exports never
  write numbers is from memory), so this was left as is.
- A bare `+00` offset (`2026-11-20 10:00:00+00`, PostgreSQL's text form) is still not read by either parser. Neither
  billing export is known to write it; left as is.
