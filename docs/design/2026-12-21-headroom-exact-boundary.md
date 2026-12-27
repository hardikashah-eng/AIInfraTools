# Inference Sizer: headroom applied exactly

Date: 2026-12-21. Status: draft PR.

## Problem

`computeLoad` (inference-sizer/src/model.js) grows the peak load by the capacity headroom as `x × (1 + headroom / 100)`.
For most whole-number headrooms that factor is not exact in binary floating point (1.1, 1.12, 1.35…), so a load that
is a whole number of streams comes out a hair above it: `1600 × 1.12` is 1792.0000000000002, `100 × 1.1` is
110.00000000000001. The sizer then takes `Math.ceil(Cs / streamsPerInstance)`. When the load lands exactly on a
multiple of what one instance holds (often the 256-sequence cap per GPU), the ceiling adds a whole instance.

Reproduction on main: `node inference-sizer/tools/size.mjs --model llama31-8b --gpu B200 --set conc=1600 --set
headroom=12 --set concSource=conc` sizes 8 × 1 GPU in 2 nodes (16 GPUs provisioned). 1,599 sessions size 7 GPUs in
1 node. 1,792 streams at 256 each is 7 GPUs; with the N+1 spare they fit one 8-GPU node.

## Change

Apply headroom as `x × (100 + headroom) / 100`. For a whole-number load and headroom the product is an exact integer,
and IEEE 754 division is correctly rounded, so whenever the true result is a whole number the computed one is that
number. The same helper grows the DAU token rate and the request rate, so the three stay consistent. `load.h` (the
factor, used for display) is unchanged.

## Trade-offs and assumptions

- Fixes the source of the error rather than adding a tolerance to every `Math.ceil`: no epsilon to choose, and no
  risk of rounding a genuinely larger load down. Other ceilings over continuous physics (prefill capacity, token
  rates) are not exact boundaries and are left alone.
- Exact only when `conc × (100 + headroom)` is exactly representable (true for any realistic whole-number inputs);
  fractional headroom such as 12.5 is exact too when the result is a whole number.
- Results move only where the old product overshot a whole number; every existing test and golden figure is
  unchanged.
