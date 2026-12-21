# Training goodput per day: spread attempts over the days they cover

Date: 2026-12-21. Status: draft PR.

## Problem

`goodput()` in `fleetops/src/goodput.mjs` returns `days`: GPU-hours by category and goodput per UTC day, which the
HTML report draws as "Goodput per day". It added each attempt's whole (window-clipped) split to the day the clipped
attempt started. Training attempts often run longer than a day, so one day took GPU-hours that belong to the next
ones. On the demo week (`synthTraining({ t0: 2026-11-16 })`, 352 GPUs) one day held 12,210 GPU-hours, more than the
8,448 the fleet could have, and one day's goodput read 40.4% where it is 63.7%. The fleet and job totals were right;
only the per-day series was wrong.

## Change

Each attempt's split is spread over the UTC days it overlaps inside the window, in proportion to its time in each.
This is the same proportional split the window clip already uses for an attempt that started before the window, so
the days add up to the fleet total exactly.

## Trade-offs and assumptions

- **Proportional, not exact.** Within an attempt, startup and restart happen at the start and lost work near the end,
  so a day-by-day split by step records would be more exact. The proportional split matches the window clip, keeps the
  change small and never puts more GPU-hours on a day than the attempt held then.
- **UTC days**, as before (the report labels days with ISO dates). No time-zone option was added.
- The `--json` shape is unchanged; only the values in `days` move.

## Tests

`fleetops/tests/goodput.test.mjs`: an 8-GPU attempt from noon on day 0 to noon on day 2 gives 96, 192 and 96
GPU-hours (it gave 384 on day 0 alone before); a window starting mid-attempt counts only its own days; on the demo week
the days sum to the total and none exceeds 352 × 24 GPU-hours.
