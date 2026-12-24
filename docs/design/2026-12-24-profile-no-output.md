# harness-ledger workload profile: a class with no output tokens is bound `unknown`

Date: 2026-12-24. Status: draft PR.

## Problem

`bound()` in `harness-ledger/src/profile.mjs` picks what most likely limits a workload class: the KV cache, prefill,
decode or both. After the KV-cache check it reads `freshPerOutput` (fresh input tokens per output token), which
`stats()` sets to `null` when the class has no output tokens. `null >= 8` is false, but `null <= 1` is true in
JavaScript (`null` compares as 0), so such a class was read as decode-bound and the message then called
`null.toFixed(2)`.

Every command that builds the profile failed with `Cannot read properties of null (reading 'toFixed')`, exit 1:
`harness-ledger profile` and `harness-ledger assess` (`aiinfra assess`, the MCP tool `workload_assess`), for one class
with no output tokens among any number of others. Inputs where that happens:

- a Mooncake-format trace whose lines have no `output_length` (the field is read as `r.output_length || 0` in
  `mooncake.mjs`);
- a gateway or OpenTelemetry export without usage on the answer, or calls that produced no output.

Reproduction on `main`: a two-line Mooncake trace with `timestamp`, `input_length` and `hash_ids` only;
`harness-ledger profile trace.jsonl` and `harness-ledger assess trace.jsonl` exit 1 with that message.
`doctor`, `advise` and `report` don't build the profile and were not affected.

## Change

- `bound()`: when `freshPerOutput` is `null`, the class is bound `unknown`, with the reason (`no output tokens recorded
  in N calls: the prefill/decode balance can't be read`). The KV-cache check still runs first, since it reads only the
  cache share and context sizes.
- No `more-prefill`, `spec-decode` or `fp8-kv` advice follows from `unknown` (those read the ratio). The traces
  can't call a class with no output `reasoning` (that check needs output); one a class map names `reasoning` keeps the
  reasoning advice, as before.
- Classes with output tokens are unchanged.

## Checked

- New `harness-ledger/tests/profile-no-output.test.mjs`: a class with no output is `unknown` and gets no
  prefill/decode advice; a class with output next to it keeps `decode`; `profile` and `assess --json` on a Mooncake
  trace without `output_length` exit 0. All three fail on `main`.
- `harness-ledger` suite, root `npm test`, `node scripts/schemas.mjs` (the demo data has output on every class, so
  the inferred schema is unchanged; `bound` was already a free string).

## Trade-offs and assumptions

- `unknown` rather than `prefill`: a prefill-only workload (embeddings) is prefill-bound, but in these inputs zero
  output tokens far more often means the source didn't record them. Calling it `prefill` would add advice to buy prefill
  capacity on a guess. The reason text names the prefill-only case so a reader with embeddings can read it that way.
- `bound` gains a value. The schema types it as a string with no enum, so a consumer that switches on the four old
  values sees a fifth; that is listed in the CHANGELOG.
