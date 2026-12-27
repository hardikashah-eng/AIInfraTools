# Host CPUs in the Inference Sizer: CPU:accelerator ratio and CPU-only serving

Date: 2026-12-21. Status: draft PR.

## Problem

The Inference Sizer counts accelerators only. A serving engine also needs host cores, and too few of them slows a fleet
whose GPUs still have room. vLLM V1 runs, each on its own physical core:
- an API server (HTTP, tokenization, detokenization);
- an engine core (the scheduler's busy loop);
- one worker per GPU.

vLLM's docs call under-provisioning "a common source of performance degradation". A 2026 study of multi-GPU inference
found that "ratios below 4–8 cores per GPU risk measurable slowdown", and that tokenization was up to half of TTFT on
long prompts ([arXiv 2603.22774](https://arxiv.org/abs/2603.22774)). Buyers also ask the reverse question: whether
Xeon or EPYC sockets alone can serve a small model. Intel argues that CPU:accelerator ratios are moving toward 1:1
(as noted in the Dec 20 competitor watch). No
sizer we know of answers either question next to the GPU plan.

## Goal

Every plan says:
- how many host cores and how much host memory each instance and each GPU needs;
- how many hosts each pool takes, and the CPU:accelerator ratio;
- whether the platform's CPU has room;
- when the CPU, not the accelerator, limits the plan, and why.

A CPU-only estimate sizes Xeon (AMX) or EPYC sockets with the same roofline the sizer uses for GPUs. From the owner's
Dec 20 competitor watch, "Where to invest next" #4.

## Goals

- Host CPU SKUs and platforms in the shared registry (`src/accelerators.js`: `HOST_CPUS`, `HOST_PLATFORMS`). Each figure
  cites the vendor's spec page or is marked assumed.
- `src/hostcpu.js`, which covers:
  - `hostPlan(plan)`: processes, cores and memory per instance, hosts per pool, ratio, NUMA fit and bottlenecks;
  - `cpuOnlyPlan(s, cpu)`.
- CLI: `hostCpu` in every `--json` plan (schemas `sizer.plan`, `sizer.compare`), text lines, `--host-cpu ID`,
  `--cpu-only ID`, host coefficients through `--set`, and `hostCpus` in `--list`.
- The page: Host CPU inputs and a Host CPUs card. The FleetScope export carries a CPU KV tier as the pool's offload.

## Non-goals

- Agent tool execution on the host, structured-output grammars and SMT. Cores are physical; vLLM asks for twice as many
  vCPUs with SMT.
- Grace serving on its own. It has no matrix rate here, and it ships only paired with GPUs.
- Changing any GPU count or the accelerator TTFT. The tokenizer's share of TTFT is reported, not added, so existing
  plans, Studio Decide and FleetScope's contract are unchanged.
- Host prices in cost per token. Socket prices are placeholders, used only for the CPU-only estimate.
- A `--cpu-only` output schema. It would mean editing `schemas/commands.mjs`, which three open PRs touch, so it is a
  follow-up.

## Design

```mermaid
flowchart LR
  P[Model.plan result] --> H[hostPlan]
  R[HOST_PLATFORMS / HOST_CPUS] --> H
  K[coefficients: SETTINGS, --set] --> H
  H --> I[per instance: A + E + coordinator + N workers + media cores]
  I --> C[cores per GPU + system cores per host]
  C --> F[NUMA fit per socket, ratio, hosts]
  H --> M[host memory: processes + staged checkpoint + CPU KV tier + OS]
  H --> W[bottlenecks: tokenizer, frontend, scheduler, host-cores, host-memory, tokenizer-latency]
  S[settings + CPU socket as a chip] --> CO[cpuOnlyPlan → Model.plan]
```

**Front end.** The front-end demand is tokenization (the whole prompt, at `tokPerCoreS`), request handling and
streaming per output token. Above 70% of one core, the plan adds API servers (`--api-server-count`) and is CPU-bound.
- Disaggregated plans: both pools tokenize (vLLM's P/D proxy sends each request to both), and only decode streams.
- DP-attention layouts: the process count is `A + DP + N + 1`, with A = DP by default.

**Scheduler.** When the fixed per-step overhead (`stepMs`) is over a quarter of the decode step, the plan warns that
single-thread CPU speed sets throughput.

**CPU-only.** A socket becomes a chip for `Model.plan`:
- memory = channels × 64 GB (assumed);
- bandwidth from the spec page;
- BF16 and INT8 rates from AMX's 1,024 and 2,048 operations per cycle per core;
- sockets per server as the domain.

Its decode efficiency (0.55) is derived from Intel's published Llama-2-7B INT4 run. `fp8` maps to INT8 W8A8 and `fp4`
to INT4 at BF16, as vLLM supports on x86. The output says why one socket wasn't enough, for example a 16K-token peak
prompt is compute-bound on EPYC's assumed AVX-512 rate.

**Package budget.** The npm package is close to its 3 MB limit. The registry block and `hostcpu.js` use short comments,
and their derivations live in `inference-sizer/docs/HOST-CPU.md`.

## Alternatives

- **Fold the tokenizer time into TTFT.** Rejected for now. It would change every existing plan and Studio Decide's
  answers. It is reported, with a warning, until it is measured on real hosts.
- **Put CPU SKUs in `ACCELERATORS`.** Rejected. Every tool reads that list as chips to size, simulate and draw
  power for, and a host CPU is none of these.
- **A fixed ratio rule (for example 8 cores per GPU).** Rejected as the model, because it misses the tokenizer-bound
  and DP cases. It is kept as the floor (4, from the study above).

## Testing

`inference-sizer/tests/hostcpu.test.mjs` covers:
- the registry's arithmetic (bandwidth, AMX rates) and sources;
- vLLM's `2 + N` and `A + DP + N + 1`;
- DGX B200 (1:4, 14 cores per GPU available) and GB200 NVL72 (1:2, 36);
- each bottleneck kind;
- the CPU-only roofline against Intel's 23.4 ms point;
- golden outputs (`tests/fixtures/hostcpu-golden.json`);
- the CLI, the FleetScope export, and the page rendered with a stub DOM.

The schemas are regenerated for `sizer.plan`, `sizer.compare` and `sizer.list`; the change only adds fields. The
dist pages are rebuilt for the sizer, FleetScope and Studio Decide, which inline the registry.

## Risks

- **The coefficients are mostly assumptions.** Request CPU, CPU per streamed token, image decode and memory per process
  are assumed, and tokenizer speed varies with tokenizer and CPU. All are `--set` knobs, and HOST-CPU.md lists what
  to measure.
- **The CPU-only efficiency comes from one published point**, with no SKU or memory named. Treat CPU-only answers as
  directional.
- **The `tokenizer-latency` warning shows on the default example**, where a 16K-token peak prompt takes about 200 ms of
  a 1 s TTFT target. This is intended, but it is new output on every default run.

## Follow-ups

- Measure the front-end coefficients on a vLLM deployment, using API server CPU under `benchmark_serving`, and
  calibrate them like the GPU efficiencies.
- Add host price and power to cost per token and to FleetScope's power model.
- Add a `sizer.cpu` schema and an MCP argument for `--cpu-only`.
- Compare CPU-only against the smallest GPU option in one view: Studio Decide or `--compare`.
- Add more platforms as vendors publish system specs (HGX H100/H200, MI355X, Gaudi 3).
