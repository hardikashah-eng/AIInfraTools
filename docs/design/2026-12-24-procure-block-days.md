# `fleetops procure aws-blocks`: one length note, naming the days as asked

Date: 2026-12-24. Status: draft PR.

## Problem

`awsCapacityBlocks()` in `fleetops/src/procure.mjs` turns a GPU need into the read-only
`aws ec2 describe-capacity-block-offerings` command. Its header cites the AWS user guide
(docs.aws.amazon.com/AWSEC2/latest/UserGuide/capacity-blocks-purchase.html): Capacity Blocks run 1 to 14 days in
1-day steps and up to 182 days in 7-day steps. The code rounded to a 7-day step first and capped at 182 second, and
each step wrote its own note. Reproduction on `main`:

```
fleetops procure aws-blocks --gpu H100 --gpus 16 --days 185 --from 2027-01-04
2 × p5.48xlarge (8 GPUs each) for 182 day(s). …
- Capacity Blocks longer than 14 days come in 7-day steps: asking for 189 days instead of 185.
- Capacity Blocks run at most 182 days: asking for 182.
```

The command itself asked for 182 days (`--capacity-duration-hours 4368`), so only the notes were wrong: the first says
it asks for 189 days, which it never does, and the second doesn't say how much of the request it covers. `--days 400`
said "406 days". A fractional `--days 14.5` was named as "instead of 15", a number nobody typed, and `--days 3.5`
was rounded to 4 with no note.

## Change

Cap before stepping, and write at most one length note:

- over 182 whole days: "at most 182 days: asking for 182 of the N days asked; the rest needs another block";
- else over 14 and not a 7-day step: rounded up to the next 7-day step, "instead of N" with N as asked;
- else a fractional day: "come in whole days: asking for D instead of N".

182 is 26 × 7, so capping first never lands off a step. The command, `days` and the `--json` shape are unchanged; only
note text changes. GCP calendar mode (`gcpCalendarMode`) already capped in one step and is left as is.

## Tests

`fleetops/tests/procure-block-days.test.mjs` (new): 183, 185 and 400 days give one length note naming the days asked
and never 189 or 406; 14.5 and 3.5 are named as typed; 1, 10, 14, 21 and 182 days get no length note; the CLI prints
the one note for `--days 185`. Three of its four tests fail on `main`.

## Trade-offs

- "The rest needs another block" doesn't plan the second block (its start date, or that the two may not be back to
  back); that would be a new feature.
- The 1/14/182-day steps are taken from the guide already cited in the source, from memory, not re-read for this change.
