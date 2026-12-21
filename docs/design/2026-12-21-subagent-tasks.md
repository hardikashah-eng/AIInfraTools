# harness-ledger: a subagent is part of its parent's task, not a task of its own

Date: 2026-12-21. Status: draft PR.

## Problem

`--outcomes` names tasks by their session, and a subagent session takes its parent's outcome (FORMATS.md). The
report then counted outcomes per session (`summarize` in `harness-ledger/src/ledger.mjs`), so every subagent of a
resolved task was counted as one more resolved task, and every subagent of a failed one as one more failure. The same
held for the per-harness successes and for the step caps in `exactCaps` (`harness-ledger/src/economics.mjs`), which
`economics`, `advise` and the ranked fixes use.

Reproduction on `main`: a Claude Code transcript with session `s1` (two calls and two subagents, one call each) and
session `s2` (one call), `--outcomes` `{ "s1": "success", "s2": "failure" }`. The text report says
`outcomes: 3 succeeded, 1 failed; cost per successful task $0.0075`; there was one success, and the right figure is
the whole spend over one, `$0.0225`. The HTML tile, `economics` (`tasks`, success rate, cost per resolved task and
per task, each fix's saving per resolved task) and the step cap's "successes lost" were off the same way. The more
subagents a harness spawns, the cheaper its successes looked, which is the comparison the report exists to make.

## Change

- `tasksOf(calls)` in `ledger.mjs` groups sessions into tasks: a session with a `parent` belongs to the task of its
  top-level session (followed through nested subagents; a parent whose calls aren't in the data still names the
  task). A task's outcome is its root session's, or the first known outcome of its sessions when the root's calls
  are missing.
- `report.outcomes` (successes, failures, unknown, cost on each) and `byHarness[].successes` count tasks. The
  session table still shows each session with its own outcome.
- `exactCaps` still stops each session (its own agent loop) after N calls, but counts successes per task: a task is
  lost when any of its sessions needed more than N calls.

No `--json` field is added or removed; only the counts change when subagents are present.

## Trade-offs and assumptions

- A Codex fork (`forked_from_id`) is grouped with the session it was forked from, as its outcome already was. If an
  outcomes file names a fork or subagent with an outcome of its own, the root session's outcome still decides the
  task; that file shape isn't one any importer or benchmark writes today.
- Losing a whole task when one subagent hits the cap is the conservative reading, like the rest of the cap estimate.
- Not validated on a real trace with both subagents and outcomes; there isn't one in the repo (METHOD.md).
