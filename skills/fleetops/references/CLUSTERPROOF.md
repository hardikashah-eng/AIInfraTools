# ClusterProof contracts

A GPU cluster contract says what a provider promised a tenant: how often each node and the cluster are up, how much
compute and bandwidth the tenant gets, how far a slow node may fall behind, when maintenance may happen, what does not
count, and what the provider pays when it misses. Today that lives in a PDF, and nobody can check it against the
fleet. ClusterProof writes it as a versioned file that a program can read, so the same terms can later be checked
against evidence (the breach checks, backlog AIT-38/39/40, are not built yet).

```bash
fleetops contract validate contract.yaml                 # every error with its line; exit 1 on an error
fleetops contract validate *.yaml --strict --json        # in CI: warnings fail too
fleetops contract explain contract.yaml                  # each term in plain English
aiinfra contract explain contract.yaml --json            # the same through aiinfra; --json adds the terms in base units
```

Try it on the two examples in the repository's [docs/examples/clusterproof/](../../docs/examples/clusterproof/) (not
in the npm package): an H100 neocloud contract (`h100-neocloud.yaml`) and an MI300X inference contract
(`mi300x-neocloud.yaml`). **Every number in them is an example**, chosen to show the format, not a published offer, a
recommendation or a measured value. From the repository root: `node fleetops/tools/fleetops.mjs contract explain
docs/examples/clusterproof/h100-neocloud.yaml`.

The commands read one file each and write nothing. They need no store. Over MCP they are `run_command` with
`fleetops contract validate` or `fleetops contract explain`. The JSON Schema is
[schemas/clusterproof.contract.schema.json](../../schemas/clusterproof.contract.schema.json) (draft 2020-12).

## The file

YAML or JSON. YAML is read with the repository's own YAML subset (`gpu-health/src/yaml.mjs`: maps, lists, scalars,
flow `[..]` and `{..}`, comments, `|` and `>` blocks; no anchors or tags).

```yaml
kind: clusterproof.contract
apiVersion: clusterproof.aiinfratools/v0
metadata:   { name, provider, tenant, signed?, reference?, example?, notes? }
cluster:    { accelerator, nodes, gpusPerNode, interconnect?, sites? }
period:     { start, end, window, timezone? }
maintenance: { notice?, maxPerWindow?, windows: [...] }      # optional
exclusions: [ { cause, note? } ]                             # optional
terms:      [ ... ]                                          # at least one
credits:    { basis, cap?, claimWithin?, schedule: [...] }   # optional (a warning per term without a credit)
```

- **`cluster.accelerator`** is a chip as [inference-sizer/src/accelerators.js](../../inference-sizer/src/accelerators.js)
  names it (`H100`, `MI300X`, …). A chip not in that catalog is accepted with a warning; throughput promises are then
  not compared with a peak.
- **`period`**: `start` and `end` are UTC dates, `end` inclusive. `window` is the default measurement window of every
  term. v0 measures in UTC only.
- **Counts** (`nodes`, `gpusPerNode`, `ranks`) are whole numbers; the key names the unit.

### Quantities: every one has its unit

A quantity is `"99.5 percent"`, `"400 GB/s"`, `"8 GiB"` or `{ value: 99.5, unit: percent }` (an optional `note` is
allowed in the object form). A bare number where a quantity belongs is an error, never a guess.

