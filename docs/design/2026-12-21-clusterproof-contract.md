# ClusterProof contracts: a GPU cluster's promises as a checked file

Date: 2026-12-21. Status: draft. Backlog: **AIT-37** (P1, about 2 days, "Mar: ClusterProof contracts", no
dependencies): "ClusterProof: contract file, SLA terms as YAML with a schema (uptime, throughput, bandwidth,
stragglers)". Roadmap week 11, "Per-tenant SLA & goodput monthly report (availability, lost GPU-hours, incidents,
credits owed)", in the Neocloud Fleet Evidence offering ([ROADMAP-2027H1.md](../product/ROADMAP-2027H1.md)).

## Problem

A neocloud and its tenant agree on uptime, delivered performance and credits in a PDF. When a node is flaky or a
fabric is slow, each side argues from its own numbers: which window, what counts as down, which benchmark, measured
how, which maintenance was announced. The roadmap's per-tenant SLA report (week 11) and its readiness scorecard (week
13) both need the promise itself in a form a program can read, or they can only report numbers without saying whether
a promise was kept. Nothing in the repository describes a promise today: `fleetops availability` holds gateway models
to an SLO given on the command line, and `gpu-health accept` (open PR, AIT-17) judges one node against vendor pass
numbers, not against what a tenant was sold.

## Goal

A versioned contract format that says, without room for a guess, what a provider promised a tenant, with a JSON
Schema, a validator whose errors point at the line to fix, and a plain-English reading of each term, so that later
breach checks (AIT-38/39/40) compare evidence with exactly these terms.

**Verification** (this PR): two example contracts (H100, MI300X) are valid; a file with one error of each kind gets one
precise message each, with its line; explain's text is pinned by golden files. **Validation** (not possible here): a
neocloud ops lead or a tenant's procurement lead writes their real contract in the format and says nothing important
is missing.

## Goals and non-goals

Goals:

- `kind: clusterproof.contract`, `apiVersion: clusterproof.aiinfratools/v0`: the cluster, the period and default
  window, maintenance windows, exclusions, four term types (availability per node and per cluster, throughput,
  bandwidth, stragglers) and a credits schedule.
- Units explicit everywhere: a quantity is a number and a unit; a bare number is an error that says what to write.
- `fleetops contract validate FILE...` and `fleetops contract explain FILE` (also `aiinfra contract …`), text and
  `--json`, exit 1 on an error, `--strict` for warnings; registered for MCP as read-only `run_command`.
- A hand-written JSON Schema (draft 2020-12) in `schemas/`, beside the repo's other input schema
  (`fleetops.query.tree`), and `--json` output schemas for both commands.
- A seam for the breach checks: `normalized`, every threshold in base units, each term naming the evidence its check
  will read.

Non-goals:

- **Breach checks.** Whether a term was met over a window needs the evidence joins (availability from device,
  inventory and incident records; throughput and bandwidth from benchmark and acceptance results; stragglers from step
  records). That is AIT-38/39/40.
- **Money.** Credits are percentages of a basis; prices, currencies and invoices stay in gpu-ledger.
- **Signing.** A signed contract (and who signed) belongs with the signed acceptance certificate work (AIT-18).
- **Time zones other than UTC** and calendars with holidays: v0 refuses them rather than guessing.

## Design

```mermaid
flowchart LR
  F[contract.yaml / .json] --> P{parse}
  P -->|YAML| Y[gpu-health/src/yaml.mjs parseYaml]
  P -->|JSON| J[JSON.parse]
  F --> L[locate.mjs: path → line, duplicate keys]
  Y --> V[contract.mjs validate]
  J --> V
  L --> V
  R[inference-sizer accelerators.js: catalog peaks] --> V
  V -->|errors, warnings with lines| CLI[fleetops contract validate]
  V -->|normalized terms, base units| E[explain]
  E --> CLI2[fleetops contract explain]
  V -. seam .-> B[AIT-38/39/40 breach checks: term + evidence → met / breached]
```

- **Parsing.** fleetops has no YAML dependency at run time; it reads YAML with `gpu-health/src/yaml.mjs` (as custom
  sources do). That parser keeps the last of two equal keys and knows nothing about lines once it is done, so
  `src/clusterproof/locate.mjs` reads the text a second time: it maps every path (`terms[2].target`) to its line and
  lists keys written twice in one map. It follows the same subset and reuses the parser's `stripComment` and
  `keyValue` (now exported). JSON gets the same from a small scanner over text `JSON.parse` already accepted.
