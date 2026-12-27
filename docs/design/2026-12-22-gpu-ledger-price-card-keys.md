# gpu-ledger: price-file keys named the vendor's way

Date: 2026-12-22. Status: draft PR (bug fix).

## Problem

Every usage record's `gpuType` goes through `gpuKey()` (`gpu-ledger/src/ledger.mjs`, and each adapter), so an H100
record is keyed `H100` whatever the source called it ("NVIDIA H100 80GB HBM3" from nvidia-smi, "NVIDIA-H100-80GB-HBM3"
from a Kubernetes node label). The rate card (`rateCard()` in `gpu-ledger/src/core.mjs`) kept the price file's keys as
written, and `priceOf()` looked up `card[gpuType] || card[gpuKey(gpuType)]`: both sides of that lookup are the record's
key, and the card's own keys were never normalised.

So a price file keyed `"NVIDIA H100"`, `"h100"` or `"NVIDIA-H100-80GB-HBM3"` never priced an H100 record. Reproduction
on main: one 8-GPU H100 record for a day, `prices.gpus["NVIDIA H100"].aws = 4`:

- `gpu-ledger report --json`: `totals.cost` 0 and `coverage.priced` 0 (with an `H100` key: 768 and 1);
- unallocated capacity of that GPU had no cost;
- `insights` never offered a cheaper GPU priced under its vendor name, because `Object.keys(L.card)` held
  `"nvidia l40s"`, not a type in `GPU_SPECS`.

The README's Prices section doesn't say the keys must be the short form, and the example file happens to use it.

## Fix

`rateCard()` keys each price by `gpuKey(key)`, once, when the card is built. Every reader of the card (`priceOf`,
`insights`, `export`, `groupBy`, harness-ledger's `gpu.mjs`, `gpu-ledger rates`) then sees the same keys as the
records. `priceOf()` is unchanged.

Collisions: a key already in `gpuKey` form (`"H100"`) wins over another spelling of the same GPU, wherever it sits in
the file; between two other spellings, the first in the file wins. The whole entry wins (its providers are not merged
with the other spelling's), so one GPU's prices always come from one place in the file. Unknown names and anonymized
types (`gpu_<hash>`) keep their own key, because `gpuKey` returns them unchanged.

## Trade-offs

- `gpu-ledger rates` (and `--json`) now lists `H100` where the file said `NVIDIA H100`. That is the key records match,
  so it shows what will be priced; no schema covers `rates`.
- Two spellings that `gpuKey` reads as one GPU (`H100-SXM` and `H100-PCIe` both read as `H100`) now collide, and one
  entry is dropped without a warning. Records of either were already keyed `H100`, so the dropped spelling could never
  price a record before either.
- Merging providers across spellings was left out: it would make one GPU's price depend on two entries.

## Tests

`gpu-ledger/tests/price-card-keys.test.mjs`: vendor-named, lower-case and label-style keys price an H100 record in
`ledger()` (rate, cost, priced coverage); unallocated capacity is priced; precedence both ways round; unknown and
anonymized keys are kept; the right-sizing insight finds a cheaper GPU priced under its vendor name. 8 of its 9 tests
fail on main (the one that passes checks that unknown keys are kept).
