# aiinfra sizer: `--set` and `--input` words the model does not know

Date: 2026-12-24. Status: draft PR (bug fix). Follows [2026-12-22-sizer-set-values.md](2026-12-22-sizer-set-values.md),
which checked number and true/false inputs and left word inputs unchecked.

## Problem

`inference-sizer/tools/size.mjs` passed a word input (`wprec`, `kvprec`, `mode`, `kvPolicy`, `concSource`, `attn`,
`hostCpu`) to the model as typed. `src/model.js` looks each one up in a fixed table and reads any other word as a
fallback, so on main (Llama 3.3 70B on B200, default targets), all with exit 0:

- `--set wprec=FP4` (or `BF16`, `int4`): `derive` found no bytes-per-weight entry and used 1 byte, and no tensor-core
  rate and used BF16's. 40 GPUs provisioned; `wprec=fp4` sizes 16. `wprec=BF16` is 1 byte a weight, not 2.
- `--set kvprec=fp4`: no KV byte entry, so 1 byte (FP8).
- `--set mode=aggregated`: `plan` checks for `disagg` and `agg` and otherwise picks the cheaper one, as `auto`.
- `--set kvPolicy=reserved`: anything but `reserve` is paged. `--set concSource=sessions`: anything but `conc` or
  `dau` is `max`. `--set attn=sliding`: anything but `mla` is GQA.
- `--set hostCpu=Xeon-9999`: `hostcpu.js` found no such CPU and used the platform's (Xeon 8570 on B200), while
  `--host-cpu Xeon-9999` already exits 2.

The MCP tool `size_inference` and `aiinfra review` (a workload's `sizer:` block) pass values through `--set`, so an
agent's `{"wprec": "FP8"}` got the same silent plans.

## Fix

In `settingsFor`'s `apply` (every CLI path goes through it), a word input takes one of its options:

- `wprec` and `attn`: the catalog's own options (`MODEL_FIELDS` enums in `src/catalog.js`), read from there.
- `kvprec`, `mode`, `kvPolicy`, `concSource`: the page's select options (`GROUPS` in `src/ui.js`). These are listed in
  `size.mjs`, because the lists live only in the page's UI code and in `model.js`'s lookups. A test reads `ui.js` and
  checks that the CLI accepts exactly the page's options, so the two cannot drift apart unnoticed.
- `hostCpu`: a `HOST_CPUS` id (`accelerators.js`, `hostCpuOf`, as `--host-cpu` takes it) or empty for the platform's.

Anything else exits 2 with `--set kvprec takes one of bf16, fp8 (got "fp4")` (or `--input …`), as JSON with `--json`.
Only `tools/size.mjs` changes; nothing bundled into `dist/index.html` changes. The skill copy in
`skills/inference-sizer/` is regenerated.

## Trade-offs and assumptions

- **Case-insensitive match, not a strict refusal.** `FP4` is read as `fp4`. The mapping is unambiguous, the catalog
  already reads a spec sheet's `"BF16"` as `bf16` for the same field (`check` in `catalog.js`), and `hostCpuOf` already
  matches ids in any case. A word that is not an option in any case is refused. Spaces are not trimmed.
- The four engine lists are duplicated from the page rather than exported from `model.js`. Exporting them would change
  a file bundled into `inference-sizer/dist/index.html`, which an open PR also rebuilds; the test against `ui.js` is the
  guard instead. Moving the lists into `model.js` (and having the page read them) is a reasonable follow-up.
- A run that used to exit 0 on a fallback now exits 2. That is the change. A run with a word in another case now sizes
  what the word names, so its plan can change (`wprec=FP4`: 40 GPUs before, 16 now).
- Not checked: GPU string fields such as `kind` and `vendorKey`, which `--set` also accepts. They are catalog metadata,
  not sizing inputs on the page.
