# aiinfra inference: a blank number flag is a usage error, not 0

Date: 2026-12-23. Status: draft PR.

## Problem

Every `aiinfra inference` command that reads a single number from a flag goes through `num()` in
`inference-ops/src/cli.mjs`. It refused a bare flag (`true`) and anything `Number()` could not turn into a finite
number, but `Number('')` and `Number(' ')` are 0: ECMA-262's StringToNumber reads a string that is empty or only white
space as 0 ([StringToNumber](https://tc39.es/ecma262/#sec-stringtonumber)). `parseArgs` hands `num()` an empty string
for `--flag ''`, `--flag ' '` and `--flag=`, which is what a shell gives for an unset variable in `--ttl "$TTL"`. Each
of them ran as 0 with exit 0.

Reproduced on main (c866c75) with the repository's example inputs:

- `kv-tiers --trace examples/kv-tiers-trace.jsonl --model qwen3-32b --gpu H100 --replicas 2 --cpu-gb 64 --ttl ''`
  printed "blocks expire 0 s after their last read" and "0.0% of prompt tokens from cache"; the same run without
  `--ttl` reads 87.5%. Exit 0.
- `retire … --date 2026-12-10 --days ''` judged "the next 0 days" and dropped the `long-context` group, which stops
  answering on 2026-12-31 (21 days later, `dead` with `--days 45`). Exit 0.

## Change

`num()` now also refuses a value that is empty after trimming, with the existing usage error (exit 2, the message and
the command's usage on stderr, nothing on stdout). The message quotes the value (`got ""`) so an empty one is visible.
`0`, `' 3 '`, numbers passed as numbers and the default when the flag is absent read as before.

## Trade-offs and assumptions

- **Refuse, not default.** A blank value could instead fall back to the flag's default. Refusing was chosen because a
  blank value is usually a mistake upstream (an unset variable), and the default may be just as wrong for the caller;
  the other number checks in the repository refuse what they cannot read.
- **Narrow.** `Number()` still accepts hex (`0x10`), binary (`0b1`) and exponent (`1e3`) forms; those are not a blank
  read as 0 and are left alone. List flags that split on commas
  (`kv-tiers --ttls`, the size sweep list) parse with `Number()` on their own and are not changed here.
- **Skill copies.** `inference-ops/src/cli.mjs` is copied into three skills (`fleet-query`, `fleetops`,
  `hybrid-path-doctor`); those copies are regenerated with `node scripts/build-skills.mjs`. No dist page bundles it.

## Tests

`inference-ops/tests/blank-number-flags.test.mjs`: `num()` on empty and blank strings, the values that still read, and
`kv-tiers --ttl` / `retire --days` end to end through `tools/inference.mjs` (exit 2, empty stdout). Three of its four
tests fail on main.
