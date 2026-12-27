# Host CPUs

Sizers count accelerators. The serving engine also needs host CPU cores: an API server process for HTTP,
tokenization and detokenization, an engine-core process that runs the scheduler's busy loop, and one worker process
per GPU. Too few cores slows TTFT and throughput even when the GPUs have room. Every plan now sizes the host as well,
in `src/hostcpu.js`. The sizer can also estimate serving a small model on CPU sockets with no accelerator.

```bash
node tools/size.mjs --model llama33-70b --gpu B200                       # every plan: host CPU lines and hostCpu in --json
node tools/size.mjs --model llama33-70b --gpu H100 --host-cpu Xeon-6980P  # pick the host CPU
node tools/size.mjs --model gpt-oss-120b --gpu B200 --set conc=2000 --set dau=0 --set avgIn=4000 --set avgOut=100   # tokenizer-bound
node tools/size.mjs --model llama31-8b --cpu-only Xeon-6980P --set conc=8 --set dau=0 --set ttft=3000 --set tpot=100
```

On the page, the **Host CPU** inputs pick the CPU, a CPU KV tier and images per request. The **Host CPUs** card shows
processes and cores per instance, cores per GPU, hosts, the CPU:accelerator ratio and host memory.

## Method

**Host.** A chip's host comes from the vendor's system spec where one names it (`HOST_PLATFORMS` in
`src/accelerators.js`). NVIDIA DGX B200 has 2 Xeon Platinum 8570 (112 cores) and 2 TB for 8 GPUs. GB200 NVL72 has
1 Grace (72 cores, 480 GB) per 2 GPUs, and a host is taken as one compute tray of 2 superchips (assumed). Any other chip
gets a 2-socket host with up to 8 GPUs and no CPU named (assumed). The output then says how many cores to buy.
`--host-cpu ID` or `--set hostSockets=… gpusPerHost=… hostMemGB=…` overrides the host.

**Processes per instance.** vLLM V1 runs `2 + N` processes for N GPUs: an API server, an engine core and a worker per
GPU, each needing a physical core. With data parallelism (wide EP with DP attention, the sizer's `DP… attn · EP…`
layouts) it runs `A + DP + N + 1`, with A API servers (default A = DP) and a DP coordinator.

**Front end.** One API server is single-threaded. It does:
- tokenization: `rate × avg prompt ÷ tokPerCoreS`. The whole prompt is tokenized before the prefix-cache lookup.
- request handling: `rate × reqCpuMs`.
- streaming: `output tokens/s × streamCpuUs`, which covers incremental detokenization, output processing and the SSE
  chunk.

When that is over `apiUtilMax` of one core, the plan needs more API servers (`--api-server-count`) and says it is
**CPU-bound**. Disaggregated plans count both pools: vLLM's P/D proxy sends each request to prefill and then decode, so
both tokenize it, and only decode streams. Images decode on their own cores at `mmItemsPerCoreS`.

**Cores per GPU** = cores per instance ÷ GPUs per instance, plus `sysCoresPerHost` ÷ GPUs per host. The recommended
figure is at least `floorCoresPerGpu`.

**NUMA and PCIe.** A GPU's worker runs on the socket its PCIe root sits on, so each socket must hold the cores of its
`GPUs per host ÷ sockets` GPUs. The check is `fit`: ok, tight (over 80% of the socket) or short.

**Host memory per host** is the sum of:
- `procMemGB` for each process;
- the checkpoint staged once per instance (`weightStage`);
- the CPU KV tier (`cpuOffloadGB` per instance);
- `sysMemGB`.

`cpuOffloadGB` is vLLM's offloading connector `cpu_bytes_to_use` (total pinned host memory for the instance), or
LMCache's `max_local_cpu_size` × workers. Size it from your own trace with `aiinfra inference kv-tiers`. A non-zero
value also turns on the pool's CPU offload in the FleetScope export.

