# `harness-ledger economics --opencost-prom`: escaped label values, a checked window

Date: 2026-12-22. Status: draft PR.

## Problem

`fromPrometheus` (`harness-ledger/src/opencost.mjs`) builds two PromQL queries over OpenCost's
`llm_cost_per_million_tokens` and `llm_cache_savings_fraction` gauges from `--opencost-model`, `--opencost-namespace`
and `--opencost-window`.

- Label values were put between double quotes with every `"` removed. A model or namespace with a quote was asked for
  under another name, so the answer was "no OpenCost inference cost … have: nothing". A backslash was left in, so a
  value ending in one (`…\`) turned the closing quote into `\"` and the query no longer parsed; any other backslash
  sequence was read as an escape and either changed the value or was rejected.
- `--opencost-window` went into `[${window}]` as typed. `1 day` or `24hours` reached Prometheus as a broken range and
  came back as an HTTP error (`prometheus: HTTP 400`, Prometheus' status for a query it cannot parse, from memory) with nothing saying which option was wrong; text with `]` in it changed the query.
- The cache query removed the cost basis from the price selector with a regex that stops at the first `"`, which only
  worked because the quotes had been removed.

Reproduction on `main`: a model `C:\models\llama\` produces `model_name="C:\models\llama\"`; `say "hi"` produces
`model_name="say hi"`; window `1 day` produces `[1 day]`. The new test fails on `main` (2 of 2).

## Change

- Label values are written as PromQL string literals. Prometheus reads double-quoted strings with Go's escaping rules
  (prometheus.io/docs/prometheus/latest/querying/basics, "String literals"); `JSON.stringify` writes `\\`, `\"`, `\n`
  and the other control characters with escapes Go also reads, so it is used as is.
- The window must match Prometheus' duration format: whole numbers with `y`, `w`, `d`, `h`, `m`, `s`, `ms`, largest
  unit first, as in `1h30m` (same page, "Time durations"), and not zero. Anything else is an error naming
  `--opencost-window` before any query is sent.
- The two selectors are built from the same list of label matchers (the price query adds `cost_basis`), so no regex
  edits a built selector.

## Trade-offs and assumptions

- The duration check is stricter than recent Prometheus releases may be (for example a bare number of seconds, or
  experimental duration arithmetic). A window that check refuses can still be written in the plain form. From the docs
  and from memory of the format; not run against a live Prometheus.
- A lone UTF-16 surrogate in a label value is written as `\udXXX`, which Go refuses; such a value cannot be a Prometheus
  label value either. Not handled.
- `--opencost` (the REST source) puts `--opencost-window` into its URL unencoded. That is a separate path (OpenCost's
  own window syntax, which also takes `today`, `lastweek` and date pairs) and is not changed here.
- Exact matching on `model_name` stays: `--opencost-model Qwen3-32B` does not match a `Qwen/Qwen3-32B` label in
  Prometheus, while the REST source matches on the last path part. Not changed here.
- No `--json` change.

## Checked

- `harness-ledger/tests/opencost-promql.test.mjs` (new): quotes and backslashes in model and namespace come back as
  the same values when the queries' string literals are read back, in both queries; eight bad windows are refused with
  no query sent and seven good ones are used as given.
- harness-ledger's suite and its coverage gate, the skill bundle tests, root `npm test`, ESLint.
