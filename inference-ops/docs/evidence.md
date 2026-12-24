# evidence: an evidence pack for the controls an AI system is assessed against

The other commands already produce the evidence an auditor asks for: that a residency policy is enforced before
deploy ([policy](policy.md), [residency](residency.md)), who can call which model ([keys](keys.md)), what runs where
([bom](bom.md)), that sites agree ([drift](drift.md)), that the fleet survives losing a provider ([exit](exit.md),
[survive](survive.md)), that traces are complete and carry no prompt content (`aiinfra hybrid lint`), and who approved
each change (gpu-health's approvals and audit log). This command gathers those reports into one directory that can be
handed over and checked later.

```bash
aiinfra inference evidence --in reports/ --pack evidence-2026-12 --previous evidence-2026-11/manifest.json --sign evidence.key
aiinfra inference evidence --verify evidence-2026-12 --pubkey evidence.pub --previous evidence-2026-11/manifest.json
```

## The pack

```
evidence-2026-12/
  files/001-keys.json …      copies of the reports, numbered in the order found
  manifest.json              each file's SHA-256, size, kind and summary; the control table; the previous pack's root;
                             the root digest (SHA-256 of the manifest's canonical JSON without the root)
  signature.json             with --sign: an Ed25519 signature over the root, and the public key
  SUMMARY.md                 the control table and file list, for a reader
```

A report's kind is read from its own fields (`kind: aiinfra.inference.policy`, SARIF 2.1.0, a residency or drift
report's shape, gpu-health's `actions.json` and `audit.jsonl`). A file it can't classify is still hashed and kept, but
supports no control.

Packs chain: `--previous` records the last pack's root in this one, and `--verify … --previous` checks the link, so a
pack can't be quietly replaced in a series. Sign with an Ed25519 key:

```bash
openssl genpkey -algorithm ed25519 -out evidence.key && openssl pkey -in evidence.key -pubout -out evidence.pub
```

`--verify` rechecks every file's hash, the root, the signature and the chain, and exits 3 on any mismatch. Without
`--pubkey` it checks the signature with the key embedded in the pack, which shows the pack is intact but not who
signed it.

## The control map

Each kind of report maps to control families:

| Report | ISO/IEC 42001 Annex A | SOC 2 | NIST AI RMF | EU AI Act |
| --- | --- | --- | --- | --- |
| policy, SARIF | A.2, A.7 | CC8.1 | GOVERN | Art. 17 |
| residency | A.7, A.10 | | GOVERN | |
| keys | A.9 | CC6.1 | GOVERN | |
| bom | A.4, A.6 | CC7.2 | MEASURE | Art. 15 |
| drift | A.6 | CC7.2 | MEASURE | |
| exit, survive | A.10 (exit) | CC9.2 | MANAGE | Art. 15 |
| trace lint | A.6 | CC7.2 | | Art. 12 |
| Path Doctor report | | CC7.2 | MEASURE | |
| approval queue, audit log | | CC8.1 | MANAGE | Art. 12 (log), Art. 14 |

A control is *evidence* when some report supports it, *evidence with findings* when a supporting report has open
error findings (for an exit report, a provider that is not-ready or at-risk: what `exit --fail` exits 3 on), and *no
evidence* otherwise. Replace or extend the map with `--controls`:

```yaml
controls:
  INTERNAL-AI-07: { framework: Internal, title: "AI-07 Model changes are approved by two people" }
map:
  approval-audit-log: [INTERNAL-AI-07, SOC2-CC8.1]
```

This mapping is a starting point at the level of control families, written from the frameworks' public structure. It
does not certify anything, and whether a report meets a control is for your assessor to decide. Which EU AI Act
articles apply depends on whether a system is high-risk.
