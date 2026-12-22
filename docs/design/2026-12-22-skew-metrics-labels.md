# skew-corrector `/metrics`: escaped label values, and routes that take a query string

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`hybrid-tracing/src/service.mjs` (the service behind `aiinfra skew-corrector`) writes one gauge row per clock domain,
labelled `domain`, `site` and `method`. The domain is the sender's `host.name` (or the next of `skew.mjs`'s
`DOMAIN_KEYS`) and the site is its `site` resource attribute, so both are whatever the collectors send. On main:

- The label writer deleted `"` and escaped nothing else. A domain ending in a backslash (`trail\`) came out as
  `domain="trail\"`, where the closing quote is escaped: the line no longer parses, and a Prometheus scrape fails as a
  whole, so every machine's offset disappears from the dashboards, not just that one. A line feed in a value split the
  sample over two lines, with the same result. A backslash elsewhere (`NEO\node-6`) was written bare; the text format
  allows only `\\`, `\"` and `\n` inside a label value, so a reader takes `\n` in that name for a line feed. A quote
  was dropped, so `gpu"4"` was exported as `gpu4`, a name no `/offsets` row or trace carries.
- `/metrics`, `/offsets` and `/healthz` matched the whole request URL, so `GET /metrics?module=skew` (a scrape job
  with `params:`) or `/healthz?probe=1` got 404, though `POST /v1/traces?…` already matched on the path.

The Prometheus text format: "label_value can be any sequence of UTF-8 characters, but the backslash (`\`),
double-quote (`"`), and line feed (`\n`) characters have to be escaped as `\\`, `\"`, and `\n`, respectively"
([exposition formats, text format details](https://prometheus.io/docs/instrumenting/exposition_formats/#text-format-details)).

## Fix

- One `labelValue` helper in `service.mjs` escapes `\` first, then `"` and line feed, as the format says, for all
  three labels (`method` is one of the solver's own words today; escaping it costs nothing and keeps the rule in one
  place). Values are kept as sent, so the `domain` a dashboard filters on is the one `/offsets` and the traces use.
- Routing reads the path before `?` once and matches every route on it.

## Trade-offs and assumptions

- A domain that had a `"` in it now exports under its real name instead of the stripped one, so a saved query on the
  stripped name stops matching. We judged a name that matches the traces worth more than keeping a mangled one; no
  test or doc on main used a quoted domain.
- Carriage return and other control characters are left as they are: the format names only these three escapes.
- The query string is ignored, not read: no route takes parameters today.
- `/metrics` is still `text/plain; version=0.0.4`, the format whose escaping rules these are. No `--json` output
  changes.

## Tests

`hybrid-tracing/tests/service-metrics-escape.test.mjs` posts the synthetic fleet with four domains renamed
(`NEO\node-6`, `gpu"4"`, `trail\`, a name with a line feed), reads `/metrics` back with a strict reader of the text
format, and checks every domain comes back as sent with the offset `/offsets` reports; and asks for `/metrics`,
`/offsets` and `/healthz` with query strings. Both tests fail on main (the `trail\` line does not parse; the routes
answer 404). Tested on synthetic data only; not scraped by a live Prometheus.
