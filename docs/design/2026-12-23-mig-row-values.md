# aiinfra inference mig: a workload cell it cannot read is a usage error

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

`aiinfra inference mig --workloads FILE` (`inference-ops/src/commands/mig.mjs`) reads one row per workload: `name`,
`replicas`, `gpu_share`, and either `memory_gb` or a sizer catalog `model` with `concurrency`, `ctx` and `kv_prec`
(`inference-ops/docs/mig.md`). `workloads()` turned the model cells into memory with `Number(r.ctx) || 4096`,
`Number(r.concurrency) || 8` and `r.kv_prec || 'bf16'`, and only fell through to the model when
`Number(memory_gb) > 0` failed. Reproduced on main through the CLI with Llama 3.1 8B (`llama31-8b`), 16 sequences,
`--gpu H100`:

| row cells | main (exit 0 in every row) |
| --- | --- |
| `ctx` `32k` | 4,096 tokens: 18.6 GB on `3g.40gb`. 32,768 tokens need 78.7 GB, a whole GPU |
| `concurrency` `sixteen` or `0` | 8 sequences: 14.3 GB |
| `memory_gb` `abc` or `-5` beside the model | the model estimate (18.6 GB), the value as written is dropped |
| `kv_prec` `fp9`, or `BF16` | the sizer's `{ bf16: 2, fp8: 1 }[kvprec] \|\| 1` (`inference-sizer/src/model.js`): 1 byte, half the bf16 KV |

The memory figures: 8.03 GB of fp8 weights, and 32 layers × 8 KV heads × 128 dims × 2 (K and V) × 2 bytes = 128 KiB
of bf16 KV per token (the catalog entry, from the model's Hugging Face config), plus the command's 2 GB.
16 × 32,768 × 128 KiB = 68.7 GB, so 78.7 GB in all, more than 95% of `7g.80gb`'s 80 GB.

The `ctx` row is the one that matters: the plan put a workload that needs a whole H100 on a 3g slice, and the
mig-parted config it writes (`--mig-parted-out`) carves that slice for it.

## Fix

`workloads()` reads each number cell through one local helper: a blank or missing cell (the `cell()` rule from
`inference-ops/src/cells.mjs`) takes the default as before; anything else must be a JSON number or a string that reads
as one and pass the column's check, or the command throws its `UsageError` (exit 2, usage on stderr, nothing on
stdout), naming the workload, the 1-based data row and the column:

- `memory_gb`: a number above 0. It is checked whether or not a model is given.
- `ctx`, `concurrency` (only when the model is used): whole numbers of 1 or more.
- `kv_prec` (only when the model is used): `bf16` or `fp8` after trimming and lower-casing, the two precisions the
  sizer's KV byte table has.
- `gpu_share`: a number above 0, as before, now with its own message; `replicas` a whole number of 1 or more.

The check stays in `commands/mig.mjs`; `cli.mjs` is changed by another open pull request (#351) and is copied into
skills, this file is not.

## Not changed

- A `gpu_share` above 1 is still accepted: `docs/mig.md` and `plan()` (`src/mig.mjs`) read it as ⌈share⌉ whole GPUs
  for a workload bigger than one, so refusing it would break a documented input.
- No upper bound on `ctx` against the model's maximum context (`maxCtx` in the catalog). A context above it is a
  question about the model, not an unreadable cell; left for a follow-up.
- `ctx` written as `32k` is refused, not read as 32,768: the other inference commands take plain numbers, and a
  shorthand reader would be a new input format.
- `ctx`, `concurrency` and `kv_prec` beside a readable `memory_gb` are ignored, as before.

## Trade-offs

- `memory_gb` `0` beside a model used to mean "use the model"; it is now an error. A blank cell still means that.
- `fp16` is refused rather than mapped to bf16; the message and docs say to write `bf16` (the same 2 bytes).

## Tests

`inference-ops/tests/mig-row-values.test.mjs` runs the CLI on CSV and JSON rows: each unreadable value above is exit 2
with the workload, row and column named and nothing on stdout; `ctx` 32768 plans a whole GPU at 78.75 GB; blank cells
equal 8 × 4,096 bf16 spelled out; `BF16` reads as bf16 and `fp8` as 14.32 GB; a `gpu_share` of 2 is 2 whole GPUs.
It fails on main (7 of 7). The example (`examples/mig-workloads.csv`) gives byte-identical `--json` before and after.
