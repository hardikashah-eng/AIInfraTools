# hybrid-tracing: a `--known` offset that is not a number

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`aiinfra fix-skew --known`, `aiinfra hybrid dynamo --known` and the skew-corrector's `--known`/`SKEW_KNOWN` read a JSON
object of measured offsets (chrony's, per machine, in nanoseconds) and handed it to the estimate unchecked.
`estimateFromSamples` set each machine's offset to `Number(value)` and `apply` shifted its spans by
`BigInt(Math.round(offset))`. Reproduced on main (c866c75) with the synthetic trace (`fix-skew --demo`'s generator,
where `batch-1` has no exchange with any other machine) and the Dynamo example:

| `--known` entry | On main |
| --- | --- |
| `"batch-1": null` (also `""`, `false`, `[]`) | `Number()` gives 0: `fix-skew` exit 0, row `batch-1 neocloud measured 0.0`, the machine left as recorded |
| `"dyn-pf-1": null` in `hybrid dynamo` | exit 0, `dyn-pf-1 measured 0 ms` where the example file's 3,000,000 gives `measured 3 ms` |
| `"batch-1": "3ms"` | NaN: `fix-skew` printed a `RangeError` stack trace and exited 1, which it documents as "causality violations remain" |
| the same in `hybrid dynamo` | `hybrid dynamo: The number NaN cannot be converted to a BigInt…`, exit 1 |
| the same in the skew-corrector | it started, then refused every request carrying that machine's spans with a 400 |

An array (`[3000000]`) was read as machine `"0"` and ignored.

## Fix

`knownOffsets(known, what)` in `hybrid-tracing/src/skew.mjs`: `null`/`undefined` is no offsets; anything but a plain
object is an error; each value must be a finite number or a non-blank string `Number()` reads as one (`"3000000"`, the
way OTLP writes `intValue`). Every bad entry is named (up to three, then a count). The estimate calls it, so the library
refuses too; `fix-skew` and the skew-corrector call it right after reading the file, so the error goes through their
existing usage-error path (exit 2); `hybrid dynamo` calls it before the join, so its message names the file (exit 1,
that CLI's code for every error). `createCorrector` validates once at start-up and reuses the result on every re-solve.

`skew.mjs`, `service.mjs` and the tools are not in `build.mjs`'s `MODULES`, so `dist/index.html` does not change. The
two skills that copy `src/` and `tools/` (hybrid-tracing, hybrid-path-doctor) are regenerated.

## Trade-offs and assumptions

- Numeric strings are accepted rather than refused: the offset is still unambiguous and OTLP's own JSON writes 64-bit
  integers as strings. A string with a unit (`"3ms"`) is refused rather than parsed, so the unit is never guessed.
- No range check. An offset written in seconds (`0.003`) still reads as 0.003 ns; a plausibility bound would need a
  sourced limit for clock error, and none is set here.
- A known offset for a machine that is not in the traces is still ignored without a word, as before.
- No `--json` shape changes: a run that succeeded before gives the same output.
