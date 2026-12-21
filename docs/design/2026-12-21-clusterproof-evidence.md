# ClusterProof evidence bundles: what was measured, in a file nobody can quietly change

Date: 2026-12-21. Status: draft. Backlog: **AIT-35** (P1, about 2 days, "Feb: ClusterProof evidence", depends on
AIT-11): "ClusterProof: hash-chained evidence records in the fleetops store (format v0)". Verification in the backlog:
"Schema tests; a tampered record fails verification". Validation: "A reviewer re-checks one burn-in result from the
evidence bundle alone". Format decision: [the ADR](2026-12-21-clusterproof-evidence-format-adr.md).

## Problem

ClusterProof's later steps (breach checks against a contract, AIT-38/39/40; a signed report, AIT-42) compare evidence
with promises. Today a burn-in result, a diag or an NCCL bandwidth lives in a log on the provider's side and in a
screenshot on the tenant's. Neither can show the other that a value was not edited, that a failed run was not dropped,
or that the raw output behind a number is the one that was produced. Evidence that only one side can check is not
evidence in an SLA dispute.

## Item and goal

AIT-35 puts records "in the fleetops store", which needs the versioned store format of AIT-11 (open PR #221, which
rewrites `store.mjs`). This change is the part that works on `main` alone: the record format v0, the chain, and a
bundle on disk that `fleetops proof add` writes and `fleetops proof verify` checks. The store can hold the same records
later without changing them. It serves the repository's goal, an intelligence platform for enterprises and neoclouds
on mixed hardware: the record names the chip by gpu-health's vendor profiles (NVIDIA, AMD, Intel Gaudi, SambaNova,
AWS Neuron, TPU), and the tests carry NVIDIA, AMD and Gaudi records in one bundle.

## Goals and non-goals

Goals:

- One record format for every kind of check (burn-in, diag, collective, storage, throughput, inventory, availability,
  note) and every vendor, strict: unknown fields and missing units are errors.
- Tamper evidence from the bundle alone: an edited, removed, inserted or reordered record, a changed or missing raw
  file, a cut last line, and (with a head kept elsewhere) records cut from the end.
- A canonical form another language can recompute (RFC 8785 for the values a record allows).
- No new dependency, no network, no store; registered for MCP (`verify` read-only, `add` excluded).

Non-goals:

- **The store.** Records in `fleet-data` and `FROM evidence` in queries wait for AIT-11.
- **Signatures and identity.** The chain proves integrity after the fact, not authorship. A signed head belongs with
  the signed report and certificate work (AIT-18, AIT-42).
