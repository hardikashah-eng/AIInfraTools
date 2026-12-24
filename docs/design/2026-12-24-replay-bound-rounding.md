# hybrid ttft-timeout and token-limits: bounds checked on rounded percentages

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

Both LiteLLM replays take a bound on a share of the recorded traffic: `ttft-timeout --max-cut PCT` (default 1, the
most successful streams a `stream_ttft_timeout` may cut) and `token-limits --max-reject PCT` (default 0.5, the most
requests `itpm`/`otpm` may answer with a 429). Each report also prints that share, rounded: `falseCutPct` to one
decimal (`r1`), `rejectedPct` to two. The bound was compared with the rounded value, so a share up to half a display
step over the bound read as equal to it and passed.

Reproduced on main (c866c75) with the inputs in `hybrid-tracing/tests/replay-bound-rounding.test.mjs`:

| Input | On main | Bound, exact share |
| --- | --- | --- |
| 96 successful streams on deployment `a`, one with first content at 1,500 ms; config `stream_ttft_timeout: 1`; `--sweep 1,2 --fail` | recommended 1 s "(1%)", finding `below-p99` a warning with advice "Use 1 s", exit 0 | 1 %, 1/96 = 1.04 % |
| 199 requests a minute apart, one with 5,000 input tokens; `--itpm 1000 --otpm 100000 --fail` | "1 (0.5%)" 429s, no `rejects-traffic` finding, exit 0, recommended itpm 6000 | 0.5 %, 1/199 = 0.5025 % |

In the second case the report contradicts itself: the recommendation (`smallestLimit`) already compares counts
(`rejected <= requests × maxRejectPct / 100`) and finds 1000 too low, while the finding found it fine.
`docs/TTFT-TIMEOUT.md` and `docs/TOKEN-LIMITS.md` both describe the bound as "more than `--max-cut`" / "more than
`--max-reject` percent", so the documented behaviour is the exact one.

## Fix

- `ttft-timeout.mjs`: `withinCut(cuts, ok, maxCutPct)` is `cuts × 100 ≤ maxCutPct × ok` (plus 1e-9 for floating
  point in `maxCutPct × ok`). The recommendation picks the first swept value within it, and `below-p99` is an error
  when the configured value is not. The `below-p99` message now gives the count ("cut 1 of 96 successful streams
  (1%)"), so a printed 1 % next to a 1 % bound is explained by the numbers beside it.
- `token-limits.mjs`: `rejects-traffic` fires when `rejected > requests × maxRejectPct / 100`, the negation of
  `smallestLimit`'s test, so the finding and the recommendation agree.

Neither module is in `hybrid-tracing/build.mjs`'s `MODULES`, so `dist/index.html` does not change. The two skills that
copy `hybrid-tracing/src` (hybrid-tracing, hybrid-path-doctor) are regenerated.

## Trade-offs and assumptions

- The printed percentages keep their rounding (`falseCutPct` one decimal, `rejectedPct` two), so `--json` values and
  shape are unchanged; a report can still print "1%" for a share that fails a 1 % bound. The count beside it
  (`falseCuts` of `successfulTimed`, `rejected` of `requests`) is what the bound is judged on. Printing more decimals
  would change `--json` values that callers may already read.
- A share exactly at the bound still passes (1 cut in 100, 1 rejection in 200), as before.
- More recommendations move one sweep step up (a deadline 1 s higher, say) where the exact share was just over the
  bound; that is the documented bound, not a new policy.
