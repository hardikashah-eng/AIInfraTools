# gpu-ledger: a capacity entry counts only the work inside its own from–to

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`ledger()` (`gpu-ledger/src/ledger.mjs`) takes `capacity: [{ cluster?, gpuType, gpus, provider?, from?, to? }]` and
reports, per entry, the GPU-hours nobody was allocated. `docs/METHOD.md` defines it as "capacity × window −
allocated, per cluster and GPU type". The entry's own `from`/`to` already narrowed the capacity side
(`have = gpus × (min(to, cap.to) − max(from, cap.from))`; ISO dates are read since `window-dates.test.mjs`), but the
allocated side summed `x.alloc` of every matching row, which is the row's GPU-seconds over the whole ledger window.

Reproduced on main (`gpu-ledger report`, exit 0): one cluster `c` with 8 H100s from 2026-01-01 to 2026-01-16 and 16
from 2026-01-16 to 2026-01-31, a job on 8 GPUs from the 1st to the 16th, priced at $2/GPU-h on-prem:

| | main | expected |
| --- | --- | --- |
| first entry (8 GPUs, 15 days) | 0% unallocated | 0% |
| second entry (16 GPUs, 15 days) | 50% unallocated, 2,880 GPU-h, $5,760 | 100%, 5,760 GPU-h, $11,520 |
| insight | "$5,760/mo 50% of c H100 capacity unallocated" | $11,520/mo, 100% |

The same job's 2,880 GPU-h were counted against both entries. The inverse also misfires: a 16-GPU job that ran all
month, against capacity listed only for the second half, gave `overcommitted: 2`, which `export.mjs` prints as
"allocations are 2.0× the capacity given: check the capacity file". The figures feed `loaded()` (shared cost),
the FOCUS export's unallocated rows and `enterprise-economics.mjs`, so each of them carried the wrong number.

## Fix

Each entry counts, per matching row, only the GPU-seconds inside the entry's period: a row's span in the window starts
at `max(start, from)` and lasts `alloc / gpus` seconds (`classify` in `core.mjs` builds `alloc` that way), and the
overlap with `[max(from, cap.from), min(to, cap.to)]` times `gpus` is what it adds. This is the rule commitments
already follow in `insights.mjs` (`inPeriod`, commit 071e5cf). When the row lies wholly inside the period, `alloc` is
taken as it is, so an entry with no `from`/`to` gives exactly the numbers it gave before (no float drift in reports
or schemas).

## Trade-offs and assumptions

- A row is assumed to hold its GPUs evenly over its span, as `classify` already assumes when it slices a row by day or
  month. A job that scaled its GPU count mid-run is one record per allocation upstream, not a varying count.
- The helper is a second copy of `inPeriod` rather than a shared export: `insights.mjs` is not changed, and the
  two stay three lines each.
- Capacity entries that overlap each other (two entries for the same cluster and type over the same days) still each
  count the same work; that is a capacity-file error the ledger doesn't police, unchanged here.

## Not changed

- `budgets()` splits a key on `:`, so `"label:app:foo"` budgets nothing; noted, not fixed here.
- No `--json` shape changes; values change only for capacity entries with a `from`/`to` narrower than the window.