- **Producing records automatically.** `gpu-health accept` (AIT-17, open PR #220) and the burn-in job (AIT-36) will
  write them; here a person or a pipeline calls `proof add`.
- **Judging the numbers.** Whether 350 GB/s meets a contract is AIT-38.

## Design

```mermaid
flowchart LR
  T[tool output: dcgmi diag, rvs, hl-smi, nccl-tests, fio] --> A[fleetops proof add]
  F[--from RECORD.json, flags] --> A
  A -->|checkRecord| C{valid?}
  C -->|no| X[refuse, write nothing]
  C -->|yes| R[raw/ by SHA-256]
  C -->|yes| L[gpu-health audit append: seq, prev, hash, lock]
  L --> E[evidence.jsonl]
  E --> V[fleetops proof verify]
  R --> V
  H[head kept elsewhere] -.-> V
  V --> O[records, head, problems with line and code]
  E -. after AIT-11 .-> S[(fleetops store)]
  E -. AIT-38 .-> B[breach checks vs ClusterProof contract]
```

- **Module.** `fleetops/src/clusterproof/evidence.mjs`: `checkRecord` (fields), `addRecord` (copy raw files by
  digest, then append), `verifyBundle` (every check, line by line). The CLI is `fleetops/tools/cmd/proof.mjs`,
  dispatched before the store is opened, so it never creates `./fleet-data`.
- **Chain.** Reuses `append` and `hashOf` from `gpu-health/src/audit.mjs`, the audit log's chain: the same lock, the
  same hash, one implementation. Unlike the audit log, a bundle has no legacy lines: a line without a valid hash is a
  problem.
- **Raw files** are stored by content (`raw/<sha256>`), so the same output cited twice is stored once and a path in a
  record can never point outside the bundle. The record keeps the original file name.
- **Vendor** is checked against `gpu-health/src/vendors.mjs`' profile keys plus `other`, so the list grows when a
  vendor profile is added, with no change here.
- **Append safety.** `add` verifies the bundle first and refuses to extend one that does not verify, so a valid new
  record never sits on top of a broken chain.

## Alternatives considered

- **Signed records (a key per writer) instead of a chain.** Stronger (authorship), but needs key distribution and
  rotation before anyone can write a record. The chain needs nothing and a signature over the head can be added later
  without changing records.
- **A Merkle tree** (log-structured, as Certificate Transparency). Gives short inclusion proofs for one record; a
  bundle is small enough to check whole, and a linear chain matches the audit log readers already know.
- **Records in the store now.** Would collide with PR #221's store rewrite, and a bundle a tenant can carry away is
  needed anyway.
- **Paths to raw files** (`raw/rvs-gst.txt`). Readable, but two files with one name collide and a crafted path can
  escape the directory; digests avoid both.
- **Loose fields** (ignore what is unknown). Easier to extend, but a v0 reader would silently drop a v1 field that
  matters, the same reason the contract format (AIT-37) refuses unknown fields.

## Testing

`fleetops/tests/clusterproof-evidence.test.mjs` (6 tests):

- a pinned golden bundle (H100 DCGM diag, MI300X RVS burn-in on device 2, Gaudi 3 inventory, two-node NCCL) verifies
  with its pinned head; the failed burn-in is re-checked from the record and its raw file alone;
- rebuilding it with `proof add` gives the same bytes; each line is its canonical form; the first `prev` is SHA-256 of
  nothing;
- tampering, one kind at a time, with the expected code and line: an edited value, an edit with a recomputed hash, a
  removed record, two swapped, the end cut (caught only with `--head`), a raw file changed and removed, a cut line, no
  bundle;
- every field rule, including path tricks in artifact names and upper-case digests;
- `add` refuses bad records and tampered bundles and writes nothing; `--from` merges with flags; usage errors;
- the CLI's text and `--json`, exit codes, no store created, and the MCP classes.

`tests/mcp-coverage.test.mjs` reads both commands from the help.

## Risks

- **v0 may miss what a real acceptance report needs** (per-test sub-results, environment, firmware). Mitigation:
  `apiVersion` is versioned; raw output carries what the fields don't; the first design partner's bundle is the test.
- **The chain is only as good as the published head.** Without a head kept elsewhere, cutting records from the end is
  invisible. The docs and the verify output say so and print the head.
- **Shared code with gpu-health's audit log.** A change there changes the format; the golden bytes test fails if it does.

## Trade-offs and assumptions

- Defaulted: ISO 8601 UTC text for `t` (readable in a dispute) rather than the store's epoch seconds; the store
  integration converts.
- Defaulted: units are free text in v0; they will follow the contract's units once AIT-37 merges.
- Defaulted: `add` refuses to extend a bundle that does not verify (no `--force`): safer, and reversible later.
- Defaulted: the user doc is at the repository root (`docs/`), not in `fleetops/docs/`, so the npm package grows only
  by the code; the help says where it is.
- Assumed: a neocloud and a tenant can exchange a directory (tarball, object storage); nothing here uploads it.

## Follow-ups

- Store integration after AIT-11 (#221); `FROM evidence` in fleetops query.
- `gpu-health accept --evidence DIR` after AIT-17 (#220); the burn-in job (AIT-36) writes records.
- Units from the contract (AIT-37, #223); breach checks read records (AIT-38).
- A hand-written JSON Schema in `schemas/`; a signed head with the report (AIT-42).
- After PR #230 merges: nothing to add to `docs/DATA-FLOW.md`, since this change makes no network call.
