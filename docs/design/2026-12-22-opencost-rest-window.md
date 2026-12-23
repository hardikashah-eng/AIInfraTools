# `economics --opencost URL`: the window as one query value, and HTTP errors by status (harness-ledger)

Date: 2026-12-22. Status: draft PR.

## Problem

`harness-ledger economics --opencost URL` asks OpenCost's `/inferenceCost/total` for measured self-host prices. In
`harness-ledger/tools/harness-ledger.mjs` the request URL was built with `--opencost-window` pasted into the query
string, and the response went straight to `.json()`:

- **The window was not encoded.** OpenCost's API takes a window as a duration (`7d`) or as a `start,end` pair of
  RFC 3339 timestamps (from memory of OpenCost's API docs, not re-read for this change); RFC 3339 section 5.6 allows a
  `+hh:mm` offset. In a query string `+` decodes to a space and `&` starts a new parameter (WHATWG URL Standard,
  `application/x-www-form-urlencoded` parsing). Reproduction on `main` with a local server: the window
  `2026-11-19T00:00:00+05:30,2026-11-26T00:00:00+05:30` arrived as `2026-11-19T00:00:00 05:30,...`, and
  `7d&costBasis=list` arrived as window `7d` plus a second `costBasis`.
- **HTTP errors were read as JSON.** A 503 or 404 page from OpenCost (or a proxy in front of it) failed with
  `harness-ledger: Unexpected token '<', "<html><bod"... is not valid JSON`, which hides the status. The
  `--opencost-prom` path in `src/opencost.mjs` already checks `r.ok` and says `prometheus: HTTP <status>`.

## Change

The window is passed through `encodeURIComponent`, and a response that is not `ok` throws
`opencost: HTTP <status> <statusText> from /inferenceCost/total`, which the CLI prints and exits 1 on, as for any other
error. The file and saved-answer paths are unchanged.

## Trade-offs and assumptions

- The error names the path, not the full URL, so a URL with credentials in it is not echoed to stderr. The user knows
  which `--opencost` URL they passed.
- A 200 answer that is not JSON still fails with the parse error; only non-2xx statuses are reported by status.
- The fix stays in `tools/` (the CLI) and leaves `src/opencost.mjs` alone; moving the REST fetch next to
  `fromPrometheus` would read better but overlaps open work on that file.
- `--engine-metrics URL` in the same file has the same missing `.ok` check (an error page is read as metrics text and
  reported as "no prefix-cache metrics"); it is left for a separate change.
- No `--json` output changes.
