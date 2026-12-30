/* The accelerator registry: every chip the tools know, in one place, and what each vendor's stack needs.
   The Inference Sizer's catalog, FleetScope's GPU table, fleetops' power model and serving manifests all read it, so a
   new chip or vendor is one edit here (plus a gpu-health vendor profile if its exporter is new).

   ACCELERATORS  chips with full spec-sheet figures, usable for sizing and simulation
     id, label, vendor (display), vendorKey (key into VENDORS and gpu-health's vendor profiles), kind (gpu | tpu | …)
     hbmGB, hbmTBs, tfBf16, tfFp8, tfFp4   per chip, dense (sparsity figures halved; rack or system totals divided)
     scaleUpGBs   chip-to-chip link, per direction (NVLink, Infinity Fabric, ICI); domain: chips per scale-up domain
     nicGbps      scale-out network per chip; nodeKW: max power per domain where the vendor publishes it
     tdpW         board power on the spec sheet (TBP/TDP; none for cloud-only chips that don't publish it); match: regex
                  for the SKU names telemetry, Kubernetes labels and bills report
     gkeAccelerator  GKE's cloud.google.com/gke-tpu-accelerator value, for TPU node selectors
     price, onprem  placeholder $/chip-hour (rent, and amortized on-prem cost for FleetScope), not quotes
     short        FleetScope's key and short label, where it differs from id; source: spec sheet URL
     estimated    { basis, assumed: [fields], note }: figures from announcements and spec sheets, not from a measured run
                  or a complete datasheet. `assumed` names the fields no source gives (derived as the note says). The
                  label ends in "(estimated)" so every page and CLI line shows it
   OTHER_SKUS    chips seen in telemetry but not sized (only power and vendor): id, vendorKey, kind, tdpW, match
   VENDORS       per vendor: Kubernetes resource and labels, telemetry tools, collective library, serving images
                 (k8sResource null where the vendor publishes no device plugin resource; images without vllm where no
                 validated vLLM image is known: serving manifests then ask for --image)
   HOST_CPUS     host CPU sockets (cores, memory channels and bandwidth, TDP, matrix TFLOPS) for host-CPU and CPU-only sizing
   HOST_PLATFORMS  the host a chip ships in where the vendor's system spec names it (CPU, sockets, GPUs per host, memory)
   INSTANCES     cloud instance types → { cloud, chip (registry id or SKU), gpus }, for bills and node labels

   Order matters for match: more specific names first (GB200 before B200, H100 PCIe before H100). */
