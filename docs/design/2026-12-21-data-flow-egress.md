# Where data goes: a network-call inventory checked against the code

Date: 2026-12-21 · Status: proposed (draft PR) · Area: security docs, `tests/`, fleetops Ask model fallback

## Problem

Enterprises and sovereign neoclouds run these tools next to private or open-weight models, and their security review
starts with one question: what leaves the machine, and when? The answers were spread out:
- `SECURITY.md` covers dry runs and approvals;
- `aiinfra airgap` writes a cluster-level sheet (images, ports, ClusterRoles, the chart's `egressAllow`);
- comments in each tool describe the rest.

Nothing said, in one place, which code paths open a connection. Nothing would notice a new one either. Without that
page, "no egress" is a claim a reviewer can't check.

## Item and goal

Backlog item **AIT-13**: "Security whitepaper: data flow, no egress, secrets, threat model" (P1, Feb, 0.8
enterprise-ready). Its verification line is "reviewed against the code paths that make network calls". It depends on
AIT-08 (RBAC), which hasn't landed, so the whole whitepaper can't be written yet. The data-flow and egress part
doesn't depend on roles, so it stands alone on `main`. It serves the repo goal of a heterogeneous-hardware inference
intelligence platform that enterprises can run on-prem with data sovereignty: the same page holds for NVIDIA, AMD,
Intel Gaudi and SambaNova fleets, because no call depends on the vendor.

## Goals

- One page, `docs/DATA-FLOW.md`, that answers "where does data go":
  - the short answer;
  - a data-flow diagram;
  - what the fleetops egress allowlist covers and what it doesn't;
  - every network call in the package;
  - the secrets the tools read;
  - a threat model of the data paths.
- A CI test that keeps the page true. It scans the files `npm pack` ships and fails when the table and the code
  disagree: a call missing from the table, a row whose call is gone, a count that changed, a guard or fixed host the
  table names that the file lacks.
- Fix what the review finds, where the fix is small and safe.

## Non-goals

- Roles, sign-in and the security questionnaire (AIT-08, AIT-06/07, AIT-14). The page names them as not covered yet.
- Changing the allowlist's reach beyond the gap found (see Follow-ups).
- A packet capture on a real air-gapped cluster. That is AIT-13's validation step and needs a cluster.
- Images pulled by docker compose or the kubelet. `aiinfra airgap` already covers them.

## Design

- **Which files.** The scan reads what ships: `npm pack --dry-run --json` gives the exact list. Test files and the
  generated skill copies are left out, because the package leaves them out.
- **Kinds of call.** These are matched by text; full-line comments are dropped first:
  - JS, MJS and HTML: `fetch` (a call, `globalThis.fetch`, or a default such as `fetchImpl = fetch`);
    `http(s).request|get`; servers that listen; raw sockets, WebSocket and EventSource;
  - child processes, counting only the names a file imports from `child_process`, so `/re/.exec()` and a local
    `exec()` don't count;
  - Python: urllib, requests, http.client, sockets and subprocess;
  - shell: curl and wget, and git clone, docker pull, helm repo, pip or npm installs.
- **The table.** Its rows sit between `<!-- egress:start -->` and `<!-- egress:end -->` in `docs/DATA-FLOW.md`:
  `| file | kind ×n, … | when | where | what is sent | guard |`. Kinds and counts must match the scan exactly, so a
  new call in a file already listed still needs review.
- **Claims the test checks.** A guard cell that names `checkEgress` or `egressAllowed` must match a file that
  contains it. A `https://host` in the where cell must appear in the file.
- **The gap found.** fleetops' Ask model fallback (`query/llm.mjs`) checked that its endpoint was https or local,
  but not the egress allowlist. The allowlist's own comment says it refuses "any outbound HTTP call fleetops would
  make", and `fleetops serve --help` says `--on-prem` refuses outbound calls. Yet a server started with `--on-prem` and
  `FLEETOPS_LLM_ENDPOINT=https://api.openai.com/v1` would send the store's catalog there. `llmConfig()` now refuses an
  endpoint the allowlist doesn't allow, when the server or command starts. It reads `FLEETOPS_EGRESS_ALLOW` even where
  the other LLM settings come from flags only, because the allowlist only refuses. `egressAllowed()` also accepts
  `[::1]`: Node's `URL` keeps the brackets, so local IPv6 was refused while the LLM check accepted it.

```mermaid
flowchart TD
  P[npm pack --dry-run --json] --> F[packed files]
  F --> S[scan: kinds and counts per file]
  D[docs/DATA-FLOW.md<br/>egress table] --> T[parse rows]
  S --> C{same files,<br/>kinds, counts?}
  T --> C
  T --> G{named guard and<br/>hosts in the file?}
  C -->|no| X[CI fails: update the table<br/>after review]
  G -->|no| X
  C -->|yes| OK[pass]
  G -->|yes| OK
```

## Alternatives

- **An AST parser.** It would be more exact, but it needs a parser dependency, and the repo has none. Text matching
  is enough for a tripwire, and the page says what it can't see.
- **A runtime network sandbox in tests**, such as overriding `fetch`. It catches only paths the tests run; the
  inventory is about every path.
- **A JSON inventory beside the doc.** It would be easier to parse, but reviewers read the Markdown. Two copies drift,
  so the table is the source.
- **A CLI command (`aiinfra egress`)** that prints the inventory. It would add packed bytes, an MCP entry and a schema
  for something a reviewer reads once. That can be a follow-up if partners ask for it.
- **Putting every outbound call behind the allowlist.** That changes how the shadow, send and serving commands work
  when the user typed the destination. It is listed as a follow-up for a decision.

## Testing

- `tests/egress.test.mjs`, in root `npm test`, has three tests:
  - the scanner on look-alikes: `weights: fetch`, `.exec()`, comments, `socket.gethostname()`;
  - the table against the packed files;
  - the named guards and hosts are in their files.

  Removing a row, or changing a count by hand, fails it with a message that names the file and the counts.
- `fleetops/tests/query-ask-llm.test.mjs` has a new test:
  - the allowlist refuses an outside model, both as `--on-prem` (empty list) and as the chart's `*.svc.cluster.local`;
  - it allows a model inside the list, and localhost, 127.0.0.1 and [::1];
  - nothing changes with no allowlist;
  - `fleetops query ask --on-prem` with an outside endpoint exits non-zero with the allowlist message.

  The test fails on `main` without the fix.

## Risks

- **A configuration that worked now fails at start.** An allowlist set together with an outside model endpoint used
  to start and send the catalog. Now the server or command refuses, with a message that says to add the host to the
  list. That combination contradicts the allowlist's promise, so failing at start is the safer reading. It is
  reversible: add the host.
- **Text matching misses some calls.** A call through a variable holding `fetch`, or code built at run time, isn't
  seen. The page says so, and review covers it.
- **`npm pack` in the test.** It takes a few seconds and needs npm; without npm the two inventory tests skip.
  `tests/package.test.mjs` already depends on npm the same way.
- **Upkeep.** Every new network call needs a row. That cost is intended: it is the review step.

## Trade-offs and assumptions

- Counts are exact per file and kind. A second `fetch` in a listed file fails CI. That is noisier than file-level
  rows, but a new call in a known file is exactly what a reviewer wants to see.
- The built `dist/` pages get their own rows, because they ship. The rows name the `src/` file they come from.
- "Fixed public host" means a host written in the code. Hosts the user types (Prometheus, webhooks, model endpoints)
  are described, not listed.
- The fix reads `FLEETOPS_EGRESS_ALLOW` from the environment even for `fleetops query ask`, which otherwise takes
  model settings from flags only. Reading it can only refuse a call, never allow one.
- The threat model covers the data paths that exist today. Roles and sign-in come with AIT-06 to AIT-08.

## Follow-ups

- Decide whether fleetops CLI commands where the user types the destination (`shadow` arms and `--judge`, `send`,
  the serving smoke test) should also honour `--on-prem`. The page lists them as outside the allowlist today.
- An allowlist for gpu-health's webhook and for harness-ledger's Langfuse send, which have none.
- The rest of AIT-13 once AIT-08 lands: roles, the full threat model, the one-page whitepaper.
- AIT-13 validation: a packet capture of `fleetops serve --on-prem` on an air-gapped kind cluster, with the result
  recorded on the page.
- AIT-14: questionnaire answers that link to the rows of this page.
