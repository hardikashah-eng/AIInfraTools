# One trace on every vendor's chip

`fleetscope vendors` replays the same recorded traffic on the same fleet built from each vendor's chip (NVIDIA, AMD,
Intel, and any other vendor the accelerator registry gives full figures for) and compares cost and latency side by
side. It answers "on this traffic, at this SLO, which chip is cheapest?" with the simulator's queueing, bursts, cold
starts, KV cache limits and routing, not from averages.

```bash
node tools/fleetscope.mjs vendors --scenario scenarios/hybrid-chat --trace requests.jsonl          # drawn chips + one per vendor
node tools/fleetscope.mjs vendors --graph fleet.json --trace requests.csv --chips h200,b200,mi355x,gaudi3 --pools on
node tools/fleetscope.mjs vendors --template burst --trace tests/fixtures/vendors-spike.csv --hold gpus --json
node tools/fleetscope.mjs vendors --graph fleet.json --trace requests.csv --price MI355X=3.1,B200=4.2 -o cheapest.json
```

It complements [Studio Decide](../../fleetops/docs/DECIDE.md), which sizes each chip statically with the Inference
Sizer's roofline and queueing model. Decide is quick and needs no trace. `vendors` replays a trace, so it shows what a
burst, a cold start or a full KV cache does on each chip, on your fleet's shape (pools, sites, routers, links).

## How the swap works

For each candidate chip, the chosen pools (all pools, or `--pools ID,…` by id or name) take that chip:

