# What an optimization is worth

Kernel work and infrastructure changes compete for the same engineers. `fleetops whatif` puts a number on each before it is built: how much faster a step or a request gets, how much capacity that frees, and what the freed capacity is worth a month. It also tracks how much of that number past changes actually delivered.

```bash
# a 1.3× faster GEMM and 1.2× faster attention on a training job (kernel mix from its newest TraceLens profile)
fleetops whatif job:llama-train --speedup gemm=1.3,attention=1.2 --gpu-hour 2.50
# overlapping communication better (exposed comm 1.5× smaller), or faster data loading
fleetops whatif job:llama-train --speedup comm=1.5,data=2
# a faster decode kernel on a serving pool
fleetops whatif pool:chat --speedup decode=1.25 --gpus 32 --gpu-hour 2.50 --record --at 2026-12-15
# after it ships: measure before and after, and keep the realized saving
fleetops whatif verify
```

```
job:llama-train: compute ×1.25  (measured over 60 steps)
  compute     700.0 ms →   560.0 ms
  comm        200.0 ms →   200.0 ms
  data        100.0 ms →   100.0 ms
  per step: 1.000 s → 860.0 ms: 14.0% faster, 1.16× capacity
  on 64 GPU(s): 6,540.8 GPU-hours a month freed, $16,352 a month
  calibrated: 4 past job change(s) delivered 71% of their predicted saving (52–88%) → expect 10.0%, 4,672.0 GPU-hours a month, $11,680
```

## The model

The model applies Amdahl's law to measured time over a window (`--window`, default 6 h, ending at `--to`):

| Scope | Measured from | Parts |
|---|---|---|
| `job:NAME` | per-rank `step` records (`data import kineto`, `step-log`, NCCL Inspector): median compute, exposed communication and data per step | `compute`, `comm`, `data` |
| `pool:NAME` | `request` records (`data requests` from spans): median prefill and decode per request | `prefill`, `decode` |

The newest `kernel` profile whose `job` is the job or pool (`data import tracelens`) splits compute into kinds of kernel: GEMM, attention (SDPA and flash), elementwise, and so on. A speedup on a kind of kernel applies to its share of compute. For a serving pool, the same mix applies inside prefill and inside decode. Decode is usually more attention- and memory-bound than prefill, so profile each stage separately when the difference matters. Without a profile, use `compute=`.

New time = Σ part ÷ speedup. Capacity scales with 1 ÷ new time. At today's load, the same work needs that share of the GPUs, so the GPUs serving the job or pool are counted from its live placements (or `--gpus`). Freed GPU-hours = GPUs × 730 h × saving. Dollars use `--gpu-hour`. `--gpus` is a whole number above 0, `--gpu-hour` a price above 0 and `--window` a duration above 0 (seconds, or `90s`, `30m`, `6h`, `2d`); anything else is a usage error (exit 2) before anything is measured or recorded.

What is left out, on purpose:
- **Queueing.** A faster service time also shortens queues under load. The model doesn't add that, so for a busy pool the latency gain is a lower bound.
- **Overlap shifts.** A faster compute phase can expose communication that used to be hidden. Profile after the change, and verify.

## Calibration

A prediction is recorded with `--record` (`--id` to name it). The ship time comes from `--at`, or else from the first `change` record for the job or pool after the prediction. `fleetops whatif verify` waits until a window has passed after the ship time. It then measures the same quantity in the window before and the window after, and stores the realized ratio.

Each later prediction for the same kind of scope (training or serving) that touches the same parts reports the **realization**: the observed saving ÷ the predicted saving, as the median over verified predictions, with the range. It also reports the adjusted saving, GPU-hours and dollars. A realization well below 100% means estimates for this fleet run optimistic (overlap, other bottlenecks). A realization near 100% means the profile and the step split describe the workload well.

Predictions are `prediction` records (`event: predicted | verified`) in the store, and appear in `--json` and the MCP catalog (read-only).