| Dimension | Units | Base unit in `--json` (`base`) |
|---|---|---|
| share | `percent`, `%` | a ratio, 0–1 |
| time | `s`, `min`, `h`, `d` (and `sec`, `minute(s)`, `hour(s)`, `day(s)`) | seconds |
| compute | `TFLOPS`, `PFLOPS` | TFLOPS |
| serving | `tokens/s`; `samples/s` | the same |
| bandwidth | `GB/s`, `Gb/s`, `GiB/s`, `TB/s` | GB/s, decimal (10⁹ bytes/s), as nccl-tests reports bus bandwidth ([PERFORMANCE.md](https://github.com/NVIDIA/nccl-tests/blob/master/doc/PERFORMANCE.md)) |
| size | `B`, `KB`, `MB`, `GB`, `KiB`, `MiB`, `GiB` | bytes |
| nodes | `nodes`, `node` (or a `percent` of the cluster's nodes) | nodes |

`m` is refused: it reads as minutes, metres or months depending on who writes it. Write `min`.

### Windows

`calendar-day`, `calendar-week` (ISO weeks, from Monday), `calendar-month`, `calendar-quarter`, `rolling-<N>d` or
`rolling-<N>h`. Calendar windows start at UTC midnight; a rolling window ends at the time of the check. A calendar
month is 28 to 31 days, so `explain` gives a target's allowed downtime as a range.

### Terms

Every term has a unique `id`, a `type`, and optionally `description` and `window` (overrides `period.window`).

| Type | Fields (required in bold) | What it promises |
|---|---|---|
| `availability` | **`scope`** (`node` or `cluster`), **`target`** (percent), **`measuredBy`** { **`method`** (`health-check`, `job-probe`, `scheduler-state`, `api-probe`), **`interval`**, `downAfter`, **`definition`** }; with scope `cluster`, **`minHealthyNodes`** (nodes or percent) | each node, or at least N nodes at once, up for the target share of every window |
| `throughput` | **`metric`** (`dense-tflops`, `tokens-per-second`, `samples-per-second`), **`per`** (`gpu`, `node`, `cluster`), **`target`**, **`workload`** { **`name`**, **`reference`**, `model` }, **`sustained`**, `precision` (`fp4`, `fp8`, `bf16`, `fp16`; required for `dense-tflops`), `statistic` (`median`, `mean`, `p10`, `min`; default `median`) | delivered compute on a reference workload both sides can run |
| `bandwidth` | **`kind`** (`allreduce-busbw`, `alltoall-busbw`, `storage-read`, `storage-write`, `network-per-gpu`), **`scope`** (`gpu`, `node`, `cluster`), **`target`**, **`test`**, `messageSize` (required for the two collectives), `ranks`, `statistic` | interconnect or storage bandwidth on a named test |
| `straggler` | **`metric`** (`step-time`, `allreduce-busbw`, `dense-tflops`), **`maxSlowdown`** (percent), **`maxNodes`** (nodes or percent), **`over`**, `baseline` (`median`, the only one in v0), `replaceWithin` | how many nodes may run how much slower than the median, for how long |

A straggler's **slowdown** is `1 − node throughput / median throughput` (for step time, `1 − median time / node
time`), so it lies above 0 and below 100 percent: 100 percent is a node that does nothing. `maxNodes` must leave at
least one node for the median.

`description`, `workload.reference` and `test` are text both sides read: write the exact command or the published
benchmark, so the measurement is not argued about later.

### Maintenance, exclusions and credits

- **`maintenance`**: `notice` (how long before a window it must be announced), `maxPerWindow` (at most this much
  maintenance per measurement window) and `windows`, each with `name`, `every` (`week`, `month` or `once`), `day` (a
  weekday for `week`; 1 to 28 for `month`, a day every month has), `start` (`HH:MM` UTC, or a UTC timestamp for
  `once`) and `duration`.
- **`exclusions`**: what does not count as downtime. `cause` is one of `scheduled-maintenance` (needs a maintenance
  section), `tenant-caused`, `tenant-requested`, `force-majeure`, `third-party-network`, `preview-features` or `other`
  (with a `note`).
- **`credits`**: `basis` (`affected-nodes-fee` or `monthly-fee`), `cap` (percent of the basis per window),
  `claimWithin`, and `schedule`: tiers of `term` (an id), `below` (a value in the unit of that term's target, at or
  under the target) or `breached: true`, and `credit` (percent). A straggler term is met or breached, so its tiers use
  `breached: true`. For one term, a deeper miss may not pay less than a shallower one.

## What validate reports

Errors make the file invalid (exit 1). Each has the line, the path (`terms[2].target`), a code and a message that
says what to write instead:

| Code | For example |
|---|---|
| `missing-unit` | `target: 99.5` → `99.5 has no unit: write "99.5 percent" or { value: 99.5, unit: percent }` |
| `bad-unit` | `350 GBps` (did you mean `GB/s`?), `60 m` (ambiguous), `GB/s` on a `dense-tflops` target |
| `negative`, `out-of-range` | `-600 TFLOPS`; a target above 100 percent; `maxSlowdown: 150 percent`; more healthy nodes than the cluster has |
| `unknown-term`, `unknown-field` | `type: latency`; `replaceWithn` (did you mean `replaceWithin`?) |
| `bad-window` | `window: monthly`; a period that ends before it starts or is shorter than one window; a weekly window of 8 days; `start: "25:00"`; a one-time window outside the period; `over` longer than the window |
| `duplicate-term`, `duplicate-key`, `duplicate-exclusion` | two terms with one id; a key written twice in one map (YAML and JSON parsers keep the last without a word, so the text is read again for this); two credit tiers at the same level |
| `bad-reference`, `bad-value` | a credit tier for a term that does not exist; a tier whose `below` is above the term's target; a deeper miss paying less |
| `missing-field`, `bad-type`, `unsupported-version`, `syntax`, `not-a-contract` | the rest |

Warnings leave the file valid (`--strict` fails on them): `above-peak` (a dense-TFLOPS promise above the chip's
catalog peak, with the spec-sheet source), `unknown-accelerator`, `no-credit` (a term that costs the provider nothing
when missed), `coarse-measurement` (fewer than 10 checks per window) and `maintenance-over-cap` (a window longer than
`maxPerWindow`).

## What explain says

For each term, in a fixed order and wording (`tests/fixtures/clusterproof/*.explain.txt` pin it):

- **availability**: the downtime the target allows per window (99.5% of a calendar month is 3 h 22 min to 3 h 43 min;
  of a rolling 30 days, 3 h 36 min), how it is measured, what "down" means, what is excluded.
- **throughput**: what is promised on which workload, and for `dense-tflops` the share of the chip's catalog peak (600
  TFLOPS BF16 per H100 is 61% of the 989 TFLOPS dense BF16 the catalog takes from NVIDIA's spec sheet).
- **bandwidth**: what is measured, where, at what message size, with which test.
- **straggler**: how many nodes may run how much slower than the median, for how long, and the replacement promise.
  A share of nodes rounds a fraction of a node toward the promise: "at least 90% of 16" is 15 nodes, "at most 10% of
  16" is 1. A share that is a whole number of nodes stays that number: "at least 90% of 10" is 9.
- the credits for each term, then the maintenance windows and the credit cap.

`--json` gives the same lines plus `normalized`: the contract with every threshold in its base unit. That is the seam
for the breach checks: each normalized term carries `evidence`, the record kinds its check will read (availability:
device, inventory, log and incident records; throughput: benchmark and step records; bandwidth: `gpu-health accept`'s
collective results, fabric and benchmark records; stragglers: step and device records).

`--json` output schemas: [fleetops.contract.validate](../../schemas/fleetops.contract.validate.schema.json) (`contracts[]`:
`file`, `valid`, `name`, `apiVersion`, `terms`, `errors[]`, `warnings[]`; `line` is null only for a JSON syntax error
Node reports without a position) and [fleetops.contract.explain](../../schemas/fleetops.contract.explain.schema.json).

## What is and isn't validated

- **Tested on:** the two example contracts and one file with an error of each kind, plus edits of the examples that
  change one line at a time (`tests/clusterproof.test.mjs`). The JSON Schema is checked against the same files by a
  small validator in the test; the units in it are compared with the code's.
- **Not tested on:** a real provider's contract. No provider's SLA has been turned into a ClusterProof file yet, so
  terms a real contract uses may be missing from v0 (for example per-tenant network isolation, or GPU memory errors as
  a term of their own).
- **Not built:** checking a term against the fleet's evidence (AIT-38/39/40). `validate` and `explain` check the
  contract only, never the cluster.
- **Numbers:** the catalog peaks come from `inference-sizer/src/accelerators.js`, which cites each spec sheet; every
  number in the examples is an example.
