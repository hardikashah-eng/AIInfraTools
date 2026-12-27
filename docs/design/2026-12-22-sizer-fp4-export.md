# Inference Sizer: export FP4 weights to FleetScope as FP4

Date: 2026-12-22. Status: fix.

## Problem

`inference-sizer/src/fleetscope.js` turned the sizer's weight precision into FleetScope's with
`s.wprec === 'bf16' ? 'bf16' : 'fp8'`, and noted that "FleetScope has no FP4 path". FleetScope's engine has had one
for weight memory: `profile()` in `fleetscope/src/engine.js` holds `wPrec: 'fp4'` at 0.5625 bytes per weight, the same
figure as the sizer's `derive()` in `inference-sizer/src/model.js` (4-bit values plus their block scales), and
`fleetscope/tests/engine.test.mjs` checks it on Kimi K3.

So an FP4 plan was replayed with 1/0.5625 = 1.78× its weights. The export sets GPUs per instance (`tp`) from the
plan, so FleetScope could not pick a wider layout: KV capacity shrank, and on a tight layout it vanished. Reproduced
on `main` (1fccbb4) with `aiinfra sizer --model deepseek-v3 --gpu B300 --set wprec=fp4 --fleetscope g.json`: the plan
is disaggregated with a 2-GPU prefill pool (377 GB of weights on 2 × 288 GB); FleetScope held 671 GB there and gave
the pool `kvCap` 0. Llama 3.1 405B at FP4 on B200 replayed at 2.8% of seconds within SLO, 10.8% with the fix.

## Change

Export `wPrec` as the sizer's own `wprec` when FleetScope sizes it (`bf16`, `fp8`, `fp4`; anything else stays `fp8`,
as before). The FP4 note now says what is still different: FleetScope's GPU profiles carry BF16 and FP8 TFLOPS only
(`GPUS` in `engine.js`), so it computes FP4 at the FP8 rate.

## Trade-offs and what is left

- **The replay still misses on FP4 plans that are compute-bound.** With the fix, Llama 3.3 70B at FP4 on B200 replays
  at 5.3% SLO; giving FleetScope B200's FP4 TFLOPS (9,000 dense, from the accelerator registry) in a scratch run lifts
  it to 96%. That change is in `fleetscope/src/engine.js` and `fleetscope/dist`, which an open pull request (#283,
  MoE FP4 weight reads in the decode step) also changes, so it is left for a follow-up.
- **FleetScope's page offers FP8 and BF16 weights only.** A graph loaded with FP4 shows FP4 on the model card and
  neither weight button selected; pressing one switches the model away from FP4. Adding the option rebuilds
  `fleetscope/dist`, so it goes with the follow-up above.
- Only the exporter and the Inference Sizer page change. No `--json` output changes.
