# `fleetops incidents`: a reopen clears the earlier acknowledged, mitigated and resolved times

Date: 2026-12-22. Status: draft PR.

## Problem

An incident's state (`state()` in `fleetops/src/incidents.mjs`) is the fold of its `incident_event` records. Each
state event also stamps `<state>At` (`acknowledgedAt`, `mitigatedAt`, `resolvedAt`). A `reopened` event set the status
back to `open` and cleared the confirmed cause, but kept those stamps. `postmortem()` times the incident with
`resolvedAt || mitigatedAt || window end`, so a reopened incident kept being timed to the resolution that was undone.

Reproduction on `main`: an incident with detection window 1000–4600 s is opened at 5000, resolved at 5300 and
reopened at 6000. Its postmortem reads `| Status | open |` and `| Duration to resolution | 72 min |`. Mitigated again
at 9000, it still reads `| Status | mitigated |` and `| Duration to resolution | 72 min |`. The same stale stamps show
in `incidents show --json` and `GET /api/incidents/ID`.

## Change

On `reopened`, delete `acknowledgedAt`, `mitigatedAt` and `resolvedAt` as well as `cause` and `component`. The
postmortem then times the current cycle: to the new mitigation or resolution, or to the end of the detection window
while the incident is open, which is what it already did for an incident that was never resolved. `openedAt` (the
first open) is kept, and every earlier time stays in `events`, the timeline and the postmortem's lifecycle list.

## Trade-offs and assumptions

- The stamps describe the current cycle, not the incident's whole history. Anything that wants the first resolution
  reads it from `events`. Nothing in the repository read the stamps of a reopened incident except the postmortem and
  `live.mjs`, which only reads `resolvedAt` of incidents whose status is `resolved`.
- `acknowledgedAt` is cleared too: after a reopen the status is `open`, so the earlier acknowledgement no longer holds,
  and the transitions require a new one before the incident reads as acknowledged.
- The postmortem's duration still runs from the incident's onset (the detection window's start), not from the reopen.
  Timing each cycle separately would be a format change and is left out.
- `--json`: `incidents show` and `/api/incidents/ID` of a reopened incident lose the three stale keys; there is no
  schema for them under `schemas/`, and no other output changes.

## Checked

- New `fleetops/tests/incidents-reopen-times.test.mjs`: the state after a reopen has no earlier stamps and keeps every
  event; the postmortem of a reopened, still open incident no longer says "Duration to resolution" and times the
  detection window (60 min); reopened then mitigated it times the new mitigation (120 min), resolved again the new
  resolution (140 min). All three fail on `main`.
- fleetops' suite, the skills' test, the root `npm test`, lint.