(function (root) {
  'use strict';

  const VENDORS = {
    nvidia: {
      name: 'NVIDIA', kind: 'gpu', k8sResource: 'nvidia.com/gpu', productLabels: ['nvidia.com/gpu.product', 'cloud.google.com/gke-accelerator'],
      smi: 'nvidia-smi', exporter: 'dcgm-exporter', collectives: 'NCCL', kvBufferDevice: 'cuda',
      images: { vllm: 'vllm/vllm-openai', llmdVllm: 'docker.io/vllm/vllm-openai:v0.31.0' },
    },
    amd: {
      name: 'AMD', kind: 'gpu', k8sResource: 'amd.com/gpu', productLabels: ['amd.com/gpu.product-name'],
      smi: 'amd-smi', exporter: 'device-metrics-exporter', collectives: 'RCCL',
      // NIXL's UCX path on ROCm stages the KV cache through host memory in llm-d's P/D guide
      kvBufferDevice: 'cpu',
      images: { vllm: 'rocm/vllm', llmdVllm: 'docker.io/vllm/vllm-openai-rocm:v0.31.0' },
    },
    // Cloud TPU on GKE: chips requested as google.com/tpu, the slice chosen by accelerator and topology node labels.
    // vLLM on TPU: the vllm/vllm-tpu image (GKE's Trillium tutorial). No llm-d P/D image validated for TPU here.
    tpu: {
      name: 'Google Cloud TPU', kind: 'tpu', k8sResource: 'google.com/tpu', productLabels: ['cloud.google.com/gke-tpu-accelerator'],
      topologyLabel: 'cloud.google.com/gke-tpu-topology', smi: 'tpu-info', exporter: 'Cloud Monitoring (accelerator metrics) or libtpu', collectives: 'XLA collectives over ICI',
      images: { vllm: 'vllm/vllm-tpu' },
    },
    // Intel Gaudi (Gaudi 2, Gaudi 3): the Intel Gaudi device plugin's resource; vLLM runs through the vllm-gaudi plugin,
    // built from Intel's images, so no image is assumed here
    gaudi: {
      name: 'Intel Gaudi', kind: 'hpu', k8sResource: 'habana.ai/gaudi', productLabels: [],
      smi: 'hl-smi', exporter: 'gaudi-metric-exporter', collectives: 'HCCL', images: {},
    },
    // AWS Trainium and Inferentia: the Neuron device plugin's resource; the instance type names the chip
    neuron: {
      name: 'AWS Neuron', kind: 'neuron', k8sResource: 'aws.amazon.com/neuron', productLabels: [],
      smi: 'neuron-ls', exporter: 'neuron-monitor', collectives: 'Neuron collectives (NeuronLink, EFA)', images: {},
    },
    // SambaNova RDUs: run as SambaStack / SambaManaged racks, not scheduled through a public device plugin resource
    sambanova: {
      name: 'SambaNova', kind: 'rdu', k8sResource: null, productLabels: [],
      smi: 'SNFM (SambaNova Fault Management)', exporter: 'SambaNova hardware-monitoring exporter', collectives: 'SambaNova runtime', images: {},
    },
    // Huawei Ascend NPUs (910B, 910C, the A3 SuperPoD, 950): MindCluster's Ascend Device Plugin reports chips as
    // huawei.com/Ascend910 and labels nodes accelerator=huawei-Ascend910 (huawei-Ascend310P for inference cards);
    // NPU-Exporter publishes the metrics. vLLM runs through the vllm-ascend plugin from quay.io/ascend/vllm-ascend, whose
    // tag suffix picks the series (none for A2, -a3 for A3, -a5 for 950DT). Sources: hiascend.com MindCluster docs
    // (dlug_api_039, dlug_installation_038) and docs.vllm.ai/projects/ascend (installation, v0.30.0).
    ascend: {
      name: 'Huawei Ascend', kind: 'npu', k8sResource: 'huawei.com/Ascend910', productLabels: ['accelerator', 'servertype', 'accelerator-type'],
      smi: 'npu-smi', exporter: 'NPU-Exporter', collectives: 'HCCL', images: { vllm: 'quay.io/ascend/vllm-ascend' },
    },
    // Hygon DCUs (Z100, BW1100): HAMi's DCU device plugin requests whole cards as hygon.com/dcunum (with hygon.com/dcumem
    // and hygon.com/dcucores for shares) and needs hy-smi and the DTK driver; TKE ships a dcu-exporter DaemonSet. No
    // validated vLLM image is recorded here, so serving manifests ask for --image. Sources: HAMi's Hygon DCU guide
    // (project-hami.github.io/HAMi/docs/hygon-dcu-support.html) and Tencent Cloud TKE's DCU component page.
    hygon: {
      name: 'Hygon', kind: 'dcu', k8sResource: 'hygon.com/dcunum', productLabels: [],
      smi: 'hy-smi', exporter: 'dcu-exporter', collectives: 'DTK collectives (not recorded here)', images: {},
    },
    // Intel data-center GPUs (Crescent Island, Xe3P): Intel's GPU device plugin with the xe driver
    intel: {
      name: 'Intel', kind: 'gpu', k8sResource: 'gpu.intel.com/xe', productLabels: [],
      smi: 'xpu-smi', exporter: 'XPU Manager exporter', collectives: 'oneCCL', images: {},
    },
  };

  const A = (o) => Object.assign({ kind: 'gpu', tfFp4: 0 }, o);
  const E = (basis, assumed, note) => ({ basis, assumed, note });
  const ACCELERATORS = [
    // Vera Rubin NVL72 (VR200; first called NVL144 for its 144 dies): per Rubin package, 288 GB HBM4 at 22 TB/s; dense
    // NVFP4 35 PF (the 50 PF inference figure uses adaptive compression), FP8 17.5 PF, BF16 4 PF; NVLink 6 3.6 TB/s
    // bidirectional; ConnectX-9 1.6 Tb/s. NVIDIA publishes no board power: 2.3 kW is the reported Max-P TGP.
    A({ id: 'VR200-NVL72', short: 'VR200', label: 'NVIDIA Vera Rubin NVL72 (72-GPU rack)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 288, hbmTBs: 22, tfBf16: 4000, tfFp8: 17500, tfFp4: 35000, scaleUpGBs: 1800, domain: 72, nicGbps: 1600, tdpW: 2300, price: 11.0, onprem: 6.5, match: 'Rubin(?!.*CPX)|VR200|\\bR200\\b',
      source: 'https://developer.nvidia.com/blog/inside-the-NVIDIA-rubin-platform-six-new-chips-one-ai-supercomputer' }),
    A({ id: 'GB300-NVL72', short: 'GB300', label: 'NVIDIA GB300 NVL72 (72-GPU rack)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 278, hbmTBs: 8, tfBf16: 2500, tfFp8: 5000, tfFp4: 15000, scaleUpGBs: 900, domain: 72, nicGbps: 800, tdpW: 1400, price: 7.5, onprem: 4.4, match: 'GB300',
      // rack figures ÷ 72: 20 TB HBM, 576 TB/s, 360/720/1080 PFLOPS BF16 (sparse)/FP8 (sparse)/FP4 (dense); board power from InferenceX's chip page
      source: 'https://www.nvidia.com/en-us/data-center/gb300-nvl72/' }),
    A({ id: 'GB200-NVL72', short: 'GB200', label: 'NVIDIA GB200 NVL72 (72-GPU rack)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 186, hbmTBs: 8, tfBf16: 2500, tfFp8: 5000, tfFp4: 10000, scaleUpGBs: 900, domain: 72, nicGbps: 400, nodeKW: 120, tdpW: 1200, price: 6.0, onprem: 3.6, match: 'GB200',
      source: 'https://www.nvidia.com/en-us/data-center/gb200-nvl72/' }),
    A({ id: 'B300', label: 'NVIDIA B300 (HGX, 8-GPU)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 262, hbmTBs: 8, tfBf16: 2250, tfFp8: 4500, tfFp4: 13500, scaleUpGBs: 900, domain: 8, nicGbps: 800, nodeKW: 14.5, tdpW: 1100, price: 7.0, onprem: 4.0, match: 'B300',
      source: 'https://www.nvidia.com/en-us/data-center/hgx/' }),
    A({ id: 'B200', label: 'NVIDIA B200 (HGX, 8-GPU)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 180, hbmTBs: 8, tfBf16: 2250, tfFp8: 4500, tfFp4: 9000, scaleUpGBs: 900, domain: 8, nicGbps: 400, nodeKW: 14.3, tdpW: 1000, price: 5.5, onprem: 3.2, match: 'B200',
      source: 'https://www.nvidia.com/en-us/data-center/dgx-b200/' }),
    A({ id: 'H200', label: 'NVIDIA H200 SXM (8-GPU)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 141, hbmTBs: 4.8, tfBf16: 989, tfFp8: 1979, scaleUpGBs: 450, domain: 8, nicGbps: 400, nodeKW: 10.2, tdpW: 700, price: 3.5, onprem: 2.0, match: 'H200',
      source: 'https://www.nvidia.com/en-us/data-center/h200/' }),
    A({ id: 'H100', label: 'NVIDIA H100 SXM (8-GPU)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 80, hbmTBs: 3.35, tfBf16: 989, tfFp8: 1979, scaleUpGBs: 450, domain: 8, nicGbps: 400, nodeKW: 10.2, tdpW: 700, price: 2.4, onprem: 1.4, match: 'H100(?!.*PCIe)|H800',
      source: 'https://www.nvidia.com/en-us/data-center/h100/' }),
    A({ id: 'A100', label: 'NVIDIA A100 80GB SXM (8-GPU)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 80, hbmTBs: 2.0, tfBf16: 312, tfFp8: 0, scaleUpGBs: 300, domain: 8, nicGbps: 200, nodeKW: 6.5, tdpW: 400, price: 1.6, onprem: 0.9, match: 'A100(?!.*PCIe)|A800',
      source: 'https://www.nvidia.com/en-us/data-center/a100/' }),
    // RTX PRO 6000 Blackwell Server Edition: 96 GB GDDR7 at 1.6 TB/s; 4 / 2 / 1 PF FP4 / FP8 / BF16 with sparsity
    // (halved here); PCIe 5.0 x16 between cards; up to 600 W
    A({ id: 'RTX-PRO-6000', short: 'RTXPRO6000', label: 'NVIDIA RTX PRO 6000 Blackwell Server (PCIe, 8 per server)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 96, hbmTBs: 1.6, tfBf16: 500, tfFp8: 1000, tfFp4: 2000, scaleUpGBs: 64, domain: 8, nicGbps: 400, tdpW: 600, price: 1.8, onprem: 1.0, match: 'RTX ?PRO ?6000|RTX-PRO-6000',
      source: 'https://www.nvidia.com/en-us/data-center/rtx-pro-6000-blackwell-server-edition/' }),
    A({ id: 'L40S', label: 'NVIDIA L40S (PCIe, 8 per server)', vendor: 'NVIDIA', vendorKey: 'nvidia', hbmGB: 48, hbmTBs: 0.864, tfBf16: 362, tfFp8: 733, scaleUpGBs: 32, domain: 8, nicGbps: 200, nodeKW: 5, tdpW: 350, price: 1.1, onprem: 0.7, match: 'L40S',
      source: 'https://www.nvidia.com/en-us/data-center/l40s/' }),
    // Helios rack: 72 MI455X, 432 GB HBM4 at 23.3 TB/s, 40 / 20 / 5 PF MXFP4 / MXFP8 / BF16, 3.6 TB/s scale-up
    // (UALink over Ethernet, bidirectional), 43 TB/s scale-out per rack (2.4 Tb/s per GPU per direction), 246 kW per
    // rack (AMD's validated reference design). AMD publishes no board power: ~1.7 kW is the reported projection.
    A({ id: 'MI455X-Helios', short: 'MI455X', label: 'AMD Instinct MI455X Helios (72-GPU rack)', vendor: 'AMD', vendorKey: 'amd', hbmGB: 432, hbmTBs: 23.3, tfBf16: 5000, tfFp8: 20000, tfFp4: 40000, scaleUpGBs: 1800, domain: 72, nicGbps: 2400, nodeKW: 246, tdpW: 1700, price: 8.0, onprem: 4.8, match: 'MI455',
      source: 'https://www.amd.com/en/products/accelerators/instinct/mi400.html' }),
    // MI450X (launched 2026-11-12): 288 GB HBM4 at 23.3 TB/s; 40.3 / 20.1 / 5.0 PF MXFP4 / FP8 / BF16 dense (BF16 10.1
    // PF with structured sparsity); UALoE scale-up 3.6 TB/s bidirectional; 72 per Helios rack, four per compute tray.
    // AMD gives the same scale-out connectivity as MI455X, so MI455X's 2.4 Tb/s per GPU is used. AMD publishes no board
    // power or MI450X rack power: MI455X's ~1.7 kW reported projection is used, as AMD gives the two the same core compute.
    A({ id: 'MI450X-Helios', short: 'MI450X', label: 'AMD Instinct MI450X Helios (72-GPU rack)', vendor: 'AMD', vendorKey: 'amd', hbmGB: 288, hbmTBs: 23.3, tfBf16: 5033, tfFp8: 20133, tfFp4: 40265, scaleUpGBs: 1800, domain: 72, nicGbps: 2400, tdpW: 1700, price: 7.5, onprem: 4.5, match: 'MI450',
      source: 'https://www.amd.com/en/products/accelerators/instinct/mi400/mi450x.html' }),
    A({ id: 'MI355X', label: 'AMD Instinct MI355X (8-GPU)', vendor: 'AMD', vendorKey: 'amd', hbmGB: 288, hbmTBs: 8, tfBf16: 2516.6, tfFp8: 5033.2, tfFp4: 10066.3, scaleUpGBs: 504, domain: 8, nicGbps: 400, tdpW: 1400, price: 4.5, onprem: 2.6, match: 'MI355',
      // Infinity Fabric: 7 links × 144 GB/s (bidirectional) = 504 GB/s per direction
      source: 'https://www.amd.com/en/products/accelerators/instinct/mi350/mi355x.html' }),
    // MI350P (announced 2026-05-07): CDNA 4 on a PCIe 5.0 x16 add-in card, 144 GB HBM3E at 4 TB/s; 1.15 / 2.3 / 4.6 PF
    // BF16 / FP8 / MXFP4 dense (2.3 / 4.6 PF BF16 / FP8 with structured sparsity); 600 W TBP (450 W configurable). AMD
    // names no Infinity Fabric links for it, so cards talk over PCIe 5.0 x16 (64 GB/s per direction), and the 8 per
    // server and 400 Gb/s per card are a typical PCIe server's, as for the RTX PRO 6000. It matches before MI350X.
    A({ id: 'MI350P', label: 'AMD Instinct MI350P (PCIe, 8 per server)', vendor: 'AMD', vendorKey: 'amd', hbmGB: 144, hbmTBs: 4, tfBf16: 1150, tfFp8: 2300, tfFp4: 4600, scaleUpGBs: 64, domain: 8, nicGbps: 400, tdpW: 600, price: 2.6, onprem: 1.5, match: 'MI350P',
      source: 'https://www.amd.com/en/products/accelerators/instinct/mi350/mi350p.html' }),
    A({ id: 'MI325X', label: 'AMD Instinct MI325X (8-GPU)', vendor: 'AMD', vendorKey: 'amd', hbmGB: 256, hbmTBs: 6, tfBf16: 1307.4, tfFp8: 2614.9, scaleUpGBs: 448, domain: 8, nicGbps: 400, tdpW: 1000, price: 2.9, onprem: 1.7, match: 'MI325',
      // platform peer-to-peer I/O 896 GB/s bidirectional = 448 GB/s per direction
      source: 'https://www.amd.com/en/products/accelerators/instinct/mi300/mi325x.html' }),
    // Cloud TPU: per chip, from cloud.google.com/tpu/docs (v6e, tpu7x pages). ICI figures are bidirectional there, halved
    // here. domain = chips per TPU VM host; ICI across hosts in a slice is modelled as the data-center network, so
    // tensor parallelism beyond one host is costed pessimistically. Prices: on-demand $/chip-hour, us-east1/us-central1.
    A({ id: 'TPU7x', label: 'Google TPU7x (Ironwood), 4 per host', vendor: 'Google', vendorKey: 'tpu', kind: 'tpu', hbmGB: 192, hbmTBs: 7.37, tfBf16: 2307, tfFp8: 4614, scaleUpGBs: 600, domain: 4, nicGbps: 100, price: 12.0, gkeAccelerator: 'tpu7x', match: 'tpu7x|ironwood|TpuV7',
      source: 'https://docs.cloud.google.com/tpu/docs/tpu7x' }),
    A({ id: 'TPU-v6e', short: 'v6e', label: 'Google TPU v6e (Trillium), 8 per host', vendor: 'Google', vendorKey: 'tpu', kind: 'tpu', hbmGB: 32, hbmTBs: 1.64, tfBf16: 918, tfFp8: 918, scaleUpGBs: 400, domain: 8, nicGbps: 100, price: 2.7, gkeAccelerator: 'tpu-v6e-slice', match: 'v6e|trillium',
      source: 'https://docs.cloud.google.com/tpu/docs/v6e' }),
    A({ id: 'TPU-v5p', short: 'v5p', label: 'Google TPU v5p, 4 per host', vendor: 'Google', vendorKey: 'tpu', kind: 'tpu', hbmGB: 102, hbmTBs: 2.765, tfBf16: 459, tfFp8: 459, scaleUpGBs: 600, domain: 4, nicGbps: 50, price: 4.2, gkeAccelerator: 'tpu-v5p-slice', match: 'v5p',
      // 95 GiB HBM per chip
      source: 'https://docs.cloud.google.com/tpu/docs/tpu7x' }),
    A({ id: 'MI300X', label: 'AMD Instinct MI300X (8-GPU)', vendor: 'AMD', vendorKey: 'amd', hbmGB: 192, hbmTBs: 5.3, tfBf16: 1307, tfFp8: 2615, scaleUpGBs: 448, domain: 8, nicGbps: 400, nodeKW: 10, tdpW: 750, price: 2.6, onprem: 1.5, match: 'MI300X',
      source: 'https://www.amd.com/en/products/accelerators/instinct/mi300/mi300x.html' }),
    // Gaudi 2 OAM (HL-225H), Intel's Gaudi 3 white paper, Table 1 and Table 8: 96 GB HBM2e at 2.46 TB/s, 432 BF16 and
    // 865 FP8 TFLOPS on the matrix engines, 600 W, 24 × 100 GbE RoCE. 21 ports form the all-to-all inside an 8-card
    // server (21 × 100 Gb/s = 262.5 GB/s per direction), 3 go out (300 Gb/s). Prices: Gaudi 3's placeholders × 2.46/3.7.
    A({ id: 'Gaudi2', label: 'Intel Gaudi 2 OAM (8 per node)', vendor: 'Intel', vendorKey: 'gaudi', kind: 'hpu', hbmGB: 96, hbmTBs: 2.46, tfBf16: 432, tfFp8: 865, scaleUpGBs: 262.5, domain: 8, nicGbps: 300, tdpW: 600, price: 1.5, onprem: 0.9, match: 'Gaudi ?2\\b|HL-225',
      source: 'https://cdrdv2-public.intel.com/817486/gaudi-3-ai-accelerator-white-paper.pdf', portSource: 'https://www.intel.com/content/www/us/en/developer/articles/technical/habana-gaudi2-processor-for-deep-learning.html' }),
    // ---- estimated: from announcements and spec sheets, not yet from a measured run (see `estimated` above) ----
    // Gaudi 3 OAM (HL-325L): 128 GB HBM2e at 3.7 TB/s, 1,835 TFLOPS FP8 on the matrix engines, 24 × 200 GbE RoCE on die,
    // 900 W. Scale-up: 21 of the 24 ports form the all-to-all inside an 8-card node (21 × 200 Gb/s = 525 GB/s per
    // direction); the other 3 go out (600 Gb/s).
    A({ id: 'Gaudi3', label: 'Intel Gaudi 3 OAM (8 per node) (estimated)', vendor: 'Intel', vendorKey: 'gaudi', kind: 'hpu', hbmGB: 128, hbmTBs: 3.7, tfBf16: 1835, tfFp8: 1835, scaleUpGBs: 525, domain: 8, nicGbps: 600, tdpW: 900, price: 2.2, onprem: 1.3, match: 'Gaudi ?3|HL-3[23]\\d',
      estimated: E('Intel launch figures (Vision 2024) and OEM product briefs', ['tfBf16'], 'BF16 is taken equal to FP8 on the matrix engines, as Intel quotes 1,835 TFLOPS for both; scale-up and scale-out split from the 24 on-die 200 GbE ports.'),
      source: 'https://www.tomshardware.com/pc-components/cpus/intel-details-guadi-3-at-vision-2024-new-ai-accelerator-sampling-to-partners-now-volume-production-in-q3' }),
    // Trainium2: trn2.48xlarge has 16 chips, 1.5 TB at 46 TB/s and 20.8 PF FP8, so per chip 96 GB, 2.9 TB/s, 1,300 TF.
    // Cloud-only: no board power, no on-prem cost.
    A({ id: 'Trainium2', short: 'Trn2', label: 'AWS Trainium2 (16 per trn2.48xlarge) (estimated)', vendor: 'AWS', vendorKey: 'neuron', kind: 'neuron', hbmGB: 96, hbmTBs: 2.9, tfBf16: 650, tfFp8: 1300, scaleUpGBs: 500, domain: 16, nicGbps: 200, price: 2.8, match: 'Trainium ?2|\\btrn2\\b',
      estimated: E('AWS Trn2 instance totals divided by 16 chips', ['tfBf16', 'scaleUpGBs', 'nicGbps'], 'AWS does not say whether 20.8 PF FP8 is dense; BF16 is taken as half of FP8. NeuronLink per chip is half of Trainium3\'s 2 TB/s (AWS: interchip bandwidth doubled), per direction; scale-out is 3.2 Tb/s of EFA per instance.'),
      source: 'https://aws.amazon.com/ec2/instance-types/trn2' }),
    // Trainium3: 144 GB HBM3e at 4.9 TB/s per chip, NeuronLink-v4 2 TB/s per chip; a 144-chip UltraServer is 362 PF
    // (MXFP8), so 2,514 TF per chip. u-trn3x64: 64 chips, 12.8 Tb/s network.
    A({ id: 'Trainium3', short: 'Trn3', label: 'AWS Trainium3 (64 per u-trn3x64) (estimated)', vendor: 'AWS', vendorKey: 'neuron', kind: 'neuron', hbmGB: 144, hbmTBs: 4.9, tfBf16: 1257, tfFp8: 2514, scaleUpGBs: 1000, domain: 64, nicGbps: 200, price: 4.5, match: 'Trainium ?3|\\btrn3',
      estimated: E('AWS Trn3 UltraServer totals divided by its chips', ['tfBf16'], 'FP8 is the UltraServer\'s 362 PF (MXFP8) over 144 chips; BF16 is taken as half of it. MXFP4 is supported but AWS publishes no figure, so FP4 is left at 0.'),
      source: 'https://aws.amazon.com/ec2/instance-types/trn3/' }),
    // SambaNova SN50 RDU: 64 GB HBM2e, 432 MB SRAM and a DDR5 tier per chip (up to 2 TB on the datasheet); 1.6 PF BF16,
    // 3.2 PF FP8 (vendor claim). 16 RDUs per air-cooled SambaRack; scale-up over 800 GbE, scale-out 400 GbE.
    A({ id: 'SN50', label: 'SambaNova SN50 RDU (16 per SambaRack) (estimated)', vendor: 'SambaNova', vendorKey: 'sambanova', kind: 'rdu', hbmGB: 64, hbmTBs: 2.0, tfBf16: 1600, tfFp8: 3200, scaleUpGBs: 100, domain: 16, nicGbps: 400, price: 4.0, match: '\\bSN50\\b',
      estimated: E('SambaNova SN50 datasheet and product page', ['hbmTBs', 'scaleUpGBs', 'nicGbps'], 'HBM bandwidth is not published: 2 TB/s is assumed for HBM2e. One 800 GbE scale-up and one 400 GbE scale-out port per RDU are assumed. The sizer counts HBM only: the DDR5 tier that holds other models and cold KV cache is not modelled, so capacity is understated.'),
      source: 'https://sambanova.ai/hubfs/SambaNova%20SN50%20RDU.pdf' }),
    // Intel Crescent Island (Xe3P, inference only): 160 GB LPDDR5X (partner cards up to 480 GB), PCIe Gen5 x16, 350 W,
    // air-cooled. Intel has not published bandwidth or throughput.
    A({ id: 'CrescentIsland', short: 'CRI', label: 'Intel Crescent Island 160 GB (PCIe, 8 per server) (estimated)', vendor: 'Intel', vendorKey: 'intel', hbmGB: 160, hbmTBs: 0.684, tfBf16: 164, tfFp8: 328, tfFp4: 656, scaleUpGBs: 64, domain: 8, nicGbps: 200, tdpW: 350, price: 1.0, onprem: 0.6, match: 'Crescent ?Island',
      estimated: E('Intel announcement and Hot Chips 2026 disclosure (memory, power, form factor only)', ['hbmTBs', 'tfBf16', 'tfFp8', 'tfFp4', 'scaleUpGBs', 'nicGbps'], 'Bandwidth assumes 10.7 Gb/s LPDDR5X on a 640-bit bus (684 GB/s). Throughput assumes 256 XMX engines at about 2.5 GHz with Xe2-class XMX rates (BF16 164 TF, doubling for FP8 and FP4). Scale-up is PCIe Gen5 x16 (64 GB/s per direction). Replace these when Intel publishes a datasheet.'),
      source: 'https://www.servethehome.com/intel-crescent-island-160gb-to-480gb-lpddr5x-ai-gpu-at-hot-chips-2026/' }),
    // Inferentia2 (inference only): 32 GB HBM, 820 GB/s, 190 TFLOPS FP16/BF16/cFP8, NeuronLink 384 GB/s per device (AWS
    // blog); inf2.48xlarge: 12 chips, 9.8 TB/s in all, 100 Gb/s network, $12.98/h on demand (AWS page) → $1.08 per chip.
    A({ id: 'Inferentia2', short: 'Inf2', label: 'AWS Inferentia2 (12 per inf2.48xlarge) (estimated)', vendor: 'AWS', vendorKey: 'neuron', kind: 'neuron', hbmGB: 32, hbmTBs: 0.82, tfBf16: 190, tfFp8: 190, scaleUpGBs: 192, domain: 12, nicGbps: 8.3, price: 1.08, match: 'Inferentia ?2|\\binf2\\b',
      estimated: E('AWS Inferentia2 blog and Inf2 instance page', ['scaleUpGBs', 'nicGbps'], 'AWS does not say whether 190 TFLOPS is dense; it is taken as dense. NeuronLink is 384 GB/s per device, taken as 192 GB/s per direction (the instance page\'s figure); scale-out is the instance\'s 100 Gb/s over 12 chips.'),
      source: 'https://aws.amazon.com/blogs/machine-learning/aws-inferentia2-builds-on-aws-inferentia1-by-delivering-4x-higher-throughput-and-10x-lower-latency/' }),
    // SambaNova SN40L RDU (two dies per socket): 638 BF16 TFLOPS, 64 GB HBM at 1.8 TB/s (Table II; the text says about
    // 2 TB/s), 520 MB SRAM, up to 1.5 TB DDR at 200 GB/s; 8 sockets per SN40L node. No FP8. Price: SN50's × 1.8/2.0.
    A({ id: 'SN40L', label: 'SambaNova SN40L RDU (8 per node) (estimated)', vendor: 'SambaNova', vendorKey: 'sambanova', kind: 'rdu', hbmGB: 64, hbmTBs: 1.8, tfBf16: 638, tfFp8: 0, scaleUpGBs: 100, domain: 8, nicGbps: 400, price: 3.6, match: '\\bSN40L\\b',
      estimated: E('SambaNova SN40L paper (arXiv 2405.07518)', ['scaleUpGBs', 'nicGbps'], 'The paper gives no RDU-to-RDU or network bandwidth: SN50\'s assumed 800 GbE scale-up and 400 GbE scale-out per RDU are used. 638 TFLOPS is the paper\'s peak, taken as dense. The DDR tier is not modelled, so capacity is understated.'),
      source: 'https://arxiv.org/abs/2405.07518' }),
  ];

  const OTHER_SKUS = [
    { id: 'H100-PCIe', vendorKey: 'nvidia', kind: 'gpu', tdpW: 350, match: 'H100.*PCIe' },
    { id: 'H20', vendorKey: 'nvidia', kind: 'gpu', tdpW: 400, match: 'H20\\b' },
    { id: 'A100-PCIe', vendorKey: 'nvidia', kind: 'gpu', tdpW: 300, match: 'A100.*PCIe' },
    { id: 'A100-40GB', vendorKey: 'nvidia', kind: 'gpu', tdpW: 400, match: 'A100.*40\\s?GB' },
    { id: 'A10G', vendorKey: 'nvidia', kind: 'gpu', tdpW: 300, match: 'A10G' },
    { id: 'L4', vendorKey: 'nvidia', kind: 'gpu', tdpW: 72, match: 'L4\\b' },
    { id: 'A10', vendorKey: 'nvidia', kind: 'gpu', tdpW: 150, match: 'A10\\b' },
    { id: 'T4', vendorKey: 'nvidia', kind: 'gpu', tdpW: 70, match: 'T4\\b' },
    { id: 'V100', vendorKey: 'nvidia', kind: 'gpu', tdpW: 300, match: 'V100' },
    { id: 'MI350X', vendorKey: 'amd', kind: 'gpu', tdpW: 1000, match: 'MI350' },
    { id: 'MI250', vendorKey: 'amd', kind: 'gpu', tdpW: 560, match: 'MI250' },
    { id: 'TPU-v5e', vendorKey: 'tpu', kind: 'tpu', match: 'v5e|v5-?lite' },
    // Ascend and Hygon chips are recognized (vendor, kind) but not sized: no complete spec sheet is recorded here
    { id: 'Ascend-950', vendorKey: 'ascend', kind: 'npu', match: 'Ascend[- ]?950|\\b950(DT|PR)\\b' },
    { id: 'Ascend-910C', vendorKey: 'ascend', kind: 'npu', match: 'Ascend[- ]?910C|\\b910C\\b' },
    { id: 'Ascend-910B', vendorKey: 'ascend', kind: 'npu', match: 'Ascend[- ]?910B|\\b910B\\d?\\b' },
    { id: 'Ascend-910', vendorKey: 'ascend', kind: 'npu', match: 'Ascend[- ]?910' },
    { id: 'Ascend-310P', vendorKey: 'ascend', kind: 'npu', match: 'Ascend[- ]?310P' },
    { id: 'Hygon-BW1100', vendorKey: 'hygon', kind: 'dcu', match: 'BW1100' },
    { id: 'Hygon-Z100', vendorKey: 'hygon', kind: 'dcu', match: 'Hygon.*Z100|\\bZ100L?\\b' },
  ];

  // ---------- host CPUs ----------
  // Per socket, from the spec page (source): cores, baseGHz, memChannels, memMTs, memBWGBs (vendor's, else channels ×
  // MT/s × 8 B), tdpW, sockets per server. tfBf16/tfInt8: matrix TFLOPS at base clock; AMX does 1,024 BF16 and 2,048
  // INT8 ops/cycle/core (amxSource). assumed: fields no source gives (see note). price: placeholder $/socket-hour.
  const AMX_SOURCE = 'https://www.intel.com/content/dam/www/central-libraries/us/en/documents/2022-12/accelerate-ai-with-amx-sb.pdf';
  const amx = (cores, ghz) => ({ tfBf16: +(cores * ghz * 1024 / 1000).toFixed(1), tfInt8: +(cores * ghz * 2048 / 1000).toFixed(1) });
  const HOST_CPUS = [
    Object.assign({ id: 'Xeon-8480+', label: 'Intel Xeon Platinum 8480+ (Sapphire Rapids)', vendor: 'Intel', cores: 56, baseGHz: 2.0, memChannels: 8, memMTs: 4800, memBWGBs: 307.2, tdpW: 350, amx: true, sockets: 2, price: 0.6,
      assumed: ['tfBf16 clock'], note: 'AMX TFLOPS at the 2.0 GHz base clock; AMX may run below it under load.', amxSource: AMX_SOURCE,
      source: 'https://www.intel.com/content/www/us/en/products/sku/231746/intel-xeon-platinum-8480-processor-105m-cache-2-00-ghz/specifications.html' }, amx(56, 2.0)),
    Object.assign({ id: 'Xeon-8570', label: 'Intel Xeon Platinum 8570 (Emerald Rapids)', vendor: 'Intel', cores: 56, baseGHz: 2.1, memChannels: 8, memMTs: 5600, memBWGBs: 358.4, tdpW: 350, amx: true, sockets: 2, price: 0.6,
      assumed: ['tfBf16 clock'], note: 'AMX TFLOPS at the 2.1 GHz base clock; AMX may run below it under load.', amxSource: AMX_SOURCE,
      source: 'https://www.intel.com/content/www/us/en/products/sku/237264/intel-xeon-platinum-8570-processor-300m-cache-2-10-ghz/specifications.html' }, amx(56, 2.1)),
    Object.assign({ id: 'Xeon-6980P', label: 'Intel Xeon 6980P (Granite Rapids, Xeon 6)', vendor: 'Intel', cores: 128, baseGHz: 2.0, memChannels: 12, memMTs: 6400, memBWGBs: 614.4, tdpW: 500, amx: true, sockets: 2, price: 1.2,
      assumed: ['tfBf16 clock'], note: 'Bandwidth at DDR5-6400; MRDIMM-8800 (also on the spec page) gives 844.8 GB/s. AMX TFLOPS at the 2.0 GHz base clock.', amxSource: AMX_SOURCE,
      source: 'https://www.intel.com/content/www/us/en/products/sku/240777/intel-xeon-6980p-processor-504m-cache-2-00-ghz/specifications.html' }, amx(128, 2.0)),
    { id: 'EPYC-9655', label: 'AMD EPYC 9655 (Turin, Zen 5)', vendor: 'AMD', cores: 96, baseGHz: 2.6, memChannels: 12, memMTs: 6400, memBWGBs: 614, tdpW: 400, amx: false, sockets: 2, price: 1.0,
      tfBf16: 31.9, tfInt8: 63.9, assumed: ['tfBf16', 'tfInt8'],
      note: 'AMD publishes no per-cycle matrix rate: assumed two 512-bit FMA pipes with AVX-512 BF16 dot products (128 BF16 FLOPs per cycle per core) and VNNI at twice that for INT8, at the 2.6 GHz base clock.',
      source: 'https://www.amd.com/en/products/processors/server/epyc/9005-series/amd-epyc-9655.html' },
    // per GB200 superchip: 1 Grace (72 cores, up to 480 GB LPDDR5X at up to 512 GB/s), 2 GPUs
    { id: 'Grace', label: 'NVIDIA Grace (GB200 superchip, 72 Arm cores)', vendor: 'NVIDIA', cores: 72, baseGHz: null, memChannels: null, memMTs: null, memBWGBs: 512, memGB: 480, tdpW: null, amx: false, sockets: 1, price: 0,
      tfBf16: 0, tfInt8: 0, assumed: ['tdpW', 'tfBf16'], note: 'Paired with Blackwell GPUs, not sold to serve on its own: no CPU-only estimate (no matrix rate given here). NVIDIA gives no Grace-only power in GB200.',
      source: 'https://www.nvidia.com/en-us/data-center/gb200-nvl72/' },
  ];
  // the host a chip ships in where the vendor's system spec names it; others get a generic host with no CPU named
  const HOST_PLATFORMS = {
    B200: { system: 'NVIDIA DGX B200', cpu: 'Xeon-8570', sockets: 2, gpusPerHost: 8, memGB: 2048, source: 'https://www.nvidia.com/en-us/data-center/dgx-b200/' },
    'GB200-NVL72': { system: 'GB200 NVL72 compute tray (2 GB200 superchips)', cpu: 'Grace', sockets: 2, gpusPerHost: 4, memGB: 960, assumed: ['gpusPerHost'], source: 'https://www.nvidia.com/en-us/data-center/gb200-nvl72/' },
  };
  const hostCpuOf = id => HOST_CPUS.find(x => x.id === id || x.id.toLowerCase() === String(id || '').toLowerCase()) || null;
  const hostPlatformOf = id => { const a = ACCELERATORS.find(x => x.id === id || x.short === id); return HOST_PLATFORMS[a ? a.id : id] || null; };

  // ---------- cloud instance types ----------
  // AWS: docs.aws.amazon.com/AWSEC2/latest/UserGuide/accelerated-computing-instances.html and aws.amazon.com/ec2/instance-types/p6/
  const INSTANCES = {};
  const add = (cloud, chip, list) => { for (const [type, gpus] of list) INSTANCES[type.toLowerCase()] = { cloud, chip, gpus }; };
  const sizes = (fam, one, more) => one.map(s => [`${fam}.${s}`, 1]).concat(more.map(([s, n]) => [`${fam}.${s}`, n]));
  add('aws', 'A100-40GB', [['p4d.24xlarge', 8]]);
  add('aws', 'A100', [['p4de.24xlarge', 8]]);
  add('aws', 'H100', [['p5.4xlarge', 1], ['p5.48xlarge', 8]]);
  add('aws', 'H200', [['p5e.48xlarge', 8], ['p5en.48xlarge', 8]]);
  add('aws', 'B200', [['p6-b200.48xlarge', 8]]);
  add('aws', 'B300', [['p6-b300.48xlarge', 8]]);
  add('aws', 'GB200-NVL72', [['p6e-gb200.36xlarge', 4]]); // sold as UltraServers of 36 or 72 GPUs (u-p6e-gb200x36, x72)
  add('aws', 'L40S', sizes('g6e', ['xlarge', '2xlarge', '4xlarge', '8xlarge', '16xlarge'], [['12xlarge', 4], ['24xlarge', 4], ['48xlarge', 8]]));
  add('aws', 'L4', sizes('g6', ['xlarge', '2xlarge', '4xlarge', '8xlarge', '16xlarge'], [['12xlarge', 4], ['24xlarge', 4], ['48xlarge', 8]]));
  add('aws', 'A10G', sizes('g5', ['xlarge', '2xlarge', '4xlarge', '8xlarge', '16xlarge'], [['12xlarge', 4], ['24xlarge', 4], ['48xlarge', 8]]));
  add('aws', 'Trainium2', [['trn2.3xlarge', 1], ['trn2.48xlarge', 16]]); // Trn2 UltraServers: 4 × trn2.48xlarge
  add('aws', 'Inferentia2', [['inf2.xlarge', 1], ['inf2.8xlarge', 1], ['inf2.24xlarge', 6], ['inf2.48xlarge', 12]]); // aws.amazon.com/ec2/instance-types/inf2/
  add('aws', 'T4', sizes('g4dn', ['xlarge', '2xlarge', '4xlarge', '8xlarge', '16xlarge'], [['12xlarge', 4], ['metal', 8]]));
  // GCP: docs.cloud.google.com/compute/docs/gpus and /compute/docs/tpus/tpu-machines; GKE TPU machine types
  const gpuN = (fam, chip, ns) => add('gcp', chip, ns.map(n => [`${fam}-${n}g`, n]));
  gpuN('a2-highgpu', 'A100-40GB', [1, 2, 4, 8]); add('gcp', 'A100-40GB', [['a2-megagpu-16g', 16]]);
  gpuN('a2-ultragpu', 'A100', [1, 2, 4, 8]);
  gpuN('a3-highgpu', 'H100', [1, 2, 4, 8]); add('gcp', 'H100', [['a3-megagpu-8g', 8], ['a3-edgegpu-8g', 8]]);
  add('gcp', 'H200', [['a3-ultragpu-8g', 8]]);
  add('gcp', 'B200', [['a4-highgpu-8g', 8]]);
  add('gcp', 'GB200-NVL72', [['a4x-highgpu-4g', 4]]);
  add('gcp', 'L4', [4, 8, 12, 16, 32].map(n => [`g2-standard-${n}`, 1]).concat([['g2-standard-24', 2], ['g2-standard-48', 4], ['g2-standard-96', 8]]));
  add('gcp', 'TPU-v6e', [['ct6e-standard-1t', 1], ['ct6e-standard-4t', 4], ['ct6e-standard-8t', 8]]);
  add('gcp', 'TPU-v5p', [['ct5p-hightpu-4t', 4]]);
  add('gcp', 'TPU7x', [['tpu7x-standard-4t', 4]]);
  add('gcp', 'TPU-v5e', [['ct5lp-hightpu-1t', 1], ['ct5lp-hightpu-4t', 4], ['ct5lp-hightpu-8t', 8]]);
  // Azure: learn.microsoft.com/azure/virtual-machines/sizes/gpu-accelerated (ND H100/H200/MI300X v5, ND GB200 v6, ND A100 v4);
  // AKS puts the size in node.kubernetes.io/instance-type with this capitalisation (matched case-insensitively)
  add('azure', 'H100', [['Standard_ND96isr_H100_v5', 8]]);
  add('azure', 'H200', [['Standard_ND96isr_H200_v5', 8]]);
  add('azure', 'MI300X', [['Standard_ND96isr_MI300X_v5', 8]]);
  add('azure', 'GB200-NVL72', [['Standard_ND128isr_NDR_GB200_v6', 4]]); // 18 VMs per NVL72 rack
  add('azure', 'A100-40GB', [['Standard_ND96asr_v4', 8]]);
  add('azure', 'A100', [['Standard_ND96amsr_A100_v4', 8]]);
  const instanceOf = type => INSTANCES[String(type || '').toLowerCase()] || null;
  // TPU slice topology for a chip count: 2D (v5e, v6e) or 3D torus (v4, v5p, 7x), as GKE's node selector wants it
  const TOPO2 = { 1: '1x1', 4: '2x2', 8: '2x4', 16: '4x4', 32: '4x8', 64: '8x8', 128: '8x16', 256: '16x16' };
  const TOPO3 = { 4: '2x2x1', 8: '2x2x2', 16: '2x2x4', 32: '2x4x4', 64: '4x4x4' };
  function tpuTopology(chip, chips) { const a = byId(chip) || match(chip); if (!a) return null; return (/v6e|v5e/i.test(a.id) ? TOPO2 : TOPO3)[chips] || null; }

  // telemetry SKU string ("NVIDIA H100 80GB HBM3", "AMD Instinct MI300X", …) → registry entry, most specific first
  const ORDER = (() => {
    const all = ACCELERATORS.concat(OTHER_SKUS).map(x => ({ x, re: new RegExp(x.match, 'i') }));
    // a PCIe or 40 GB variant before its sibling; otherwise registry order (which lists GB* before B*)
    const first = a => /PCIe|40GB/.test(a.x.id);
    return all.filter(first).concat(all.filter(a => !first(a)));
  })();
  function match(sku) {
    const s = String(sku || '');
    if (!s) return null;
    const exact = ACCELERATORS.concat(OTHER_SKUS).find(x => x.id.toLowerCase() === s.toLowerCase() || (x.short && x.short.toLowerCase() === s.toLowerCase()));
    if (exact) return exact;
    const hit = ORDER.find(a => a.re.test(s));
    return hit ? hit.x : null;
  }
  const byId = id => ACCELERATORS.find(x => x.id === id || x.short === id) || null;
  const tdpOf = sku => { const m = match(sku); return m ? m.tdpW : null; };
  // vendor key for an entry, a SKU string or a display vendor ("AMD"); null when unknown
  function vendorKeyOf(x) {
    if (!x) return null;
    if (typeof x === 'object') return x.vendorKey || vendorKeyOf(x.vendor) || vendorKeyOf(x.id);
    const s = String(x).toLowerCase();
    if (VENDORS[s]) return s;
    const v = Object.keys(VENDORS).find(k => VENDORS[k].name.toLowerCase() === s);
    if (v) return v;
    const m = match(x);
    return m ? m.vendorKey : null;
  }
  // the vendor's deployment adapter; throws with the known vendors when there is none
  function vendor(x) {
    const k = vendorKeyOf(x);
    if (!k || !VENDORS[k]) throw new Error(`no vendor adapter for ${typeof x === 'object' ? (x.id || x.vendor) : x}; known: ${Object.keys(VENDORS).join(', ')}`);
    return Object.assign({ key: k }, VENDORS[k]);
  }

  const api = { VENDORS, ACCELERATORS, OTHER_SKUS, HOST_CPUS, HOST_PLATFORMS, hostCpuOf, hostPlatformOf, INSTANCES, instanceOf, tpuTopology, match, byId, tdpOf, vendorKeyOf, vendor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.AIInfraAccelerators = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
