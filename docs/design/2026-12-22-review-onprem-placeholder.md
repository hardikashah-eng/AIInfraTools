# `aiinfra review`: on-prem sites with no price are priced as owned GPUs

Date: 2026-12-22. Status: draft PR.

## Problem

`aiinfra review` (`bin/review.mjs`) sizes each workload on each GPU site with the Inference Sizer CLI
(`inference-sizer/tools/size.mjs`) and passes the site's `price_per_gpu_hour` as the sizer's `price`. When a site has
no price, nothing was passed, and the sizer used its catalog default, which is the chip's `price` field: the rent
placeholder. The registry (`inference-sizer/src/accelerators.js`) documents two placeholders per chip, "`price`,
`onprem`: placeholder $/chip-hour (rent, and amortized on-prem cost for FleetScope), not quotes". FleetScope prices
on-prem pools at `onprem` and neocloud pools at `price`, and the review's own `--demo` gives its on-prem site the
`onprem` figure by hand (the DEMO comment says so). Only a review file without prices hit the rent figure for
owned GPUs.

Reproduction on `main`: two sites with the same chip and no price, `{ kind: onprem, gpu: H100 }` and
`{ kind: neocloud, gpu: H100 }`, and Llama 3.3 70B at 3 requests/s (peak factor 2): both come out at 16 GPUs at
$2.4/GPU-hour, $336,384 a year. The on-prem site should be $1.4/GPU-hour, $196,224 a year. With a neocloud quoted
between the two (say $1.9), placement sent the workload to the neocloud. A GPU site with no `kind:` is on-prem
(`normalize`) and had the same problem.

## Change

`placeholderPrice(site)` returns the catalog figure and a source line: `onprem` for an `onprem` site whose chip has
one, else `price`. `sizeOn` passes it as the sizer's `price` when the review file gives none; the workload's own
`sizer: { price }` still wins, as before. The Sources line names which placeholder was used, and says when an on-prem
chip had no on-prem figure.

## Trade-offs and assumptions

- The figures are the catalog's placeholders, not quotes; the review already says to give your own. This change only
  makes the default consistent with the rest of the repository (FleetScope, the demo).
- Chips with no `onprem` figure (SambaNova SN40L and SN50, TPUs, Trainium, Inferentia) fall back to the rent figure,
  as before, and say so. Cloud-only chips can't be on-prem anyway; the SambaNova figures are left for a catalog change.
- The lookup is by exact catalog id, as `size.mjs --gpu` is; a short name the sizer rejects is still rejected.
- A `--catalog` override of a chip's price is not read here (the review never passes `--catalog`).
- `--json` shape is unchanged; `pricePerGpuHour`, `perYear`, placement and savings change for on-prem sites without
  a price.

## Checked

- New `tests/review-onprem-price.test.mjs` (real sizer): on-prem vs neocloud prices for H100, the kind-less default,
  overrides still winning, a placement that flips to on-prem, and the SN40L fallback. Three of its four tests fail on
  `main`.
- Root `npm test`.
