# gpu-ledger: a commitment counts only the work in its own period

Date: 2026-12-21. Status: draft PR (bug fix).

## Problem

A commitment in the price file is `{ provider, gpuType, gpus, rate, from?, to? }` (`src/core.mjs`). The `commitment`
insight in `src/insights.mjs` clipped what was committed to the commitment's own period (`committed = gpus × (e0 −
s0)`), but measured use as every allocation of that provider and GPU type in the whole ledger window. Work done before
the commitment started, or after it ended, filled it.

Reproduction on `main`: a 30-day window, 8 neocloud H100s busy on days 0–15, and an 8-GPU neocloud H100 commitment on
days 15–30 with nothing on it. `insights()` returned no `commitment` insight: the 2,880 GPU-hours used before the
commitment started were counted against its 2,880 committed GPU-hours, so it read 100% used. It was 0% used, 2,880
GPU-hours ($5,760 at $2/GPU-h) paid for and not used. Two commitments in turn on the same provider and type (a renewal
at a new rate) were each measured against all the work in the window, so each looked as full as the two together.

## Design

- Each row's span in the window starts at `max(r.start, L.from)` and lasts `alloc / gpus` seconds (`classify()` in
  `src/core.mjs`). The insight counts `gpus × overlap(span, [s0, e0])` per row instead of the row's whole `alloc`.
- Working from `alloc` rather than recomputing the record's end keeps the count right however a running record's end
  is chosen (`now`, `to`), so it holds under the open running-record change too.
- A commitment with no `from`/`to` covers the window, so its result is unchanged.
- `docs/METHOD.md` says use is counted inside the commitment's `from`–`to`.

## Alternatives

- Re-run `ledger()` with the commitment's period as the window: a second pass over every record per commitment, and
  it changes rows' cost basis for nothing.
- Leave the overlap to the caller (split the price file per period): every caller would have to know.

## Not changed

`ledger()`'s `unallocated` capacity check in `src/ledger.mjs` has the same shape (capacity clipped to its `from`/`to`,
allocations counted over the whole window). That file is under two open pull requests, so it is left for its own fix.

## Testing

`gpu-ledger/tests/commitment-period.test.mjs`: work before the commitment (0% used, 2,880 GPU-h a month), a run that
spans the commitment's start (33%), two commitments in turn (only the idle one reported), and a commitment with no
period (unchanged, 50% and 100%). The first three fail on `main`.