- **Validation** (`src/clusterproof/contract.mjs`) walks the parsed object once, section by section, with small typed
  readers (quantity by dimension, text, enum, count, window). Every error is `{ line, path, code, message }`; a missing
  field is reported at the line of its parent. Messages say what to write ("write "99.5 percent""), name the known
  values, and suggest the nearest one for a misspelling (edit distance). Rules a schema cannot say are here: units by
  term (TFLOPS only for dense compute), straggler slowdown in (0, 100) percent, `maxNodes` below the node count,
  windows that fit the period and maintenance that ends, credit tiers that reference real terms, sit at or under the
  target and grow as the miss deepens. A term whose type is unknown still counts as a term id, so the credits that
  name it are not reported a second time.
- **Units** have a dimension and a factor to a base unit (percent → ratio, time → seconds, bandwidth → decimal GB/s as
  nccl-tests reports it, sizes → bytes). `m` is refused as ambiguous.
- **Catalog check.** A dense-TFLOPS promise is compared with the chip's dense peak for the stated precision from
  `inference-sizer/src/accelerators.js`, which cites its spec sheet; above peak is a warning (the catalog can lag), not
  an error.
- **Explain** is a pure function of the normalized contract, with fixed wording and order. A calendar month is 28 to 31
  days, so allowed downtime is given as a range; a share of nodes rounds toward the promise (at least → up, at most →
  down).
- **CLI** dispatches before the store is opened, like `dra` and `disagg`, so it never creates `./fleet-data`.

## Alternatives considered

- **Validate with the JSON Schema alone** (a schema library). That needs a runtime dependency, which the repo rules
  out, and a schema cannot point at lines, see duplicate keys after parsing, or check references and ranges that
  depend on other fields. The schema is still written and tested, for editors and other languages.
- **Terms as a map keyed by id** (`terms: { node-uptime: {...} }`). Duplicate ids would then be duplicate keys, which
  the parsers drop silently; a list with `id` keeps order (explain follows the file) and makes a duplicate an error the
  validator sees even without the locator.
- **Bare numbers with a unit implied by the key** (`targetPercent: 99.5`). Shorter, but the unit is then in a name a
  reader must know, and mixed units (nodes or percent, GB/s or Gb/s) need several keys. Quantities with their unit read
  the same to a person and a program.
- **Reuse `fleetops availability`'s SLO flags.** Those describe one gateway SLO for a report; a contract needs scope,
  measurement, exclusions, maintenance and credits, and must be a file both sides keep.

## Testing

`fleetops/tests/clusterproof.test.mjs` (17 tests):

- both examples valid with no warnings; normalized values in base units; catalog peaks with their source;
- one test per error kind, each changing one line of the H100 example and checking the code, the path, the line and
  the message: missing unit (bare number, string, object), wrong and ambiguous unit, negative and zero values, unknown
  term and field (with suggestions), bad windows (name, order, period length, weekday, time, a one-time window outside
  the period, `over` and `sustained` longer than the window), straggler slowdown and node shares out of range,
  duplicates (term id, YAML key, JSON key, credit tier, exclusion), credit references and ordering, header and
  syntax errors;
- warnings: above peak, unknown chip, no credit, coarse measurement, maintenance over its cap;
- explain against golden files for both examples, and its arithmetic (0.5% of 28 and 31 days; 61% of peak; rounding);
- JSON and YAML give the same normalized contract; the locator on nested lists, block scalars and JSON;
- the JSON Schema accepts both examples and refuses the broken variants (a small validator in the test, no
  dependency), and its unit lists and term types equal the code's;
- the CLI: text and `--json`, exit codes, `--strict`, a flag before the file, explain on an invalid file, usage errors,
  no store created;
- over MCP: both commands are `run_command`, and `--apply` is refused.

`node scripts/schemas.mjs` checks the two `--json` outputs, including validate's output for an invalid file (the
commands list now lets a command declare exit codes that still print JSON).

## Risks

- **v0 may not fit real contracts.** The fields come from the backlog item and common SLA structure, not from a real
  provider's contract. Mitigation: `apiVersion` is versioned, unknown fields are errors (so a v1 field is never
  silently ignored by a v0 reader), and the first design partner's contract is the test.
- **The locator is a second reader of the YAML.** If it and the parser disagree, a line number can be off; values are
  always the parser's. The tests cover the constructs the examples use and the parser's tricky cases (lists at their
  key's column, block scalars, comments).
- **Catalog peaks change** (new SKUs, revised spec sheets). Above-peak is a warning for that reason.

## Follow-ups

- AIT-38/39/40: breach checks per term type against fleetops evidence, reading `normalized` and `TERMS[type].evidence`.
- The week-11 per-tenant SLA report: credits owed per window from the breach checks and `credits`.
- A first real contract from a design partner, then v0 → v1 changes it calls for.
- Signing a contract alongside the acceptance certificate (AIT-18).
