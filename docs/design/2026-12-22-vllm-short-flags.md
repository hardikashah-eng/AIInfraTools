# vLLM's single-dash aliases in engine arguments (drift, vllm-preflight)

Date: 2026-12-22. Status: draft PR.

## Problem

`inference-ops/src/drift.mjs` `fromArgs` turns an engine command line into settings. It read only words starting with
`--`, so vLLM's single-dash aliases were skipped: `-tp 4` and `-q fp8` gave no `tensor_parallel_size` and no
`quantization`. vLLM accepts `-tp`, `-pp`, `-dp` and `-q` as aliases of `--tensor-parallel-size`,
`--pipeline-parallel-size`, `--data-parallel-size` and `--quantization` (`vllm/engine/arg_utils.py`, and the
`vllm serve --help` listing; from memory of vLLM's source, not re-read for this change). A long flag before a short
one also took it as its value (`--enable-prefix-caching -q awq` read prefix caching as the string `-q`).

Reproduction on `main`: site A `vllm serve org/m -q fp8 -tp 4`, site B `vllm serve org/m -q awq
--tensor-parallel-size 4`. `aiinfra inference drift --fail` reported `tensor_parallel_size (default) vs 4` (capacity,
wrong: both run TP 4), missed the fp8 vs awq quantization (behavior), and exited 0, so a CI gate on manifests passed.
The same parser feeds `vllm-preflight`, which missed `-q fp_quant` (removed in 0.34) and `-q torchao` (deprecated in
0.35), and `probes`.

## Change

`fromArgs` treats `-tp`, `-pp`, `-dp` and `-q` (with a space or `=`) as their long flags (`dp` and `q` join the
existing `tp` and `pp` aliases), and a flag's value is the next word unless that word is itself a long flag or one of
these short ones. Every other single-dash word is skipped, as before, so `--seed -1` still reads `-1` as the value.

## Trade-offs and assumptions

- Only the four aliases above. vLLM has more (`-O` for the compilation config, `-O3` attached, and data-parallel
  deployment aliases); `-O3` against `--compilation-config '{"level":3}'` would need value normalisation, so it stays
  unread and the docs say so. A wider "any single-dash word is a flag" rule was rejected: it would take negative
  numbers as flags and change SGLang and other engines' parsing through `probes`.
- Attached short values (`-tp4`) are not read; argparse allows them but they are rare in manifests.
- `--json` keeps its shape; only values change for command lines that use the aliases.
