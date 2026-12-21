# Node acceptance

Before a neocloud hands a GPU node to a tenant, or takes one back from repair, someone runs the vendor's diagnostics,
a burn-in, an all-reduce sweep and a look at the network ports, then reads a pile of output and decides. `gpu-health
accept` does two things:

- **`accept plan`** prints the exact commands for one node, for its vendor and SKU. It is a dry run: this tool never
  runs them. An operator runs them on the drained node (the runs load every GPU) with the script `--format sh` prints,
  which writes one file per step into a directory.
- **`accept check DIR`** reads that directory (or one subdirectory per node) and gives every check `pass`, `warn`,
  `fail`, `missing` or `unchecked`, with the measured value, the threshold and where the threshold comes from, and
  gives each node a verdict.

```bash
cd gpu-health
node tools/gpu-health.mjs accept plan --sku H100                 # the commands, with why and how long
node tools/gpu-health.mjs accept plan --sku MI300X --format sh > accept.sh   # copy to the node: bash accept.sh OUT
node tools/gpu-health.mjs accept check tests/fixtures/accept --config tests/fixtures/accept/thresholds.json   # the 4 fixture nodes (in the repository, not the npm package)
node tools/gpu-health.mjs accept check OUT --sku MI300X --fail --json   # one node; exit 3 unless it passes
```

It only reads files: it starts nothing on a node, needs no access to one and writes no state. Over MCP it is reached
through `run_command`. It is the per-node evidence for the neocloud offering's acceptance certificate (backlog AIT-17);
the signed certificate itself (AIT-18) and a burn-in job that runs the plan on a cluster (AIT-36) are not built yet,
and the result's stable schema is the seam for both (see [The result](#the-result)).

This is separate from `fleetops admit` (fleetops/src/admission.mjs and `tools/admit-node.sh`), which runs a shorter set
of checks itself on the node and compares the node with its admitted peers in the fleetops store. `accept` reads the
vendors' own raw outputs, uses published pass numbers where they exist, and needs no store and no peers, so it works on
the first node of a new cluster.

## The checklist

Each row is one check id. **Required** checks must pass for the node to pass; any check that fails fails the node,
required or not. Override the list with `accept.require` in the config.

