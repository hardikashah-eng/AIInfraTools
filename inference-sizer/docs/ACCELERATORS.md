# Accelerator registry

`src/accelerators.js` is the one list of chips and vendors that every tool in the repo reads:

| Reader | What it takes |
| --- | --- |
| Inference Sizer catalog (`src/catalog.js`) | the spec-sheet figures, for sizing |
| FleetScope engine | the same figures plus board power and on-prem cost, for simulation |
| fleetops power model | board power by telemetry SKU name, when the exporter doesn't report the limit |
| fleetops serving manifests (vLLM, llm-d) | the vendor's Kubernetes resource, vLLM images and KV-cache buffer device |
| fleetops Kubernetes inventory | the vendor's resource and product labels |
| gpu-health | nothing directly; every `vendorKey` must have a gpu-health vendor profile (`gpu-health/src/vendors.mjs`), and a test checks that (the few whose profile is still to come are listed, with the reason, in `tests/accelerators.test.mjs`) |

## Add a chip

Add an entry to `ACCELERATORS`. Use per-chip dense figures: halve "with sparsity" numbers, and divide rack or system
totals by the chip count. Set `source` to the vendor's spec page, and give board power (`tdpW`) and a `match` regex
for the names telemetry reports. Put more specific names first; for example, GB200 must come before B200. Prices are
placeholders, not quotes. Then run `npm test` at the repo root: `tests/accelerators.test.mjs` validates every entry.

A chip that only shows up in telemetry, with no full spec sheet, goes in `OTHER_SKUS` with `tdpW` and `match`.

## Add a vendor

Add an entry to `VENDORS` with:
- the Kubernetes resource and product labels;
- the telemetry tool and exporter;
- the collective library;
- the vLLM images;
- the KV-cache buffer device.

Then add a gpu-health vendor profile, which maps the exporter's metrics, fault codes and repair commands. Any tool
that meets a vendor without an adapter stops with an error that lists the vendors it knows. It never falls back to
NVIDIA.

## Estimated chips

Some chips matter to buyers before a complete datasheet or a measured run exists. They go in `ACCELERATORS` with
`estimated: { basis, assumed, note }`, and their label ends in "(estimated)", so the Sizer's GPU list, its hint line,
`aiinfra sizer` text output and `--compare` all say so. `assumed` names each field no source gives, and `note` says how
it was derived. `--json` carries the same object as `gpuEstimated` (absent for every measured chip).

