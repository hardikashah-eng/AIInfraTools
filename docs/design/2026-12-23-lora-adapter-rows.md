# aiinfra inference lora: an adapter row it can't use is exit 2, not a row left out of the plan

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`normalizeAdapters` (`inference-ops/src/lora.mjs`) turned the `--adapters` rows into `{ name, rank, rps }` and then
kept only `a.name && a.rank > 0 && a.rps >= 0`. It raised an error only when no row was left. So, on main:

- `rank` `sixteen`, `rps` `1x` (the CSV reader keeps a cell that isn't a number as a string; `Number()` gives NaN), a
  negative rate, a rank of 0 or below, or a row with values but no name: the row was dropped without a word.
- The plan, the `--max-loras` / `--max-lora-rank` / `--max-cpu-loras` flags, the slot memory and the per-replica
  routing map then covered only the adapters left, and the command exited 0. With five rows of which four were bad,
  it printed "LoRA: 1 adapters" and `--max-cpu-loras 1`.
- A rank above 512 passed through: `slotRank` returns the rank itself when no accepted value is at or above it, so
  the plan printed `--max-lora-rank 1024`. vLLM accepts only 8, 16, 32, 64, 128, 256, 320 and 512 (the list in
  `RANKS` and in `inference-ops/docs/lora.md`; from memory, vLLM's `LoRAConfig` refuses any other value, and newer
  releases also take 1), so that flag would stop the engine from starting.
- JSON that is an object rather than a list crashed with `rows.map is not a function` (exit 1); a `null` row crashed
  with a TypeError.

## Fix

`normalizeAdapters(rows, file)` checks each row in turn and throws the command's `UsageError` (the dispatcher prints
it with the usage and exits 2), naming the file, the 1-based data row, the adapter when it has a name, and the field:

- not a list of rows, or a row that isn't an object;
- no name (`name`, `adapter` or `id`);
- a rank that isn't a whole number from 1 to 512 (blank: 16, as before);
- a rate (`rps`, else `requests_per_day`, else `requests_per_hour`, the same precedence as before) that isn't a finite
  number 0 or above (none given: 0, as before).

A row with every cell blank is skipped, as the CSV reader already skips an empty line. "no adapters" and a duplicate
name were plain errors (exit 1); they are usage errors now (exit 2), like every other input error of the command.
`slotRank` is unchanged; with ranks capped at 512 it always finds an accepted value.

## Trade-offs and assumptions

- Refuse, don't skip: one bad row stops the whole plan. A plan that quietly sizes for fewer adapters is the worse
  failure, because its flags look right.
- A row with a rank but no name and no rate was dropped on main, and an existing test relied on that; it is now an
  error. A row that is wholly empty is still skipped.
- Non-integer ranks are refused: a LoRA rank is a matrix dimension.
- The 512 cap follows the repo's own list of accepted values. If vLLM widens it, `RANKS` is the one place to change.
- `--json` output is unchanged for inputs that worked before; an input error is now on stderr with exit 2 instead of
  `{ "error": ... }` on stdout with exit 1 for the two errors that were plain.
