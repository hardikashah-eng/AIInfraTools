# harness-ledger: relative units leave recorded dollars out

Date: 2026-12-21. Status: draft PR (bug fix).

## Problem

`--prices relative` prices every model call in the same units (a million fresh input tokens = 1; cache reads 0.1,
cache writes 1.25, output 5), so harnesses and models compare on one footing. `ledger()` already keeps GPU-time
dollars out of relative mode ("relative units and dollars don't mix"). But `priceCalls()` still let a cost the harness
recorded (Claude Code's `costUSD`, OpenInference `llm.cost.total`, Langfuse's cost) win: that call's cost was its
dollars, and its per-token price was scaled to them. The report then summed one call's dollars with the other calls'
units and printed the total as units. One call of a million fresh input tokens without a recorded cost and one with
`costUSD: 42` came to 43 units instead of 2.

This also happens without `--prices`: `harness-ledger assess` switches to relative units when more than half the
calls are on models the example price table doesn't list, and any calls that carry a recorded cost then kept their
dollars.

## Fix

In `priceCalls()`, a relative table ignores the recorded cost: every call is priced from its tokens at the relative
rates. With a price file or the default list prices, the recorded cost still wins, as before.

## Checked

- A regression test in `harness-ledger/tests/outcomes.test.mjs` fails on `main` (43 instead of 2) and passes here;
  it also checks that a recorded cost still wins with a price file.
- The TraceLab validation runs in relative units on records without a recorded cost, so its numbers don't move.

## Trade-offs

- In relative mode a recorded cost is now not used at all, not even for its shape (for example a provider's discount).
  Relative units are for comparing on equal terms, so this is the intent; pass `--prices FILE` for real dollars.