| Check | NVIDIA (HGX H100 / H200 and other DCGM GPUs) | AMD Instinct (MI300X and other RVS GPUs) | Required |
|---|---|---|---|
| `gpu-count` | GPUs in `nvidia-smi -q`, `dcgmi diag`, `all_reduce_perf`'s rank list (and `lspci`) all equal the expected count | GPUs in RVS GPUP, `all_reduce_perf`, `lspci` equal the expected count | both |
| `diag` | `dcgmi diag -r 3 -j`: every test Pass | RVS PEQT (`peqt true`), PBQT (`peers:true` for every pair), GPUP (no errors) | both |
| `burn-in` | `dcgmi diag -r 4 -j`: every test Pass (level 4 adds memtest and the pulse test) | RVS GST (`met: TRUE` on every GPU), IET (`met: TRUE`), MEM (`pass: TRUE`) | both |
| `collective` | nccl-tests `all_reduce_perf -b 8 -e 8G -f 2 -g 8`: no wrong results, peak bus bandwidth at or above the threshold | rccl-tests, the same command (AMD's) | both |
| `ib-ports` | `ibstat`: every port State `Active`, Physical state `LinkUp`, at the expected rate | the same (InfiniBand or RoCE) | both |
| `ib-errors` | port error counters (`/sys/class/infiniband/*/ports/*/counters`) before and after the runs: what the runs added | the same | no (gates with `accept.ib.maxErrors`) |
| `kernel-log` | `dmesg`: no XID that gpu-health's vendor profile calls hard; other XIDs warn | `dmesg`: no `amdgpu` line with "error" | both |
| `pcie` | `lspci -vvv`: LnkSta at the expected speed and width, no `FatalErr+` | the same, 32 GT/s x16 | AMD |
| `nvlink-fabric` | `nvidia-smi -q` Fabric section, read by [`gpu-health fabric`](FABRIC.md): no GPU degraded or not registered (rack-scale NVLink; on HGX it is not applicable) | — | no |
| `boot-args` | — (checked only if you give `cmdline.txt` or require it) | `/proc/cmdline` has `pci=realloc=off`, `amd_iommu=on` or `intel_iommu=on`, `iommu=pt` | AMD |
| `host-memory` | — (as above) | `lsmem` "Total online memory" ≥ 1.5 TiB | AMD |

The AMD column follows AMD's **MI300X Customer Acceptance Guide**
([instinct.docs.amd.com](https://instinct.docs.amd.com/projects/system-acceptance/en/latest/gpus/mi300x.html)) item by
item where its output can be read; what it lists and `accept` does not check is under [Not checked](#not-checked). NVIDIA
publishes no single acceptance guide with pass numbers for HGX nodes; the NVIDIA column uses DCGM's run levels
([DCGM Diagnostics](https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/dcgm-diagnostics.html)) and nccl-tests.

### What runs, and how long

| Step | Command | Output file | Time (source) |
|---|---|---|---|
| ports, before | `ibstat`; `grep -H . /sys/class/infiniband/*/ports/*/counters/*` | `ibstat.txt`, `ib-counters-before.txt` | seconds |
| NVIDIA inventory | `nvidia-smi -q` | `nvidia-smi-q.txt` | seconds |
| NVIDIA diag | `dcgmi diag -r 3 -j` | `dcgm-diag.json` | < 35 min on 8 GPUs (DCGM run-level table) |
| NVIDIA burn-in | `dcgmi diag -r 4 -j` | `dcgm-burn-in.json` | < 2.25 h on 8 GPUs (DCGM run-level table) |
| AMD host | `lsmem`; `cat /proc/cmdline`; `sudo lspci -d 1002: -vvv` | `lsmem.txt`, `cmdline.txt`, `lspci-vvv.txt` | seconds |
| AMD diag | `rvs -c $RVS_CONF/gpup_single.conf`, `peqt_single.conf`, `pbqt_single.conf` | `rvs-gpup.txt`, `rvs-peqt.txt`, `rvs-pbqt.txt` | not published |
| AMD burn-in | `rvs -c $RVS_CONF/MI300X/gst_single.conf`, `MI300X/iet_single.conf`, `mem.conf` | `rvs-gst.txt`, `rvs-iet.txt`, `rvs-mem.txt` | not published |
| all-reduce | `all_reduce_perf -b 8 -e 8G -f 2 -g 8` (nccl-tests or rccl-tests) | `all_reduce_perf.txt` | minutes |
| ports, after; kernel log | counters again; `sudo dmesg -T` | `ib-counters-after.txt`, `dmesg.txt` | seconds |

`--diag-level` and `--burn-in-level` change the DCGM levels (1-4); `--gpus N` changes `-g`. `RVS_CONF` defaults to
`/opt/rocm/share/rocm-validation-suite/conf`, the folder `fleetops/tools/admit-node.sh` already uses. AMD's guide names
the `MI300X/` config folder only for MI300X; for other AMD SKUs the plan uses a folder named after the SKU and says to
check that your RVS version ships it. The script writes each step's stderr into its file and carries on when a tool is
missing, so the check reports that step as `missing` or `fail` rather than the script stopping.

## Thresholds and their sources

Every threshold in a result carries its `source`. Built-in numbers are the ones a vendor publishes as a pass criterion
(`VENDOR_ACCEPTANCE` in `src/accept.mjs`), or come from the accelerator catalog
(`inference-sizer/src/accelerators.js`). **Where no public number exists there is no default**: the check is
`unchecked` and the node `incomplete` until you set one. It is never a silent pass.

| Threshold | Value | Source |
|---|---|---|
| MI300X all-reduce, `all_reduce_perf -b 8 -e 8G -f 2 -g 8` | ≥ 304 GB/s | AMD MI300X Customer Acceptance Guide, "RCCL Allreduce" |
| MI300X GPUs per node | 8 | the same guide, "GPU presence: all 8 GPUs found" |
| MI300X PCIe link | 32 GT/s, x16, no `FatalErr+` | the same guide, "Link speed and width" |
| MI300X kernel boot arguments | `pci=realloc=off`, `amd_iommu=on` or `intel_iommu=on`, `iommu=pt` | the same guide, "Kernel boot arguments" |
| MI300X host memory | ≥ 1.5 TiB online | the same guide, "Available memory" (1.5T) |
| AMD kernel log | no `amdgpu` line containing "error" | the same guide, "Driver errors" (`dmesg \| grep amdgpu \| grep -i error` is empty) |
| RVS GST, IET | `met: TRUE` | the same guide; the line format from the [RVS user guide](https://rocm.docs.amd.com/projects/ROCmValidationSuite/en/latest/ug1main.html) |
| RVS PEQT, PBQT | `peqt true`; `peers:true` | the same two documents |
| DCGM diag and burn-in | every test `Pass` | [DCGM Diagnostics](https://docs.nvidia.com/datacenter/dcgm/latest/user-guide/dcgm-diagnostics.html) (`Fail` fails, `Warn` warns, `Skip` / `Not Run` pass; each test's status stays in `measured.tests`) |
| NVIDIA XIDs | a hard XID fails, a soft or unknown one warns, an ignored one passes | gpu-health's NVIDIA vendor profile (`src/vendors.mjs`, see [VENDORS.md](VENDORS.md)) |
| all-reduce correctness | `#wrong` 0 in every row, `Out of bounds values` 0 | [nccl-tests](https://github.com/NVIDIA/nccl-tests) `-c` (on by default) |
| GPUs per node, NVIDIA HGX and other 8-GPU baseboards | the catalog's scale-up domain when it is 8 (H100, H200, B200, B300, MI325X, MI355X…) | the accelerator catalog; a rack-scale entry (GB200 NVL72: 72) is not a node, so give `--gpus` or `accept.gpusPerNode` |
| Scale-up ceiling shown beside the busbw | `scaleUpGBs`: H100 / H200 450 GB/s, MI300X 448 GB/s per direction | the accelerator catalog (each entry cites its spec sheet) |
| ib port state | `Active` and `LinkUp` | `ibstat`'s own fields ([an `ibstat` example in NVIDIA's docs](https://docs.nvidia.com/holoscan/sdk-user-guide/4-3/setup/additional-setup/enabling-gpu-direct-rdma)) |

**No public number, no default** (set them in the config; the fixture config `tests/fixtures/accept/thresholds.json` sets
example values, which are an operator's choice and not vendor numbers):

| Config key | What | Without it |
|---|---|---|
| `accept.busbwGBs.<SKU>` | all-reduce peak bus bandwidth floor for any SKU without a vendor number: every NVIDIA GPU (NVIDIA publishes no acceptance number for nccl-tests), MI325X, MI355X | `collective` is `unchecked`; the text shows the measured value and its share of the catalog's scale-up ceiling to help you choose |
| `accept.ib.rateGbps` | the port rate every compute port must reach | ports of one link layer at different rates warn; otherwise the rate is reported, not judged |
| `accept.ib.maxErrors` | error counts per port the runs may add | any error count warns |
| `accept.pcie.<SKU>` | `{ "speedGTs": 32, "width": 16 }` for SKUs other than MI300X | `pcie` is `unchecked` (GPUs at different links warn) |
| `accept.gpusPerNode.<SKU>` | GPUs per node where the catalog has no per-node count | `gpu-count` is `unchecked` unless the files disagree |
| `accept.hostMemoryTiB.<SKU>`, `accept.bootArgs.<SKU>` | host requirements for SKUs other than MI300X | `unchecked` |
| `accept.ib.devices` | the compute HCAs: names (`mlx5_0`, `mlx5_0/1`) or `/regex/` | every port `ibstat` lists is checked, so a management or storage NIC that is down fails the node |
| `accept.require` | the check ids that must pass | the vendor's list in the checklist above |

**How the all-reduce number is read.** nccl-tests prints, for each message size, the out-of-place and in-place time,
algorithm bandwidth (`algbw`) and bus bandwidth (`busbw`), which nccl-tests defines as algbw × 2(n−1)/n for all-reduce,
"the speed of the hardware bottleneck" ([PERFORMANCE.md](https://github.com/NVIDIA/nccl-tests/blob/master/doc/PERFORMANCE.md)).
The check compares the **peak busbw over all sizes** with the threshold. AMD's guide says "≥ 304 GB/s" without naming
the column; we read it as busbw, because as algbw it would be 532 GB/s of busbw on 8 GPUs, more than the MI300X's
448 GB/s per-direction Infinity Fabric link in the catalog. That reading is ours. The result also gives the busbw at
the largest size and the `Avg bus bandwidth` line. A peak above the catalog ceiling is possible (NVLink SHARP on
NVSwitch systems) and is not flagged.

## Statuses and verdicts

| Check status | Meaning |
|---|---|
| `pass` | measured, and within the threshold |
| `warn` | measured; something to look at that the threshold does not fail (a soft XID, error counts without `maxErrors`, mixed port rates, a run on fewer GPUs than the node has, results not checked with `-c 0`) |
| `fail` | measured, and outside the threshold; or the output shows the tool failed (bad JSON from dcgmi, an NCCL failure line) |
| `missing` | the output file is not there, or has no result lines |
| `unchecked` | measured, but there is no threshold to judge it by |

| Node verdict | When |
|---|---|
| `fail` | any check fails |
| `incomplete` | no failure, but a required check is `missing` or `unchecked` |
| `warn` | everything required passed, and some check warns |
| `pass` | everything required passed, nothing warns |

`--fail` exits 3 unless every node is `pass` or `warn`. A usage error (no directory, an unknown vendor such as Gaudi or
TPU, a bad level) exits 2.

## The result

`accept check --json` prints one object with a stable schema (`schemaVersion: 1`;
[schemas/gpu-health.accept.check.schema.json](../../schemas/gpu-health.accept.check.schema.json)):

```json
{
 "kind": "gpu-health.accept.result", "schemaVersion": 1,
 "summary": { "nodes": 4, "pass": 2, "warn": 0, "fail": 2, "incomplete": 0, "ok": false },
 "nodes": [ { "node": "mi300x-node-fail", "vendor": "amd", "sku": "AMD Instinct MI300X", "catalogId": "MI300X", "verdict": "fail",
   "gpusExpected": 8, "counts": { "fail": 1, "missing": 0, "unchecked": 0, "warn": 1, "pass": 8 },
   "checks": [ { "id": "collective", "title": "All-reduce bus bandwidth and correctness", "required": true, "status": "fail",
     "reasons": ["peak bus bandwidth 251.84 GB/s, below the 304 GB/s threshold (56% of the 448 GB/s MI300X scale-up link)"],
     "measured": { "peakBusbwGBs": 251.84, "peakAtBytes": 8589934592, "wrong": 0, "ceiling": { "value": 448 } },
     "threshold": { "value": 304, "unit": "GB/s bus bandwidth (peak)", "source": "https://instinct.docs.amd.com/…" },
     "evidence": ["all_reduce_perf.txt"] } ],
   "failed": ["collective"], "incomplete": [],
   "inputs": [ { "file": "all_reduce_perf.txt", "kind": "nccl-tests / rccl-tests all_reduce_perf", "bytes": 5147, "sha256": "…" } ] } ]
}
```

It is deterministic: no timestamps, input files named by their base name, checks in a fixed order. `inputs[].sha256`
pins the exact outputs each verdict came from, so the signed certificate (AIT-18) can sign this object and an auditor can
check it against the raw files later. `accept plan --json` has its own schema
([gpu-health.accept.plan](../../schemas/gpu-health.accept.plan.schema.json)): the steps, their commands and files, and
the script.

## What is validated

- **Synthetic fixtures only.** `tests/fixtures/accept/` holds four made-up nodes: an NVIDIA H100 node that passes, one that
  fails (DCGM memory test failed on GPU 3 with an XID 48, an InfiniBand port down), an AMD MI300X node that passes and
  one that fails (all-reduce at 252 GB/s, and symbol errors on one port, a warning). No real node's output is in them.
  The tests (`tests/accept.test.mjs`) cover each check's pass and fail, missing files, unknown vendors, the threshold
  config and determinism.
- **Formats.** `ibstat` follows NVIDIA's example; the RVS lines follow the templates in the RVS user guide (GST
  `[GPU:: id] GFLOPS … Target GFLOPS: … met: TRUE`, PEQT `peqt true`, PBQT `peers:true`, GPUP `gpup <id> <property>
  <value>`); the DCGM JSON uses the keys of DCGM's documented example (`category`, `tests`, `name`, `results`,
  `entity_group`, `entity_id`, `info`, `status`, `test_summary`). Not verified against a vendor document: the wrapper
  around the DCGM tests and its warning objects (the parser walks the JSON for any object with `name` and `results`, so
  DCGM 3's `DCGM GPU Diagnostic` / `gpu_id` shape reads too); the RVS MEM and IET result lines (the parser accepts
  `met:` and `pass:` result lines); the nccl-tests table (the column order nccl-tests prints; neither repository's README
  shows a sample, and both layouts, with and without the `root` column, are read).
- **Not run on a real node or cluster.** Nothing here has read the output of a real `dcgmi`, `rvs`, `all_reduce_perf` or
  `ibstat` run.
- **Not validated with an operator.** Whether this matches a neocloud's acceptance checklist needs a neocloud ops lead
  to read the checklist above against theirs. That has not happened.

## Not checked

From AMD's MI300X guide, not checked yet: OS version against the compatibility matrix; `amd-smi monitor -putm` idle
metrics (the guide gives no values); the full-kernel-log scan for warn/fail/exception lines (only `amdgpu` errors are
checked); the MEM test's ~2 TB/s bandwidth (the guide says "about", and the MEM output format isn't documented); PEBB
(the guide only asks that all distances and bandwidths are displayed); TransferBench all-to-all, peer-to-peer and config
tests (the guide gives pass numbers; reading TransferBench's output is a follow-up); rocBLAS GEMM and BabelStream (pass
numbers published; not parsed yet). On NVIDIA: NVSwitch fatal errors (SXIDs), GPU-to-NIC topology (`nvidia-smi topo
-m`), firmware and driver versions against a golden set (that is `fleetops admit`'s `versions` check), multi-node
all-reduce across the fabric, and the SDC canary (`fleetops/tools/sdc-canary.py`). Intel Gaudi, AWS Neuron, Cloud TPU
and SambaNova nodes are refused with a usage error.
