# aiinfra sizer: `--set` and `--input` values the model cannot use

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

`inference-sizer/tools/size.mjs` turned each `--set NAME=VALUE` and each `--input` value into a number when the
text was a finite number, `true`/`false` into booleans, and kept anything else as it was. Nothing checked the value
against the input it was for, so on main (Llama 3.3 70B on B200, default targets: 24 GPUs provisioned):

- `--set tpot=abc` printed a plan, "TPOT NaN ms (targets 1000 / abc ms)", 8 GPUs provisioned, and exited 0.
  `--json` reported `found: true` and `targets.tpotMs: "abc"`. A unit typed with the number did the same: `ttft=1s`
  printed "prefill: NaN × 1 GPU" and "NaN GPUs serving → 1 × 8-GPU nodes", exit 0.
- `--set conc=` (an empty value, e.g. an unset shell variable) and `--set conc=-5` sized 16 GPUs: the concurrency
  target was dropped and the plan sized for the DAU traffic alone, with exit 0.
- `--set nPlus1=no` kept the string `"no"`, which is truthy, so the N+1 spare stayed (24 GPUs); `nPlus1=false`
  gives 16.
- `--set conc` (no `=`) said `Unknown input "con"`.
- The MCP tool `size_inference` passes its `inputs` object as `--set k=v`, so an agent's `{"tpot": "fast"}` or
  `{"conc": null}` got the same silent plans.

The page does not have this problem: its number fields ignore an empty or non-finite value (`onInput` in
`inference-sizer/src/ui.js`), and every number field has a `min` of 0 or more there.

## Fix

In `settingsFor` (the one place every CLI path, `--compare`, `--pd-search`, `--prefill-gpu`/`--decode-gpu` and
`--cpu-only`, builds its settings), each value is checked against the type of the input's current value (default,
model, GPU or calibration):

- A number input takes a finite number of 0 or more. Anything else exits 2 with
  `--set tpot takes a number, 0 or more (got "abc")` (or `--input …`), as JSON on stdout with `--json`, through the
  CLI's existing `die`.
- A true/false input (`nPlus1`, the only one) takes `true` or `false`.
- `--set` without `NAME=` exits 2 with `--set takes NAME=VALUE (got "conc")`.

String inputs (`mode`, `wprec`, `kvPolicy`, `hostCpu`, …) are not checked; numbers given as text (`"800"` in
`--input`) are still read as numbers. Only `tools/size.mjs` changes; nothing bundled into `dist/index.html` changes.
The skill copy in `skills/inference-sizer/` is regenerated.

## Trade-offs and assumptions

- "0 or more" for every number input: no default, model or GPU field in the catalog is negative, and the page's
  `min` for every number field is 0 or more (`inference-sizer/src/ui.js`, `GROUPS`; `catalog.js`, `MODEL_FIELDS`,
  `GPU_FIELDS`). The page's other minimums (e.g. `tpot` 2 ms, `memUtil` 50%) are not enforced here, because the page
  does not enforce them either (they are HTML hints) and a low value sizes a plan or says none fits, which is honest.
- The type comes from the input's current value, so an input whose model or GPU entry has no value yet (`null` or
  absent) is not checked. None of the built-in entries has such a field.
- A run that used to exit 0 with a NaN or truthy-string plan now exits 2. That is the change.
- Not checked: string inputs against their options (`--set mode=foo` sizes as `auto`), and `--set` given last with
  no value, which is still skipped.