**Warnings.** The plan warns when:
- `tokenizer` or `frontend`: one API server can't keep up.
- `tokenizer-latency`: tokenizing the peak prompt on one core takes over `tokTtftWarn` of the TTFT target. The
  accelerator TTFT estimate doesn't include it.
- `scheduler`: the fixed per-step overhead (`stepMs`: scheduling, sampling, launch) is over `stepShareWarn` of the
  decode step. Small models on fast GPUs are set by single-thread CPU speed.
- `host-cores`: a socket is short of cores.
- `host-memory`: a host is short of memory.

`cpuBound` is true for the first, third and fourth kinds.

**CPU-only.** One socket stands in for one GPU in `src/model.js`. It uses the socket's memory (channels × `cpuDimmGB`),
memory bandwidth, and matrix TFLOPS: AMX on Xeon, an assumed AVX-512 rate on EPYC. Sockets per server form the
scale-up domain, because vLLM's CPU backend runs one TP rank per NUMA node. vLLM on x86 serves BF16, INT8 W8A8 and INT4
(AWQ/GPTQ) weights, so here `fp8` means INT8 W8A8 at the INT8 rate, and `fp4` means INT4 weights computed at BF16. The
`cpu*` settings replace the GPU engine assumptions. The output names the reason a single socket wasn't enough, for
example a long peak prompt whose prefill is compute-bound on a CPU.

## Coefficients

