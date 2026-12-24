# Gateway key audit: export times with no zone are UTC

Date: 2026-12-24. Status: draft PR.

## Problem

`aiinfra inference keys` (`inference-ops/src/keys.mjs`) reads each LiteLLM key's `expires`, `created_at` and
`last_active` with `Date.parse`, and `--now` the same way (`inference-ops/src/commands/keys.mjs`). For a date-time
with no offset, ECMAScript's date-time string format takes the machine's local time zone, while a date alone is UTC
(from memory of the spec; the same behaviour is noted in `docs/design/2026-12-23-live-twin-now-utc.md`). So the same
export audited on two machines gave two answers. Reproduction on `main`, a key with `expires: "2026-12-06 01:00:00"`
and `--now 2026-12-06T02:00:00Z`:

| `TZ` of the machine | key state | `--fail` |
|---|---|---|
| UTC | expired | — |
| Asia/Kolkata | expired | — |
| America/Los_Angeles | active (read as 09:00 UTC) | the key is audited as live |

A key last used `2026-09-06T20:00:00` with `stale_after_days: 90` was flagged stale in UTC and Kolkata and not in
Los Angeles, so `--fail --strict` passed or failed depending on where CI ran.

Where such times come from: the repository's example (`inference-ops/examples/keys.json`) and LiteLLM's `/key/list`
responses carry `Z` or `+00:00` (from memory: LiteLLM keeps these in Prisma `DateTime` columns, which hold UTC, and
FastAPI serializes them with an offset). A zone-less value comes from an export read straight from the database
(Postgres `timestamp(3)` without time zone), a spreadsheet round trip, or a hand-written file. Those values are UTC.

## Change

- `parseTime()` in `keys.mjs`: a date-time with no zone (`YYYY-MM-DD` then `T` or a space, `HH:MM`, optional seconds
  and fraction) is read as UTC; anything else goes to `Date.parse` as before (`Z`, offsets, dates, and an unreadable
  value is still `null`, which the audit treats as missing).
- `--now` uses the same reader, so a zone-less `--now` and zone-less export times agree.
- `inference-ops/docs/keys.md` and the `--now` usage line say so.

Test: `inference-ops/tests/keys-utc-times.test.mjs` runs the CLI under `TZ=UTC`, `America/Los_Angeles` and
`Asia/Kolkata`; it fails on `main`.

## Trade-offs and assumptions

- Someone who wrote zone-less times meaning their own local time now gets UTC. LiteLLM's own times are UTC, and a
  date alone was already UTC, so UTC is the reading that matches the source; giving a zone is unaffected.
- Only this tool's reader changes. Other tools in the repository that read zone-less times with `Date.parse`
  (gpu-ledger windows, noted in `docs/design/2026-12-22-ledger-iso-windows.md`) are not touched here.
- `--json` keeps each key's `expires` as written in the export; only the derived `expired` and findings change.
