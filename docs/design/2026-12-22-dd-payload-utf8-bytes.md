# `fleetops data export datadog`: payloads measured in UTF-8 bytes

Date: 2026-12-22. Status: draft PR.

## Problem

`toDatadog` (`fleetops/src/findings-metrics.mjs`) splits the findings series into `POST /api/v2/series` payloads of at
most `DD_MAX_BYTES` = 512000. Datadog's limit is "500 kilobytes (512000 bytes)" a payload
(https://docs.datadoghq.com/api/latest/metrics/submit-metrics/, read 2026-12-22). The batching measured each series
with `JSON.stringify(s).length`, which counts UTF-16 code units, not the bytes that are posted. `ddTag` keeps letters of
any script (`\p{L}`), as Datadog does, so a CJK or other non-Latin entity id, command or `--tags` value goes through:
each such character counts 1 but weighs 2 to 3 bytes in UTF-8 (4 for a character outside the BMP, which counts 2).

Reproduction on `main`: 4,000 per-entity rows whose entity ids are Japanese node names (about 190 bytes of tag each)
give two payloads of 511,800 and 363,114 code units, but 671,056 and 475,858 bytes; the first is over the limit and
Datadog rejects it. With every tag (command, entity type, entity id, `--tags`) CJK up to the 200-character tag cap, one
series weighs 2.63 times its string length, so a payload could reach about 1.35 MB.

## Change

Each series and the empty envelope `{"series":[]}` are measured with `Buffer.byteLength(..., 'utf8')`. The `+ 1` for
the comma between series is unchanged (one ASCII byte). For ASCII-only exports bytes equal code units, so they split
exactly as before; the existing tests and `--json` output do not change.

## Trade-offs and assumptions

- `Buffer.byteLength` adds one more pass over each series' JSON; it is linear and cheap next to
  `JSON.stringify`. `TextEncoder` would also work, but `Buffer` is what fleetops' Node-only code already uses, and this
  module is not bundled into a browser page.
- Assumes the payload is posted as UTF-8 JSON, uncompressed, as written to the file. A gzip-compressed post has a
  separate 5 MB decompressed limit on the same page; we still keep each decompressed body under 512,000 bytes, which is
  the stricter of the two.
- `JSON.stringify` escapes lone surrogates, so the bytes measured are the bytes written.
- Not checked against a live Datadog intake; the limit is from the API reference.