| Setting | Default | Source |
| --- | --- | --- |
| processes `2 + N`, `A + DP + N + 1` | 1 core each | vLLM, [Optimization and Tuning: CPU Resources for GPU Deployments](https://docs.vllm.ai/en/stable/configuration/optimization/): "The minimum is `2 + N` physical cores (1 for the API server, 1 for the engine core, and 1 per GPU worker)" |
| `tokPerCoreS` | 80,000 tokens/s | [GPUTOK, arXiv 2603.02597](https://arxiv.org/abs/2603.02597) Table 1: the HF GPT-2 tokenizer takes 49.4 ms for 4,096 tokens and 1,673 ms for 131,072 (~78–83K tokens/s). tiktoken is ~185–219K. |
| `floorCoresPerGpu` | 4 | [arXiv 2603.22774](https://arxiv.org/abs/2603.22774) §II-B: "ratios below 4–8 cores per GPU risk measurable slowdown". Its long-prompt TTFT improved 1.36–5.40× from #GPUs+1 cores to plenty, and tokenization was up to 50% of TTFT for long sequences. |
| `cpuOffloadGB` | 0 | vLLM [KV offloading](https://docs.vllm.ai/en/stable/features/kv_offloading_usage/): `cpu_bytes_to_use`, "Total bytes of host memory reserved for the CPU tier across all workers", pinned |
| `mmItemsPerCoreS` | 40 images/s | assumed. vLLM loads media on CPU threads in the API server, 8 per server by default (same vLLM page). |
| `reqCpuMs` | 2 ms | assumed |
| `streamCpuUs` | 30 µs per output token | assumed |
| `apiUtilMax` | 0.7 | assumed |
| `sysCoresPerHost` | 4 | assumed |
| `procMemGB` | 4 GB | assumed |
| `sysMemGB` | 64 GB | assumed |
| `weightStage` | 1 | assumed |
| `stepShareWarn` | 0.25 | assumed |
| `tokTtftWarn` | 0.1 | assumed |
| `cpuEffDecodeBW` | 0.55 | derived from [arXiv 2311.00502](https://arxiv.org/abs/2311.00502) Table 3: Llama-2-7B INT4 (group 32) runs at 23.4 ms per token on one 4th Gen Xeon socket. 6.74B params × 0.5625 bytes ÷ 23.4 ms = 162 GB/s, which is 53% of an 8-channel DDR5-4800 socket. The paper names neither the SKU nor the memory. |
| `cpuEffPrefill` | 0.3 | assumed |
| `cpuEffDecodeComp` | 0.3 | assumed |
| `cpuStepMs` | 1.5 ms | assumed |
| `cpuMaxSeq` | 64 | assumed |
| `cpuReserveGB` | 16 GB | assumed |
| `cpuDimmGB` | 64 GB | assumed |
| `cpuUpiGBs` | 100 GB/s | assumed |
| `cpuNicGbps` | 100 Gb/s | assumed |

Every setting takes `--set name=value`. The CPU-only settings (`cpu*`) also apply with `--cpu-only`.

## Host CPU catalog

All figures are per socket, from the vendor's spec page.

| CPU | Cores | Memory | TDP | Matrix TFLOPS (BF16 / INT8) | Source |
| --- | --- | --- | --- | --- | --- |
| Xeon Platinum 8480+ | 56, 2.0 GHz | 8 × DDR5-4800 = 307 GB/s | 350 W | 114.7 / 229.4 (AMX) | [intel.com](https://www.intel.com/content/www/us/en/products/sku/231746/intel-xeon-platinum-8480-processor-105m-cache-2-00-ghz/specifications.html) |
| Xeon Platinum 8570 | 56, 2.1 GHz | 8 × DDR5-5600 = 358 GB/s | 350 W | 120.4 / 240.8 (AMX) | [intel.com](https://www.intel.com/content/www/us/en/products/sku/237264/intel-xeon-platinum-8570-processor-300m-cache-2-10-ghz/specifications.html) |
| Xeon 6980P | 128, 2.0 GHz | 12 × DDR5-6400 = 614 GB/s (MRDIMM-8800: 845) | 500 W | 262.1 / 524.3 (AMX) | [intel.com](https://www.intel.com/content/www/us/en/products/sku/240777/intel-xeon-6980p-processor-504m-cache-2-00-ghz/specifications.html) |
| EPYC 9655 | 96, 2.6 GHz | 12 × DDR5-6400, 614 GB/s (AMD's figure) | 400 W | 31.9 / 63.9 (assumed) | [amd.com](https://www.amd.com/en/products/processors/server/epyc/9005-series/amd-epyc-9655.html) |
| Grace (in GB200) | 72 | up to 480 GB LPDDR5X, up to 512 GB/s | not published | none (host only) | [nvidia.com](https://www.nvidia.com/en-us/data-center/gb200-nvl72/) |

How the derived columns are worked out:
- **Bandwidth** is channels × MT/s × 8 bytes where the vendor gives no figure.
- **AMX rates** use Intel's [AMX brief](https://www.intel.com/content/dam/www/central-libraries/us/en/documents/2022-12/accelerate-ai-with-amx-sb.pdf):
  1,024 BF16 and 2,048 INT8 operations per cycle per core, × cores × base clock. AMX may run below base clock, so the
  clock is marked assumed.
- **EPYC rates** are assumed, because AMD publishes no per-cycle matrix rate. The assumption is two 512-bit FMA pipes
  with AVX-512 BF16 dot products (128 BF16 FLOPs per cycle per core), and twice that for INT8.

Socket prices are placeholders.

## What is validated

- **Synthetic data only.** The process counts follow vLLM's documented formula. The ratios check against NVIDIA's
  published systems: DGX B200 has 14 cores per GPU, and GB200 NVL72 has 36. Tests and golden outputs:
  `tests/hostcpu.test.mjs` and `tests/fixtures/hostcpu-golden.json`.
- **One published CPU run.** The CPU-only decode step lands within 10% of arXiv 2311.00502's 23.4 ms. Its efficiency
  was derived from that same point, so this checks the arithmetic, not the model.
- **Not validated** against a measured host: tokenizer throughput on your tokenizer and CPU, API-server CPU per request
  and per token, host memory, or a CPU-only serving run. Measure them on your own hosts: `top` on the API server
  process under load, `py-spy` on the engine core, and vLLM's `benchmark_serving` on a CPU deployment. Then set the
  coefficients with `--set`.
- **Not modelled:**
  - tool execution or other agent work on the host;
  - structured-output grammars;
  - hyperthreads (count physical cores; vLLM asks for twice as many vCPUs with SMT on);
  - CPU contention from other tenants;
  - Grace serving on its own.
