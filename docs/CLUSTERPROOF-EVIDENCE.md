# ClusterProof evidence bundles

Date: 2026-12-21 · Backlog AIT-35 (Feb: ClusterProof evidence), the part that works without the store · Format v0 ·
Code: [`fleetops/src/clusterproof/evidence.mjs`](../fleetops/src/clusterproof/evidence.mjs) · Design:
[docs/design/2026-12-21-clusterproof-evidence.md](design/2026-12-21-clusterproof-evidence.md)

A neocloud and its tenant argue about a slow node or a failed burn-in with numbers from two databases. An evidence
bundle is one file of measurements that either side, or an auditor, can check without trusting the other: each record
names the cluster, the node and device, the chip's vendor and model, the tool and its version, the verdict and the
measured values, and carries the tool's raw output by its SHA-256. Every record is chained to the one before it, so a
changed value, a dropped failure or a swapped raw file is found by `fleetops proof verify` from the bundle alone.

It works the same on every vendor's hardware: `subject.vendor` is one of gpu-health's vendor profiles (`nvidia`,
`amd`, `gaudi`, `sambanova`, `neuron`, `tpu`) or `other`, so a record joins the device records of the same chip.

## What is validated

- **Tested on synthetic data only.** The tests build a bundle with an H100 DCGM diag, an MI300X RVS burn-in on one
  device, a Gaudi 3 inventory and a two-node NCCL run (synthetic outputs written for the tests,
  [`fleetops/tests/fixtures/clusterproof-evidence`](../fleetops/tests/fixtures/clusterproof-evidence/README.md)), pin
  its bytes and head hash, and check that each kind of tampering is found with its line.
- **Not yet done:** no bundle from a real cluster; no reviewer has re-checked a result from a bundle; nothing writes
  records automatically yet (the node acceptance run, AIT-17, is the first candidate once it merges).

## Use

```bash
fleetops proof add ./neo-east --type burn-in --cluster neo-east --node mi300x-01 --device 2 --vendor amd --sku MI300X \
  --tool rvs --tool-version 6.3.0 --command 'rvs -c gst_single.conf' --verdict fail \
  --measure gflops=81000:GFLOPS --raw rvs-gst.txt --by ops@neo-east
fleetops proof add ./neo-east --type collective --cluster neo-east --nodes h100-01,h100-02 --vendor nvidia --sku H100 \
  --tool nccl-tests --verdict pass --measure busbw=350:GB/s --raw all_reduce_perf.txt
fleetops proof verify ./neo-east                    # records, then: ok … head <sha256>
fleetops proof verify ./neo-east --head <sha256>    # also proves nothing was cut from the end since that head
```

- `add` takes the record from flags, from `--from RECORD.json` (a pipeline writes the body; flags fill or override
  it), or both. Raw files are copied to `raw/<sha256>`. It refuses a record with a problem, and refuses to append to a
  bundle that does not verify. `--t` defaults to now.
- `verify` prints one line per record and the head; `--json` gives the same as an object. Exit 1 on any problem.
- Over MCP, `fleetops proof verify` is reachable through `run_command`; `add` is not (it writes a record others rely on).

## Format v0

A bundle is a directory: `evidence.jsonl`, one record per line, and `raw/`, the files records cite, named by SHA-256.

| Field | Required | What |
| --- | --- | --- |
| `apiVersion`, `kind` | yes | `clusterproof.aiinfratools/v0`, `clusterproof.evidence` |
| `seq`, `prev`, `hash` | yes | written by `add`: position from 1; the previous record's hash (SHA-256 of nothing for the first); the hash below |
| `t` | yes | when it was measured: ISO 8601 UTC, `2026-12-20T12:00:00Z` |
| `type` | yes | `burn-in`, `diag`, `collective`, `storage`, `throughput`, `inventory`, `availability`, `note` |
| `verdict` | yes | `pass`, `fail` or `info` |
| `subject` | yes | `cluster`; `node` (required for burn-in, diag, inventory) or `nodes` (two or more); `device` (needs `node`); `vendor`; `sku` |
| `tool` | yes, but for `note` | `name`; `version`; `command` |
| `measurements` | no | name → `{ "value": number, "unit": text }` |
| `artifacts` | no | `[{ "name", "sha256", "bytes" }]`, each file at `raw/<sha256>` |
| `by` | no | who recorded it |

Unknown fields are errors, so a v0 reader never skips a field a later version adds.

**The chain** is the one gpu-health's audit log uses: `hash = SHA-256(prev + "\n" + canonical JSON of the record
without hash)`. Canonical JSON sorts keys and writes no whitespace; for the values a record allows (text, finite
numbers, true/false, lists and objects) it is the JSON Canonicalization Scheme, [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785.html)
sections 3.2.1, 3.2.2.3 and 3.2.3, so another language can recompute it. Each line is written in that canonical form.

**What verify finds**, each with its line and a code: a line that is not JSON (`not-json`), a field problem
(`field`), an edited record (`hash`), a record changed, inserted or removed before another (`prev`), records removed
or reordered (`seq`), a raw file changed, missing or of the wrong size (`artifact-changed`, `artifact-missing`,
`artifact-size`), a last line cut mid-write (`cut`), and with `--head`, records cut from the end (`head`).

**What it does not prove.** The chain shows a bundle was not changed after the fact; it does not show who wrote it or
that the measurement was honest. Publish or hand over the head (in a ticket, an email, the tenant's portal) so a later
bundle can be checked against it. Signing the head with a key is a follow-up.

## Follow-ups

- Records in the fleetops store after the versioned store format (AIT-11) merges, and `fleetops proof export`.
- Write records from `gpu-health accept` (AIT-17), and the burn-in job (AIT-36).
- Measurement units shared with the ClusterProof contract (AIT-37), so the breach checks (AIT-38) compare like with like.
- A hand-written JSON Schema for the record in `schemas/`, and a signed head (AIT-42).
