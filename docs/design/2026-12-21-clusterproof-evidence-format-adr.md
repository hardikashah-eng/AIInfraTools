# ADR: ClusterProof evidence format v0 (a hash chain over canonical JSON lines)

Date: 2026-12-21. Status: proposed. Context: [the design](2026-12-21-clusterproof-evidence.md).

## Decision

An evidence bundle is `evidence.jsonl` plus `raw/<sha256>`. Each line is one record in canonical JSON (keys sorted, no
whitespace; RFC 8785 for the values allowed), chained as gpu-health's audit log is: `hash = SHA-256(prev + "\n" +
canonical record without hash)`, `prev` of the first record = SHA-256 of nothing, `seq` from 1. Records carry
`apiVersion: clusterproof.aiinfratools/v0`; unknown fields are errors.

## Why this is hard to reverse

Bundles leave the repository: a provider hands one to a tenant, an auditor keeps it, a head is pasted into a ticket.
Once that happens, a v0 reader has to verify them for as long as they matter, so the hashing and the canonical form
cannot change under v0.

## Consequences

- Any change to hashing, canonical form or required fields is a new `apiVersion`, and readers keep v0 verification.
- Reusing the audit log's chain means one implementation to review; a change to `gpu-health/src/audit.mjs`' hashing
  would break both, and the pinned golden bundle test catches it.
- Authorship is not covered; a signature over the head is additive and does not change records.

## Alternatives

Per-record signatures, a Merkle log, and paths instead of digests for raw files; see the design's alternatives.
