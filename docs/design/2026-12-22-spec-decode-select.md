# spec-decode `--select`: read every matcher or refuse it, and escape values in PromQL

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`aiinfra inference spec-decode --select SEL` narrows the measured acceptance to one model or pool. The reader in
`inference-ops/src/commands/spec-decode.mjs` was a single regular expression, `([a-zA-Z_]\w*)\s*=\s*"([^"]*)"`, applied
with `matchAll`. Whatever it didn't match was skipped without a word, and an empty result means "no filter":

- `--select model_name=llama-3.1-8b` (what is left of `--select model_name="llama-3.1-8b"` once a shell has eaten
  the quotes, and the `name=value` form `fleetops shadow ... --select` takes) matched nothing and measured every model
  on the server pooled together;
- `model_name!="qwen"` and `model_name=~"llama.*"` did the same;
- a value holding an escaped quote (`"a\"b"`) was cut at the backslash.

On the Prometheus path the values went into the query as typed (`${k}="${v}"`), so a `"`, `\` or newline in a value
broke the query or added matchers of its own.

Reproduction on main: the example scrape `inference-ops/examples/spec-decode-after.prom` plus a second model `qwen`
whose accepted-token counters are 30% of llama's. `--select 'model_name="llama-3.1-8b"'` gives acceptance
0.779/0.579/0.410; `--select model_name=llama-3.1-8b` and `--select 'model_name!="qwen"'` give 0.506/0.376/0.266,
the same as no `--select` (both models).

## Fix

- `matchers(sel)` reads the whole string as comma-separated matchers, optionally inside `{ }`: `name="value"` and
  `name='value'` (PromQL strings; `\n` and `\<char>` unescaped as `parseProm` in `inference-ops/src/cli.mjs` already
  does for scrapes) or `name=value` (a bare value). `!=`, `=~` and `!~`, a label given twice, and anything it can't
  read raise a `UsageError` (exit 2) that names the part.
- `promString(v)` writes a value as a PromQL string literal, escaping `\`, `"` and newline, and `promSelector(sel)`
  builds the selector body from it. Prometheus string literals follow Go's escaping rules
  ([Prometheus querying basics, "String literals"](https://prometheus.io/docs/prometheus/latest/querying/basics/),
  from memory of the page; not re-fetched for this change). What `promSelector` writes reads back through
  `matchers` as the same values (tested).

`--json` output is unchanged.

## Trade-offs and assumptions

- **Refuse, not support, `!=` and the regex matchers.** The scrape path matches labels by equality (`promSum` in
  `inference-ops/src/cli.mjs`, shared with skills), so supporting them on `--prom` only would make the two paths
  disagree. Refusing is honest and easy to lift later.
- **The escaper lives in the command, not in `cli.mjs`.** `spec-decode` is the only inference-ops command that puts a
  user's value into a PromQL label; `cli.mjs` is copied into three skills, so a shared helper there would mean
  regenerating them for no caller.
- **Bare values stop at whitespace, quotes, commas, braces, `=`, `~` and `!`.** Model names with those characters
  need quotes. vLLM's `model_name` is the served model name (a Hugging Face id or a path), which fits.
- Not changed: `fleetops/src/shadow-canary.mjs` `selectors()` (namespace and LLMInferenceService names are Kubernetes
  names, which can't hold `"` or `\`) and the KEDA trigger in `fleetops/src/serving.mjs` (the model id comes from the
  catalog, and the file is in an open PR).

## Tests

`inference-ops/tests/spec-decode-select.test.mjs`: bare, single-quoted and braced selectors measure the same as the
quoted one and differ from the pooled reading; refused forms exit 2 with the reason; a fake Prometheus sees
`{model_name="a\"b\\c",pool="x\ny"}` in all three queries; `promString`/`promSelector` escapes and the read-back.
All four fail on main.
