# gpu-health actions execute: an ID that runs nothing is exit 1, not a quiet success

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`gpu-health actions execute [ID...]` runs approved actions from the queue (`gpu-health/tools/gpu-health.mjs`, the
`actions execute` branch, through `execApproved` and `Store.execute` in `gpu-health/src/actions.mjs`). On main, an ID
that ran nothing was not reported:

- `actions execute quarantine:n9/9` (no such action) printed `nothing approved to execute` and exited 0.
- `actions execute gpu-reset:n1/2` on the demo, where that action is `proposed`, did the same.
- `actions execute quarantine:n9/9 quarantine:n1/2` dry-ran `quarantine:n1/2` and exited 0 with no word about the
  first ID.
- `--json` gave `{"executed": []}`, exit 0.

So a script or CI step written as `gpu-health actions execute "$ID" && mark-done` reads a typo, or an action that
still waits for its approvals, as a run that worked. The rest of the tool already treats an unknown ID as an error:
`actions approve` and `actions reject` throw `no action ID` (exit 1), and the approval page's
`POST /api/actions/ID/execute` answers 409 `only approved actions can be executed` (`gpu-health/src/server.mjs`).

## Change

Only in the `actions execute` branch of the CLI; `Store.execute` and `src/actions.mjs` are unchanged.

- After the run, each ID given on the command line that no result belongs to is listed with a reason:
  `no action has that id`, or `<id> is <status>, not approved` (the action `Store.get` finds for it).
- Text: one `error: nothing ran for ID: reason` line per such ID on stderr, after the usual output.
  `--json`: `unmatched: [{id, reason}]`, present only when an ID ran nothing, so existing output is unchanged.
- Exit 1 when any ID ran nothing, the same exit `approve` and `reject` give for an unknown ID and the one `execute`
  already gives when an action fails. Other IDs given with it still run first: the command does not refuse the whole
  batch over one bad ID, because the good ones may be time-bound (`maxActionAgeSec`).
- Unchanged: `actions execute` with no ID (exit 0 even when nothing is approved, the cron case), `analyze --execute`
  and `watch --execute` (they pass the policy's own list), and an action skipped for a blast-radius limit (it was
  approved and considered; it stays exit 0 as before).

## How "ran" is decided

An ID counts as having run when some result's id equals it or begins with it. On main that is exactly the rule
`Store.execute` uses to pick actions, and `Store.execute` returns one result per picked action (run, dry-run, failed
or skipped), so the check is exact there. Open PR #408 narrows `Store.execute`'s match (an ID no longer reaches
`reclaim-idle:job-10` from `reclaim-idle:job-1`); every action it picks still begins with the ID, so this check
never flags an ID that ran. The one case it can miss after #408: an ID that names nothing but is a prefix of an
action another ID on the same command line ran. That is the old behaviour (exit 0), not a new wrong answer.

## Trade-offs

- Exit 1 is shared with "an action failed". The stderr line and `--json` `unmatched` tell the two apart; a separate
  exit code would be a second convention in one tool.
- The prefix test duplicates a small part of `Store.execute`'s rule in the CLI instead of exporting a matcher from
  `src/actions.mjs`, to stay off the file open PR #408 changes.
