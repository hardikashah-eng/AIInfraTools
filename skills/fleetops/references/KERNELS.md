# Kernels to the fleet (TraceLens)

A profiler trace says where one GPU's time went. It doesn't say whether that GPU was healthy, whether its clocks matched the rest of the fleet, or what changed since the last good profile. fleetops has those answers. This brings the two together.

[TraceLens](https://github.com/AMD-AGI/TraceLens) (AMD, MIT licence) turns PyTorch, JAX and rocprofv3 traces into a performance report: a GPU-time split, op and kernel summaries, per-shape roofline efficiency, and collective analysis. It runs on any CPU host.

```bash
# on any machine with the trace (no GPU needed)
TraceLens_generate_perf_report_pytorch --profile_json_path trace_rank0.json --output_xlsx_path rank0.xlsx
#   add --gpu_arch_json_path for % of roofline; --output_csvs_dir DIR writes one CSV per sheet instead

fleetops data import tracelens rank0.xlsx --job llama-70b --node gpu-node-7 --gpu 0 --profile llama-before --t 2026-12-07T18:00Z
fleetops data import tracelens rank0-after/ --job llama-70b --node gpu-node-12 --gpu 0 --profile llama-after
fleetops kernels                                  # the profiles in the store
fleetops kernels llama-before                     # where the time goes, and what to do
fleetops kernels llama-before --vs llama-after    # what grew, and why
```

Without `--node`, the job's placements at the profile's time give the nodes and GPUs.

## One profile

```
llama-before: llama-70b, 2026-12-07T18:00:00Z, 82.0 ms of GPU time; on gpu-node-7/0, clock 2100 MHz (fleet 2100)
  compute 88%, exposed communication 7%, exposed memcpy 0%, idle 5%

What to do, largest first:
  KERNEL        GEMM M=8192 N=28672 K=8192 (aten::mm) runs at 40% of roofline over 31.5 ms, 38% of the profile
                → up to 18.9 ms recoverable: tune or replace the kernel (a tuned GEMM library, a fused or FlashAttention kernel, a better dtype)
```

The findings, ranked by the time each one could recover:

| Finding | When |
|---|---|
| kernel | an op shape whose time × (1 − % of roofline) is more than 3% of the profile; needs roofline sheets (`--gpu_arch_json_path`) |
| host | the GPU is idle more than 15% of the profile |
| communication | more than 10% is communication not hidden behind compute |
| memcpy | more than 5% is exposed memory copies |
| hardware | its GPUs ran below 85% of the clock of same-SKU GPUs elsewhere at the time (device samples ±15 min), or the node had faults or hard log lines: the kernels are fine, the node is not |

`--top N` (default 5) keeps the N kernel findings that could recover the most. N is a whole number, 1 or more: any other
value (`--top 0`, `--top -3`, `--top 2.5`, a bare `--top`) is a usage error, exit 2.

## Two profiles

`--vs` compares the GPU-time split and each kind of kernel, then attributes the difference:

| Cause | When |
|---|---|
| hardware | every kind of kernel (each over 3% of the profile) slowed by the same ratio, matching the drop in GPU clock |
| uniform | the same, but no clock samples or no matching clock drop: a slower GPU, a power cap or a different SKU |
| kernel | one or more kinds slowed by more than 15% while the rest held, with the version differences between the two nodes' inventories and the driver, firmware, model, deploy and config changes between the two times |
| communication | exposed communication grew by more than 3% of the first profile |
| host | idle time grew by more than 3% |

For the detail inside one kind of kernel (kernel names, shapes, launch counts), use TraceLens's own `TraceLens_compare_perf_reports_pytorch`.

## What is read

| Sheet | Level | Fields |
|---|---|---|
| `gpu_timeline` | timeline | `type`, `time ms`, `percent` |
| `ops_summary_by_category` | category | `op category`, `Count`, `total_direct_kernel_time_ms`, `Percentage (%)` |
| `ops_summary` | op | `name`, `Count`, `total_direct_kernel_time_ms`, `Percentage (%)` (top 30, `--top`) |
| `kernel_summary` | kernel | `Kernel name`, `Parent cpu_op`, `Parent op category`, `Kernel duration (µs)_sum` / `_count`, `Percent of total time (%)` |
| any sheet with `TFLOPS/s` (GEMM, SDPA_fwd, CONV_fwd, …) | roofline | `name`, `param: M/N/K` or `Input Dims`, `Compute Spec`, `Kernel Time (µs)_sum`, `TFLOPS/s_mean`, `TB/s_mean`, `Pct Roofline_mean`, `FLOPS/Byte` |
| `coll_analysis` | collective | `Collective name`, `Process Group Name`, `Group size`, `rank`, `In msg size (MB)_first`, `operation_count`, `dur_sum`, `dur_mean` |

The `.xlsx` reader is built in (no dependencies). It reads the cells' values and ignores formulas and styles.

## Limits

- One report is one rank. Import several ranks with `--rank`; a cross-rank comparison is on the roadmap.
- Clocks need `clockMHz` in the device samples (DCGM `DCGM_FI_DEV_SM_CLOCK`, amd-smi). Without them, the hardware finding and the clock-matched cause don't appear.