| Chip | From the sources | Assumed (derivation in the entry's note) |
| --- | --- | --- |
| Intel Gaudi 3 OAM | 128 GB HBM2e, 3.7 TB/s, 1,835 TFLOPS FP8, 24 × 200 GbE on die, 900 W, 8 per node | BF16 equal to FP8 |
| AWS Trainium2 | trn2.48xlarge: 16 chips, 1.5 TB, 46 TB/s, 20.8 PF FP8 → per chip 96 GB, 2.9 TB/s, 1,300 TF | BF16 half of FP8, NeuronLink, EFA per chip |
| AWS Trainium3 | 144 GB HBM3e, 4.9 TB/s, NeuronLink 2 TB/s per chip; 362 PF MXFP8 per 144-chip UltraServer; u-trn3x64 | BF16 half of FP8 |
| SambaNova SN50 | 64 GB HBM2e, 432 MB SRAM, DDR5 tier, 1.6 PF BF16, 3.2 PF FP8, 16 per SambaRack | HBM bandwidth, ports per RDU; the DDR5 tier is not modelled |
| Intel Crescent Island | 160 GB LPDDR5X, 350 W, PCIe Gen5 x16, air-cooled | bandwidth and every throughput figure |
| AWS Inferentia2 | 32 GB HBM, 820 GB/s, 190 TFLOPS BF16 and cFP8, NeuronLink 384 GB/s per device; inf2.48xlarge: 12 chips, 100 Gb/s, $12.98/h | NeuronLink per direction, network per chip; 190 TF taken as dense |
| SambaNova SN40L | 64 GB HBM, 1.8 TB/s, 520 MB SRAM, 1.5 TB DDR tier, 638 BF16 TFLOPS, no FP8, 8 per node | RDU-to-RDU and network bandwidth (SN50's); the DDR tier is not modelled |

Replace an estimate with the datasheet figure when it is published, take the field out of `assumed`, and drop the
`estimated` object once nothing is assumed and the chip has a measured run in `docs/VALIDATION-*.md`.

New vendor adapters came with them: `gaudi` (`habana.ai/gaudi`, hl-smi, HCCL), `neuron` (`aws.amazon.com/neuron`,
neuron-ls, the instance type names the chip), `sambanova` (no public device plugin resource: `k8sResource: null`) and
`intel` (`gpu.intel.com/xe`, xpu-smi, oneCCL). None has a validated vLLM image here, so fleetops' serving manifests ask
for `--image` rather than guess one, and refuse a vendor with no Kubernetes resource.

## Host CPUs

`HOST_CPUS` lists CPU sockets: cores, memory channels and bandwidth, TDP and matrix TFLOPS, each from the vendor's
spec page, with any derived figure named in `assumed`. `HOST_PLATFORMS` names the host a chip ships in where the
vendor's system spec does (DGX B200: 2 × Xeon Platinum 8570, 2 TB; GB200 NVL72: 1 Grace per 2 GPUs). The Sizer's host
CPU sizing and CPU-only estimate read them; see [HOST-CPU.md](HOST-CPU.md). Add a CPU with a `source`, and a platform
only when a vendor system spec names its CPU.

## Cloud TPUs

TPU v6e (Trillium), v5p and TPU7x (Ironwood) are in the registry with `kind: 'tpu'`, from Google's TPU pages. Their
figures are adjusted to the sizer's model:
- ICI bandwidth is halved to per direction.
- `domain` is the chips on one TPU VM host: 8 on v6e, 4 on v5p and TPU7x. The sizer treats ICI between hosts in a
  slice as data-center network, so tensor parallelism beyond one host is costed pessimistically.
- TPUs publish no board power, so FleetScope's power model leaves them out.
- Prices are on-demand $ per chip-hour.

## Cloud instance types

`INSTANCES` maps machine types to a chip and a count, so bills and node labels name the GPU:
- AWS: P4, P5, P6, G4dn, G5, G6, G6e, Trn2, Inf2.
- GCP: A2, A3, A4, A4X, G2, and the TPU machine types (`ct6e-…`, `ct5p-…`, `tpu7x-…`, `ct5lp-…`).

`tpuTopology(chip, n)` gives GKE's slice topology for `n` chips (`2x4`, `2x2x1`, …).

## Sources for the newer chips

| Chip | Figures | Source |
| --- | --- | --- |
| MI355X | 288 GB HBM3E, 8 TB/s, 2516.6 / 5033.2 / 10066.3 dense BF16 / FP8 / FP4 TFLOPS, 7 × 144 GB/s Infinity Fabric (504 GB/s per direction), 1400 W | [AMD product page](https://www.amd.com/en/products/accelerators/instinct/mi350/mi355x.html), [brochure](https://www.amd.com/content/dam/amd/en/documents/instinct-tech-docs/product-briefs/amd-instinct-mi355x-gpu-brochure.pdf) |
| MI350P | 144 GB HBM3E, 4 TB/s, 1150 / 2300 / 4600 dense BF16 / FP16 matrix, OCP-FP8 and MXFP4 TFLOPS (2.3 / 4.6 PF BF16 / FP8 with structured sparsity), PCIe 5.0 x16 add-in card (64 GB/s per direction; AMD names no Infinity Fabric links for it), 600 W TBP (450 W configurable). Eight per server and 400 Gb/s per card are assumed, as for the RTX PRO 6000 | [AMD product page](https://www.amd.com/en/products/accelerators/instinct/mi350/mi350p.html) |
| MI325X | 256 GB HBM3E, 6 TB/s, 1307.4 / 2614.9 dense BF16 / FP8 TFLOPS, 896 GB/s peer-to-peer (448 per direction), 1000 W | [AMD product page](https://www.amd.com/en/products/accelerators/instinct/mi300/mi325x.html), [datasheet](https://www.amd.com/content/dam/amd/en/documents/instinct-tech-docs/product-briefs/instinct-mi325x-datasheet.pdf) |
| TPU v6e | 32 GB HBM, 1.64 TB/s, 918 BF16 TFLOPS, ICI 800 GB/s bidirectional, 8 chips per host, 4 × 200 Gbps NICs per host | [Cloud TPU v6e](https://docs.cloud.google.com/tpu/docs/v6e) |
| TPU v5p, TPU7x | v5p: 95 GiB, 2765 GB/s, 459 TFLOPS. TPU7x: 192 GiB, 7.37 TB/s, 2307 BF16 / 4614 FP8 TFLOPS. ICI 1200 GB/s bidirectional for both | [TPU7x (Ironwood)](https://docs.cloud.google.com/tpu/docs/tpu7x) |
| GB300 NVL72 | rack: 20 TB HBM3e and 576 TB/s, 360 / 720 PFLOPS BF16 / FP8 (with sparsity), 1080 PFLOPS FP4 dense, 1.8 TB/s NVLink per GPU; ÷ 72 per GPU. Board power 1400 W from [InferenceX](https://inferencex.semianalysis.com/chips/gb300-nvl72) | [NVIDIA GB300 NVL72](https://www.nvidia.com/en-us/data-center/gb300-nvl72/) |
| Gaudi 2 OAM (HL-225H) | 96 GB HBM2e, 2.46 TB/s, 432 / 865 BF16 / FP8 TFLOPS on the matrix engines, 600 W; 24 × 100 GbE, 21 in the 8-card all-to-all (262.5 GB/s per direction), 3 out (300 Gb/s) | [Intel Gaudi 3 white paper, Tables 1 and 8](https://cdrdv2-public.intel.com/817486/gaudi-3-ai-accelerator-white-paper.pdf), [Intel Gaudi 2 article (ports)](https://www.intel.com/content/www/us/en/developer/articles/technical/habana-gaudi2-processor-for-deep-learning.html) |
