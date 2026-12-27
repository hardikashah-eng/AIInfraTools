# harness-ledger economics: `--tasks-per-day` counts tasks, not sessions

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`harness-ledger economics --tasks-per-day N` is "the volume to plan for" (`harness-ledger/tools/harness-ledger.mjs`
usage). `economics()` in `harness-ledger/src/economics.mjs` turned it into a scale on the trace as
`N / (report.totals.sessions / days)`. `totals.sessions` is `sessionsOf(calls).size`, and the Claude Code and Codex
importers make each subagent a session of its own with `parent` set to the main session
(`harness-ledger/src/importers.mjs`). Since the earlier fix "subagents counted as tasks in harness-ledger"
(CHANGELOG), everything else in the report counts a subagent as part of its parent's task (`tasksOf` in
`harness-ledger/src/ledger.mjs`): outcomes, cost per resolved task, step caps. The scale was the one place left that
counted sessions as tasks.

Reproduced on main with a Claude Code transcript of two days, three tasks a day, each task a main session of four calls
and two subagents of three calls (`harness-ledger/tests/economics-tasks-per-day.test.mjs` builds the same trace):

| command (`--days 2`) | main | fixed |
| --- | --- | --- |
| no `--tasks-per-day` | 9.0 sessions, 30 calls a day, $15.39 a month | same |
| `--tasks-per-day 3` (the trace's own volume) | scaled ×0.33: 3.0 sessions, 10 calls a day, $5.13 a month | ×1: as measured |
| `--tasks-per-day 30` | ×3.33 | ×10 |

The built-in demo (5 tasks in 6 sessions, one subagent) was scaled ×66.7 instead of ×80 for `--tasks-per-day 400`.
Every figure planned from the scale is off by the same factor: sessions and calls a day, the monthly API bill, the
self-hosted peak and GPU count (`gpusFor(…, scale × tokenScale)`), the break-even GPU-hour price and the crossover
volume. `aiinfra report --tasks-per-day` and the MCP tools `agent_economics` and `infra_report` pass the flag through to
the same code.

## Fix

One line: the trace's own volume is `tasksOf(calls).length / days`, the same task count `perResolved` uses through
`report.outcomes`. `tasksOf` was already imported in `economics.mjs`. The skill copy
(`skills/harness-ledger/scripts/harness-ledger/src/economics.mjs`) is rebuilt with `node scripts/build-skills.mjs`.

## Not changed

- `volume.sessionsPerDay` still reports sessions (subagents included), as its name says; no `--json` field is added,
  so the `harness-ledger.economics` schema is unchanged.
- `--days` and the measured period are unchanged; traces without subagents (OTel, Langfuse, OpenInference, Mooncake
  imports where no call has `parent`) give the same scale as before, since each session is its own task.

## Trade-offs and assumptions

- A task is what `tasksOf` says it is: a root session and its subagent sessions (followed up to 50 parent links). A
  harness that starts a new top-level session for what a user thinks of as one task still counts it as two, as cost
  per resolved task does.
- The flag's name is the source for reading N as tasks; the CLI's usage text says only "the period the input covers,
  or the volume to plan for", and the MCP tools say "Volume to plan for".