- **GPUs per instance** are re-derived the way the engine does for a pool left on auto: the smallest power of two whose
  combined HBM holds the weights at 65% or less ([README](../README.md#how-performance-is-estimated)). A GPUs-per-instance
  value set on the pool was set for the old chip, so it is dropped. A pool already on the candidate chip is left as drawn.
- **Calibration** stays only on the chip it was measured on. A swapped pool loses its prefill and decode multipliers,
  but keeps its fixed first-token overhead, which is time the gateway and network spend and no GPU
  ([CALIBRATION.md](CALIBRATION.md#a-fixed-first-token-overhead)).
- **Everything else stays**: site, site type, autoscaling, cold start, max batch, power cap (as a share of the new chip's
  board power), routers, links, the Model and SLO nodes.
- A pool named after its chip ("On-prem H100") is renamed, so a bottleneck is reported on the chip that has it.

The identical trace (same requests, same seed) is then replayed through the simulator. When the chosen pools carry more
than one chip, a row for the chips **as drawn** is added as the baseline.

## What is held constant

| `--hold` | Each chip's pools | Use it for |
| --- | --- | --- |
| `slo` (default) | sized to the smallest fleet that meets the SLO attainment target (`--target`, 95%) on this trace | the cheapest chip for this traffic: every row that meets the target delivers the same service |
| `gpus` | keep their GPU count: instances × GPUs per instance (autoscaled pools: min and max), rounded to whole instances of the new chip | what the chip does with the hardware you have now |

`slo` is the default because equal GPU counts are not an economic comparison: one B200 and one H100 cost different
amounts and serve different loads, so at equal counts one chip is over-provisioned and another misses the SLO, and the
cheapest row is often one that fails. Sizing starts from the GPU-equivalent fleet and scales every chosen pool's
instances (fixed size, autoscaling min and max) by one factor, from 0.125× to 8×, by geometric bisection (six steps, as
the stress tools' right-sizing does). Fleets that round to the same instance counts are simulated once. A chip that
misses the target even at 8× is reported as a miss.

## Ranking and the pick

Rows that meet the target come first, cheapest **$ per million output tokens** first; the rest follow by SLO
attainment. The pick is the first row that meets the target, possibly the chips as drawn. `-o FILE` writes the graph
with the pick's chip and fleet applied.

Each row gives SLO attainment, TTFT p50 and p99, TPOT p50 and p99, delivered output tokens per second and requests per
second, peak GPUs, GPU-hours, $/hour, $ per million output tokens, the first bottleneck (the first second that breaches
the SLO and its cause, as in `run`; [STRESS.md](STRESS.md#bottleneck-attribution)), and the graph's lint warnings for
that chip. Throughput is what this trace delivered, not the chip's peak: on an open-loop replay every fleet that keeps
up delivers the same tokens.

## Cost

$/hour is GPU-hours times the price per GPU-hour, plus egress on the links, over the run. Each pool pays the registry's
placeholder price for its site type: `rent` in a neocloud, `onprem` (amortized) on-prem
([accelerators.js](../../inference-sizer/src/accelerators.js)). These are placeholders, not quotes. `--price CHIP=USD`
sets your own price per GPU-hour for that chip on every pool. Sizing never depends on price, so an override changes the
cost columns and the ranking but not the fleets.

## Where each chip's figures come from

The **Figures** column says how far to trust a row:

- **spec-sheet**: the vendor's published figures (HBM, bandwidth, dense TFLOPS), with the source URL in `--json`.
- **estimated**: the registry marks the chip's figures as estimated from announcements, with the fields no source gives
  (`estimated.assumed` in `--json`). Today: Intel Gaudi 3 (BF16 assumed equal to FP8) and Intel Crescent Island (every
  performance figure assumed).
- **calibrated**: every chosen pool on this row keeps multipliers fitted to measurements, which happens only on the
  chip it was calibrated on. **partly calibrated**: some do.

FleetScope simulates the registry's chips that have a board power (`tdpW`), because its power model needs it. The
registry gives none for Google TPUs, AWS Trainium and Inferentia, and the SambaNova SN50 and SN40L, so `vendors` lists them as not simulated and
refuses them in `--chips`. Decide and the Inference Sizer do cover them.

**Default chips:** the chosen pools' own chips, then one chip per vendor: NVIDIA B200, AMD MI355X and Intel Gaudi 3,
the 8-GPU parts each vendor ships in volume (B200 and MI355X are the same HBM3e generation). Crescent Island is left out
of the default because Intel has published no datasheet; name it with `--chips CRI`. A vendor added to the registry
later gets its first spec-sheet chip.

## Example

The burst template (4 on-prem H100 instances of 2 GPUs, an autoscaled H200 neocloud) replaying the synthetic spike in
`tests/fixtures/vendors-spike.csv` (618 requests over two minutes; 3 requests/s with a 25-second spike to 14/s), Llama
3.3 70B at FP8, SLO TTFT ≤ 2 s and TPOT ≤ 60 ms for 95% of requests:

```
#  Chip      Vendor     Figures      Fleet (inst×GPUs)  SLO     TTFT p50 / p99   TPOT p50 / p99    out tok/s  peak GPUs  $/hour   $/M out  first bottleneck
1  MI355X    AMD        spec-sheet   7×1 + 0–7×1        99.4%   0.40 s / 0.72 s  27 ms / 59 ms          1812          7  $18.20   $2.79    On-prem MI355X: decode batches too large (slow tokens)
2  as drawn  NVIDIA     spec-sheet   9×2 + 0–17×1       95.8%   0.49 s / 0.86 s  30 ms / 64 ms          1797         18  $25.20   $3.89    On-prem H100: decode batches too large (slow tokens)
3  H100      NVIDIA     spec-sheet   9×2 + 0–9×2        95.8%   0.49 s / 0.86 s  30 ms / 64 ms          1797         18  $25.20   $3.89    On-prem H100: decode batches too large (slow tokens)
4  B200      NVIDIA     spec-sheet   8×1 + 0–8×1        99.7%   0.44 s / 0.78 s  26 ms / 58 ms          1812          8  $25.60   $3.93    none
5  Gaudi3    Intel      estimated    27×1 + 0–27×1      97.1%   0.96 s / 1.61 s  37 ms / 64 ms          1717         27  $35.10   $5.68    On-prem Gaudi3: decode batches too large (slow tokens)
6  H200      NVIDIA     spec-sheet   21×1 + 0–21×1      97.6%   0.88 s / 1.45 s  33 ms / 63 ms          1756         21  $42.00   $6.64    On-prem H200: decode batches too large (slow tokens)
```

As drawn, the fleet meets the SLO on 30% of this trace's requests (the KV cache fills on-prem in the spike). Sized to
the target, MI355X meets it with 7 single-GPU instances at $2.79 per million output tokens. With `--hold gpus` (8 GPUs on-prem for every chip), H100, H200 and Gaudi 3 miss the SLO and only MI355X
and B200 meet it. The H200 row shows a limit of the swap: on auto, H200 holds the model on one GPU, so it gets single-GPU
instances whose decode batches grow large; two GPUs per instance might be cheaper, and `vendors` does not search that.
Synthetic traffic, placeholder prices and uncalibrated figures: this shows how the command reads, not which chip to buy.

## `--json`

`{ hold, target, slo: { ttft, tpot }, model, pools, seed, chips, rows, pick, unsupported, prices, uncalibrated, trace }`.
Each row: `chip, label, vendor, vendorKey, kind, figures, estimated, source`, the chip's `hbmGB, hbmTBs, tfBf16,
tfFp8` (not on the as-drawn row), `drawn, pools [{ id, name, gpu, gpusPerInstance, auto, min, max, swapped, calibrated }],
factor, simulations, meets, price, slo, ttftP50, ttftP99, tpotP50, tpotP99, outTokPerS, reqPerS, requests, completed,
rejected, lost, peakGpus, gpuHours, costPerHr, costPerMTok, bottleneck { at, where, what }, warnings, rank`. `trace` is
there with `--trace`, `wrote` with `-o`. Deterministic: the same graph, trace and options give the same output.

## What is and isn't validated

- **Tested** (`tests/vendors.test.mjs`) on synthetic traces only: the swap keeps GPU counts and re-derives GPUs per
  instance, the drawn chips reproduce a plain run exactly, calibration stays on its own chip, sizing meets the target or
  reports a miss, the written graph reproduces its row, costs are linear in an overridden price, and output is
  deterministic.
- **Not validated** against any measured cross-vendor run. Every chip uses the same efficiency factors (45% of peak
  dense TFLOPS for prefill, 75% of HBM bandwidth for decode): differences in software stacks (CUDA, ROCm, Intel Gaudi
  software), kernels and serving engines are not modelled, and the MoE all-to-all term uses the same link speeds on
  every chip. Calibrate each vendor's pool on its own measurements ([CALIBRATION.md](CALIBRATION.md)) before acting on
  a ranking.

## Known gaps

- GPUs per instance are not searched: each swapped pool gets the fewest GPUs that hold the weights. To try another
  split, draw the pool on that chip with the GPUs per instance you want: a pool already on a candidate chip is kept as
  drawn.
- One chip per run for all chosen pools. For a mixed fleet (prefill on one vendor, decode on another), run with
  `--pools` per pool, or use the Inference Sizer's `--pd-search`.
- Interconnect: scale-up and scale-out bandwidth from the registry are not used by the serving model.
