# spec-decode `--kv-prec`: refuse a precision the sizer doesn't know, read the known ones in any case

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`aiinfra inference spec-decode` passed `o['kv-prec'] || 'bf16'` straight to `stepModel` (`inference-ops/src/spec-decode.mjs`),
which goes through `modelFacts` (`inference-ops/src/cli.mjs`) to the sizer's `derive`. The sizer counts KV bytes per
element as `{ bf16: 2, fp8: 1 }[s.kvprec] || 1` (`inference-sizer/src/model.js`), so any other value is FP8's 1 byte.
`BF16`, a typo (`fp9`), `int8`, `fp4`, an empty value and a bare `--kv-prec` (parsed as `true`) all planned as FP8
and exited 0. The flag was not in `--help` either.

Reproduction on main (one H100, `llama31-8b`, `--accept 0.8,0.6,0.45 --batch 64 --ctx 1024`):

- `--kv-prec bf16`: "Keep num_speculative_tokens=3: 2.50× decode speed at batch 64." exit 0
- `--kv-prec BF16` (or `fp9`): "Set num_speculative_tokens=2 (now 3): 2.19× vs 2.03× at batch 64", exit 0

At long contexts the step is memory-bound at every batch and the two precisions give the same plan, so the error only
shows where KV bytes move the ridge batch: short contexts and large batches.

## Fix

`kvPrec(v)` in `inference-ops/src/commands/spec-decode.mjs`: no flag is `bf16` as before; `bf16` and `fp8` are read
after trimming and lower-casing; anything else, an empty value and a bare flag raise a `UsageError` (exit 2,
`--kv-prec: one of bf16, fp8 (got "fp9")`). It runs at the top of `run()`, before any scrape file is read or
Prometheus is queried. `--help` and `inference-ops/docs/spec-decode.md` list the flag. `--json` output is unchanged.

## Trade-offs and assumptions

- **Fixed in the command, not in the sizer.** `inference-sizer/src/model.js` is bundled into the Inference Sizer and
  FleetScope pages (`dist/index.html`) and copied into six skills, and an open PR (#348) rebuilds FleetScope's dist. A guard
  there would also change what the browser pages do with a value their own select box never sends. The precision list
  is the sizer's (`bf16`, `fp8`); if the sizer learns another, this list has to follow. Open PR #353 adds the same
  two-value list to `mig`; a shared helper in `inference-ops/src/cli.mjs` would serve both, but that file is in open
  PR #351 and copied into three skills.
- **Case-insensitive, not exact.** `BF16` and `FP8` are how vendors and the sizer's own report print the names; there
  is no other precision they could mean.
- **An empty or bare flag is refused, not the default.** Before, `--kv-prec ''` happened to read as bf16 (the `||`)
  while a bare `--kv-prec` read as FP8; a flag given with no value is more likely a broken script than a request for
  the default, and the other inference flags are moving the same way (open PR #351).
- Not changed: `aiinfra inference kv-tiers --kv-prec` has the same `|| 'bf16'` pass-through
  (`inference-ops/src/commands/kv-tiers.mjs`), but that file is in open PR #352; it is a follow-up. The MCP tool
  `inference_spec_decode` (`mcp/inference.mjs`) does not pass a KV precision at all, so it always plans at bf16.

## Tests

`inference-ops/tests/spec-decode-kv-prec.test.mjs` (new): bf16 and fp8 give different plans in the chosen case (so the
test can tell them apart); `BF16`, ` Bf16 `, `FP8` and `--kv-prec=BF16` plan as their lower-case names; `fp9`, `int8`,
`fp4`, `''`, `'  '` and a bare flag exit 2 naming `--kv-prec` with nothing on stdout; the check runs before a missing
`--metrics` file is read. Three of the four tests fail on main.
