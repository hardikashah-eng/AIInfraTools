# FleetScope: a MoE model's FP4 weights are read at FP4 size

Date: 2026-12-22. Status: fix.

## Problem

`fleetscope/src/engine.js` `profile()` sizes a pool's weights at 2, 1 or 0.5625 bytes per weight for BF16, FP8 and
FP4 (`wBytes`). The decode step's weight read (`weightRead`, which sets `a`, the fixed part of each decode step) used
its own precision table, BF16 2 and everything else 1:

```js
const weightRead = Math.min(wBytes, m.active * 1e9 * (m.wPrec === 'bf16' ? 2 : 1) * (m.params > m.active ? 3 : 1));
```

A dense model reads all its weights, so the `min` with `wBytes` hid the error. A mixture-of-experts model reads three
times its active weights, well under `wBytes`, so at FP4 it read 1 byte per weight: Kimi K3 at FP4 on 16 B300s had the
same `a` as at FP8 (0.00625 s), and the 671B MoE (37B active) at FP4 read 111 GB per step instead of 62.4 GB.

## Change

One bytes-per-weight figure (`bpw`) serves both the weights held and the weights read. FP4 stays at 0.5625 bytes:
4-bit values plus one 8-bit scale per 16-value block (NVIDIA's NVFP4 layout, recalled, not re-checked here), the figure
the Inference Sizer already uses (`inference-sizer/src/model.js`, `skills/inference-sizer/references/METHOD.md`).

## Effect

- FP4 MoE pools: the weight-read part of each decode step falls to 0.5625 of what it was. Prefill, KV and the
  all-to-all term are unchanged.
- Dense models at any precision, and MoE at FP8 or BF16: unchanged (tested).
- The browser page only offers FP8 and BF16 weights; FP4 is reached through a graph's model node (`wPrec: "fp4"`),
  as the existing engine test does. No `--json` shape changes.

## Not changed

- The factor 3 on the active weights (experts touched across a batch) and the 0.75 bandwidth efficiency.
- FP4 compute still uses the GPU's FP8 TFLOPS (`tflops`), which understates FP4 tensor-core throughput on Blackwell;
  that is a separate modelling choice.
- The Inference Sizer's FleetScope export (`inference-sizer/src/fleetscope.js`) still maps FP4 to FP8.

## Tests

`fleetscope/tests/moe-fp4-weight-read.test.mjs`: the FP4/FP8 weight-read ratio is 0.5625 for Kimi K3, the 671B MoE
and Llama 70B at the same TP; the 671B MoE's `a` equals 3 × 37e9 × 0.5625 bytes over its bandwidth plus 3 ms; BF16 is
still twice FP8. Two of the three fail on main.
