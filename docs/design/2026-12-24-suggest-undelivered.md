# `aiinfra suggest`: raised means delivered

## Problem

`harness-ledger suggest` (`aiinfra suggest`) raises each suggestion once and remembers it in a state file
(`~/.aiinfra/suggestions.json`, or `--state`). `triage()` set `raisedAt` on every new suggestion before any sink ran,
and the CLI saved the state whatever the sinks did. Two documented paths lost suggestions:

- **Dry run, then `--live`.** Slack, Lark and Langfuse are dry runs until `--live` (docs/SUGGEST.md). The dry run
  prints `dry run: would send 7 suggestions to slack (add --live)`; the `--live` run that follows found nothing new,
  printed `no new suggestions` and `0 sent to slack`, and exited 0. Nothing ever reached Slack.
- **A failed send.** A webhook that answered 500, or could not be reached, exited 1 on that run, but the suggestions
  were already marked raised: every later run skipped them.

Reproduced on main (c866c75) with `--demo` and `--slack http://127.0.0.1:9/hook` (from the command line, not from a
document).

## Change

- `triage()` returns `prior`: for each fresh suggestion, its `raisedAt` and `raisedStrength` before this run.
- New `unraise(st, T)` puts those back (deletes them when there were none).
- The CLI marks the run undelivered when a Slack, Lark or Langfuse sink was a dry run or reported an error (Langfuse:
  `error` or any per-session `errors`). It then calls `unraise` before saving the state and adds the line
  `not marked as raised: the next run raises these again`.

## Trade-offs and assumptions

- **Duplicates over losses.** `--live` is one flag for all remote sinks, and the state has no per-sink record. When
  Slack delivers and Lark fails, the next run sends to Slack again. A lost suggestion is worse than a repeated one;
  per-sink state would avoid the repeat but changes the state file's shape.
- **Local sinks follow the remote ones.** `--jsonl` appends the fresh ones on every run in which they stay fresh, so a
  dry run followed by a real run writes them twice. `--store` writes all open suggestions every run already, so it is
  unaffected.
- **No remote sink: printing is the raise**, as before; such runs behave exactly as on main.
- A sink that throws (Langfuse `--live` without keys) still stops the run before the state is saved, as before.
- `--json` keeps its shape; the extra `prior` field on the triage result is not in the output.
