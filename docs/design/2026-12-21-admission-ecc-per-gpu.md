# Node admission: new ECC errors per GPU

Date: 2026-12-21. Status: draft PR (bug fix).

## Problem

`fleetops admit check NODE` fails the burn-in check when the node had new uncorrectable (double-bit) ECC errors under
load. It computed that as the highest `eccDbeTotal` on any of the node's device samples minus the lowest on any sample,
across all GPUs and all samples together, with a missing field read as 0.

`eccDbeTotal` is a running total per GPU: fleetops reads it from `DCGM_FI_DEV_ECC_DBE_AGG_TOTAL` ("Total number of
double-bit persistent ECC errors", `gpu-health/examples/collectors/dcgm-exporter.yaml`; `fleetops/src/pull.mjs`,
`gpu-health/src/vendors.mjs`) and from AMD's `gpu_ecc_uncorrect_total`. The query catalog already marks it a cumulative
counter (`fleetops/src/query/catalog.mjs`). So:

- a node where one GPU carries 2 errors from before the window and the other seven carry none read as "2 new
  uncorrectable ECC error(s)" and was rejected on every check, however long the burn-in ran;
- a sample without the field (an exporter that leaves it out of some scrapes) counted as 0, so a node whose GPUs all
  had 1 old error was rejected too;
- a rise on one GPU was reported as the spread between GPUs, not as the rise.

Reproduction on main: 8 GPUs, 7 h at 85% tensor load, GPU 3's counter at 2 for the whole window, the others at 0:
`burn-in: fail, "2 new uncorrectable ECC error(s)"`.

## Fix

`newDbe(dev)` in `fleetops/src/admission.mjs`: group the samples by GPU, keep those with a finite `eccDbeTotal`, sort
each GPU's samples by time and add only the rises between consecutive samples. This is the same reading
`fleetops/src/logview.mjs` uses for its `ecc_dbe` events (a rise over the previous sample of the same GPU).

- Old errors: a constant counter adds nothing.
- Missing field: the sample is skipped, not read as 0.
- Counter reset: a fall (an ECC count reset with `nvidia-smi --reset-ecc-errors`, or a volatile counter zeroed by a
  driver reload) adds nothing, and rises after it still count.
- New errors: a rise during the window still fails the node, and the evidence gives the summed rises.

## Trade-offs and assumptions

- A reset between two samples hides any errors that happened between the last sample before it and the reset. Max
  minus min per GPU would catch those but would report the size of the reset as new errors. Assumed (not measured): a
  reset during admission is rarer than a GPU with old errors, and the node's hard-fault log records in the window are still checked separately.
- Samples without a `gpu` field are one series (`"undefined"`).
- The check still uses every device sample in the lookback window, loaded or idle, as before.

## Not changed

No `--json` shape changes. The burn-in hours, temperature, remap and fault parts of the check are untouched.
