# MCP inference tools: every input the CLI documents reaches the CLI

Date: 2026-12-23. Status: draft PR (bug fix).

## Problem

Each `inference_*` MCP tool in `mcp/inference.mjs` has an input schema and a `cli()` that turns the arguments into
`aiinfra inference <command> … --json`. `cli()` only emits flags named in its map, and `callTool` in
`mcp/server.mjs` does not refuse arguments a tool doesn't know (it checks required ones only). So an input missing
from a map is dropped without a word, and the tool answers as if it had never been sent.

On main:

- `inference_spec_decode` had no `kv_prec`, though `spec-decode` reads `--kv-prec` (`kvprec: o['kv-prec'] || 'bf16'`)
  and the KV bytes each decode step reads set the ridge batch (`ridgeBatch` in `inference-ops/src/spec-decode.mjs`).
  For Llama 3.3 70B on one H100 at `ctx` 1024 the ridge is ~367 at BF16 and ~196 at FP8 (half the KV bytes per
  token, from the sizer's catalog). At batch 200 the CLI with `--kv-prec fp8` says every k is slower and to turn
  speculation off; the MCP tool, sent `kv_prec: "fp8"`, said "Set num_speculative_tokens=1 (now 3): 1.16× vs 0.91×".
- `inference_kv_tiers` had no `bw_cpu`, `bw_nvme`, `bw_shared` (`--bw-*`, load bandwidth into a replica: it decides
  whether loading a block beats recomputing it).
- `inference_lora` had no `osl`, `tpot` (the default slot time is `osl × tpot + 0.5 s`).
- `inference_coldstart` had no `weights_gb` (a model the catalog doesn't have, or a fine-tune with extra heads).

All four are named in the command's usage text.

## Fix

Add the properties to each tool's schema (optional, with the CLI's defaults in the description; `kv_prec` as the enum
`bf16 | fp8`, the two precisions the sizer's KV lookup knows) and to its flag map. Nothing else changes: the CLI does
the parsing and validation it already does.

A new test, `tests/mcp-inference-inputs.test.mjs`:

1. runs `inference_spec_decode` with `kv_prec: "fp8"` through `callTool` and checks it returns what the CLI returns
   with `--kv-prec fp8` (ridge batch, action and recommendation), and that the example is one where the precision
   changes the plan;
2. checks the other six inputs reach their flags;
3. reads every installed inference command's `meta.usage` and fails when a flag it names (in the synopsis or at the
   start of an option line) is not emitted by the tool's `cli()` for a sample of every schema property.

## Trade-offs and assumptions

- Left out on purpose, listed in the test: `--fail`, `--fail-on-change` and residency's `--strict` (exit-status gates
  for CI; over MCP a gated exit 3 would mark the call an error while the answer is already in the result), and
  kv-tiers' `--max-reads` (a memory guard of the CLI process the server spawns; its error names `cache_block`, which
  the tool takes).
- The usage scan is a heuristic: it skips engine flags quoted in prose (`--router-mode`, `--extra_llm_api_options`)
  and a flag written after a space inside a synopsis bracket (`--tpot` in `[--duration-s 8 | --osl 300 --tpot 0.03]`),
  which is why test 2 checks `tpot` directly. A false positive shows up as a failing test naming the flag, not as a
  wrong answer.
- Unknown arguments are still accepted and ignored by `callTool`. Refusing them would catch the next gap at call
  time, but it would break clients that send extra keys today; not changed here.
- The open fix for `--kv-prec` values (#354) refuses anything but `bf16`/`fp8` on the CLI; the MCP enum is the same
  pair, so the two agree whichever merges first.
