# `fleetops agent`: a page the provider refuses is `page-failed`, not `paged`, and is tried again

Date: 2026-12-22. Status: draft PR.

## Problem

`page()` in `fleetops/src/incidents.mjs` posts the page and returns `{ dryRun: false, status, ok }`, with `ok` false
for a non-2xx answer. It does not throw. The CLI (`fleetops incidents page --live`) reads `ok` and prints
`HTTP N (failed)`. The live agent (`tick()` in `fleetops/src/agent.mjs`) did not: at both places it pages a person (an
incident it can't act on or that is severe, and the escalation after a mitigation that didn't clear the symptom) it
read only `dryRun`, set `rec.paged` and, on the first path, logged `decision: 'paged'`.

So with `--live`, a page that PagerDuty, Opsgenie or the webhook answered 401 (a bad key), 429 or 503:

- read `paged pagerduty` in the decision log (`fleetops agent log`, `/api/live` decisions, the live dashboard);
- was remembered as sent in the agent state, so the agent never paged that incident again;
- reached no one.

Reproduction on `main` (from the new test): a local webhook answering 503 to the first POST and 202 after. One live
tick sends one POST and logs `paged`; the next tick sends nothing.

`fleetops incidents page --live` printed `HTTP 503 (failed)` but exited 0, so a cron job or script read it as sent.

## Change

- `agent.mjs`: one `pagePerson()` for both paths. A non-2xx answer logs `decision: 'page-failed'` with `to`, `status`
  and a note (`webhook answered HTTP 503: no one was paged; trying again in 30 s`), leaves `rec.paged` unset and keeps
  `rec.pageRetry = { n, next, status, escalated }`. A landed page clears it, sets `rec.paged` as before and logs
  `paged` (the escalation path now logs it too, with `escalated: true`).
- A new step 6 in `tick()` retries a due `pageRetry`, unless the incident was resolved (then it is dropped). The wait
  is `intervalS` after the first refusal and doubles up to `windowS`, both existing `AGENT_DEFAULTS` (30 s, 1 h). The
  agent's one-day forgetting of incidents also drops a pending retry.
- A page that throws (no key, egress not allowed, the network down) is logged `page-failed` with the error as before,
  and is not put on the retry clock.
- `live.mjs`: the dashboard's decision log shows `page to PROVIDER failed INC (HTTP N)` instead of the bare decision.
- `tools/cmd/incidents.mjs`: `incidents page --live` sets exit code 1 when `ok` is false. Its text and `--json` output
  are unchanged.

## Trade-offs and assumptions

- Retrying every refusal, 4xx included: a 401 will not fix itself, but a page that reached no one should stay loud.
  The backoff caps the noise at about one attempt an hour per incident after the first few minutes, and each attempt
  is one `page-failed` line and one `paged` incident event with its status.
- Thrown errors keep their old behaviour (no clock). Most are configuration errors that will fail the same way every
  tick; retrying them too would be a separate decision.
- The log and dashboard carry the provider and the status only. The URL (a webhook can carry a token in its query) and
  the key are never written. The existing `error` text of a thrown page is unchanged.
- The dashboard line uses only the status, not the `error` text, because a thrown fetch error can include the URL.
- `--json`: `agent log` entries gain `status`, `note` and `to` on `page-failed`, and `escalated` on an escalation's
  `paged`. Additive; no schema under `schemas/` covers the agent log.
- Exit code 1 for a refused page matches the CLI's code for a thrown error; no other code was reserved for it.

## Checked

- New `fleetops/tests/page-refused.test.mjs` (a local `node:http` provider, so the real `fetch` path runs), all four
  fail on `main`: 503 then 202 → `page-failed` with status 503 and no URL or query in the log, then `paged` on the next
  tick and no third POST; 500 every time → retries at +30 s and +90 s (not at +60 s), note says `trying again in
  120 s`, none after a person resolves the incident; the CLI exits 1 and prints `HTTP 401 (failed)`; the dashboard's
  `logLine` renders `page to pagerduty failed</b> inc-1 (HTTP 503)`.
- `fleetops` test suite, root `npm test`, `scripts/test-skills.mjs`, `scripts/schemas.mjs`, ESLint 9.39.1.

## Not checked

- Real PagerDuty or Opsgenie endpoints. The status handling is provider-independent.
