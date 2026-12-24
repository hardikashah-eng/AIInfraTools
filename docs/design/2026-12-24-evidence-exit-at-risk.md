# aiinfra inference evidence: an at-risk provider in an exit report is an open finding

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`aiinfra inference exit` gives each provider a verdict (`inference-ops/src/exit.mjs`): ready, ready-with-adds,
at-risk (adds are needed and the slowest takes longer than the provider's notice, so the fleet runs short for the gap)
or not-ready (a model can't be carried without the provider). `exit --fail` exits 3 on not-ready **and** at-risk
(`inference-ops/src/commands/exit.mjs`), and fleetops' findings feed reads at-risk as a warning
(`fleetops/src/query/findings.mjs`, `EXIT_SEV`).

The evidence pack read an exit report with only one of the two (`inference-ops/src/evidence.mjs`, `classify`):

```js
if (k === 'aiinfra.inference.exit') return { kind: 'exit', summary: `${…not-ready…} providers not ready to exit`, findings: …not-ready… };
```

So on main, the example fleet's aws exit (`examples/exit-fleet.yaml`: the adds take 30 days against a 14-day
notice, 16 days short) fails `exit --provider aws --fail` with exit 3, but the same report packed with
`aiinfra inference evidence` reads "0 providers not ready to exit", 0 findings, and the four controls the exit report
supports (ISO/IEC 42001 A.10, SOC 2 CC9.2, NIST AI RMF MANAGE, EU AI Act Art. 15) are "evidence", not "evidence with
findings", in the command's output, `manifest.json` and `SUMMARY.md`. An assessor reading the pack sees a clean
third-party exit plan where the tool's own gate failed.

## Fix

`classify` counts not-ready and at-risk providers as findings and names both in the summary:
"1 providers not ready to exit, 1 at risk". Nothing else changes: the manifest's shape and field types are the
same (no schema covers it), and ready and ready-with-adds stay clean, as they pass `exit --fail`.

`inference-ops/docs/evidence.md` says what counts as a finding for an exit report.

## Tests

`inference-ops/tests/evidence-exit-at-risk.test.mjs` (new): `classify` on an at-risk-only report and on one with every
verdict; and end to end, `exit --provider aws --fail` exits 3 on the example fleet, its `--json` report packed by
`evidence` shows 1 finding and "evidence with findings" for each of the four controls, in `--json` and `SUMMARY.md`.
Both fail on main (0 findings). The existing `evidence.test.mjs` case (one not-ready and one ready provider: 1
finding) is unchanged.

## Trade-offs and assumptions

- At-risk is treated like not-ready for the control status, because `exit --fail` already does; the evidence pack has
  only one level of finding, so the two can't be told apart there. The summary keeps them apart.
- Ready-with-adds is not a finding: the adds are in place within the notice, and `exit --fail` passes it.
- The summary keeps the existing plural ("1 providers") rather than changing that wording in the same fix.
