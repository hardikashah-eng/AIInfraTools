# kv-tiers: a `--ttls` or `--sizes` entry it can't read is a usage error

Date: 2026-12-23. Status: draft PR.

## Problem

`aiinfra inference kv-tiers` reads two comma-separated lists with `Number(x)` per entry
(`inference-ops/src/commands/kv-tiers.mjs`). `Number('')` and `Number(' ')` are 0, and `Number('abc')` is NaN, so on
the example trace (`examples/kv-tiers-trace.jsonl`, Qwen3 32B on H100), all with exit 0:

- `--ttls 60,,300` (a doubled comma) or `--ttls ' '` added a "0 s, 0.0%" row to the TTL table: a lifetime nobody asked
  for, reading as "caching does nothing".
- `--sizes 0,abc,128` swept a NaN size, printed as `0` (`fmt.gb(NaN)` falls back to `'0'`), with the HBM-only hit rate.
- `--sizes -64,128` swept a "-64.0 GB" tier.
- `--sizes 0,,128` swept 0 GB twice.
- A bare `--sizes` or `--ttls` (or `--sizes=`) was dropped silently: the default sweep, or no TTL table.

`--ttls abc` and `--ttls -1` already exited 2; the checks just let 0 through, and `--sizes` had none.

## Change

One local helper, `numList(o, key, ok, what, special)`: absent is `null` (the defaults, as before); a bare flag, a blank
value, or any entry that is empty after trimming, not a finite number, or rejected by `ok` throws the command's existing
`UsageError` (exit 2, usage printed) naming the flag and what it got. `--ttls` keeps `none` and `inf` (any case) and
also takes `infinity`, which `Number` read before. Both lists require 0 or more. Duplicate entries a user typed are kept.

## Not changed

- `--json` output shape (no schema update needed).
- The scalar flags (`--ttl`, `--block`, …) go through `num()` in `inference-ops/src/cli.mjs`, which open PR #351 changes
  for blank values; this change doesn't touch `cli.mjs`.
- The MCP tool `inference_kv_tiers` joins its number arrays with commas, so it is unaffected, except that an empty
  `sizes` or `ttls` array (`--sizes ''`) is now an error instead of the defaults.

## Trade-offs

- A bare `--sizes` was the default sweep; it is now an error. A script that passed an empty variable gets exit 2. The
  alternative (bare means default) hides a typo; the other inference flags (`num`, `need`) already reject a bare value.
- `0x40` and `1e2` still parse (they are finite numbers to `Number`); only empty, non-numeric and negative entries are
  refused.

## Tests

`inference-ops/tests/kv-tiers-lists.test.mjs`: each bad form exits 2 with no stdout; spaced entries, `None`, `inf`,
`Infinity` and `0` still work and match the single-value runs. Two of its three tests fail on main.
