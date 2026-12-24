# Node admission on large and incomplete data

Date: 2026-12-24. Status: draft PR (bug fix).

## Problem

`fleetops admit check NODE` (and `admit apply`, which runs the same `evaluate` in `fleetops/src/admission.mjs`)
mishandled three kinds of input. Each was reproduced on `main` through the CLI on an on-disk store with five admitted
H100 peers and a candidate that passes every check.

1. **A stack overflow on a few days of burn-in samples.** The burn-in check took the hottest GPU and HBM temperature
   with `Math.max(...loaded.map(…))`, one argument per loaded device sample. Node 22.24.0 throws `RangeError: Maximum
   call stack size exceeded` past about 125,000 arguments (measured in
   [2026-12-21-large-array-spreads.md](2026-12-21-large-array-spreads.md)). The gate looks back `lookbackS` = 3 days, so
   8 GPUs sampled every 15 s and under load the whole time give 138,240 samples: the CLI printed
   `error: Maximum call stack size exceeded` and gave no verdict. That design doc left this line for after PR #257,
   which has since merged. Not every fleet reaches it: at dcgm-exporter's default 30 s collection interval (from
   memory, its `-c 30000` default) the same node has 69,120 samples; a 15 s scrape (the interval in Prometheus's
   sample `prometheus.yml`, from memory), a 10 s one, two sources for the same GPUs, or more GPUs per node do.
2. **NaN reference bandwidth.** The NCCL check compares the node's all-reduce bus bandwidth with the median of its
   admitted peers' results when there are at least three. The node's own results were filtered to numbers; the
   peers' were not. The `check` record allows a result without `value` (`fleetops/src/schema.mjs`: `ok?, value?`), and
   such a record (a hand-written or third-party import; `tools/admit-node.sh` writes `ok: false` instead, which the
   query already skips) counted towards the three. `medianUpper` skips non-numbers, so three or more blank results
   gave `NaN` as the reference, which is not `null`, so neither the "nothing to compare with" branch nor the policy's
   `ncclRef` applied: every node of the SKU failed with `395 GB/s bus bandwidth, NaN% of NaN` and was rejected (exit 3;
   `admit apply` approves a `reject-node` action automatically, a dry run unless `--live`). With two numbers and
   blanks, the median of two stood in for the three the rule asks for.
3. **"max -Infinity°C".** Samples without `tempC` mapped to `-Infinity`, so a burn-in from a source without temperature
   passed with the evidence `7.0 h at ≥ 50% load, max -Infinity°C, no faults`.

The lead given for this change said the NaN gate "may silently pass a bad node". It does not: `bw >= NaN` is false,
so the check failed. The harm is the other way, a false reject of every node.

## Change

- The hottest temperature is `maxOf` (the loop in `fleetops/src/stats.mjs`) over the samples that carry a finite
  reading; with none, the evidence says `no GPU temperature in the samples`. The pass/fail rules are unchanged: a
  sample without a reading neither passes nor fails the limit, as before (`-Infinity > maxTempC` was false).
- The peers' NCCL results are filtered to finite numbers before they are counted, as the node's own already were.

## The NaN gate: fail closed or skip?

Skipping blank results is the safer default here, because the check does not then pass by default: with fewer than
three numeric peer results it falls back to `ncclRef[sku]`, and with no reference the check is `missing`, so the
verdict is `incomplete`, which keeps the node out of service and says what to set
(`set ncclRef.H100 in the policy or admit peers first`). Failing closed would keep rejecting healthy nodes, and
`admit apply` approves `reject-node` without a person, for a data problem on other nodes that the candidate can't fix.

## Tests

`fleetops/tests/admission-incomplete-data.test.mjs` (new; all four fail on `main`):

- 138,240 loaded samples are evaluated (pass), and a GPU at 93°C among them still fails the burn-in;
- five blank peer results: `missing`, `incomplete`, no NaN; with `ncclRef` the policy reference applies; two numbers
  and three blanks use the policy reference; three numbers among blanks give their median, counted as three;
- samples without temperature say so; a GPU at 93°C next to one without a reading still fails;
- the CLI on an on-disk store exits 2 (incomplete) with `missing: ['nccl']`, not 3 (reject).

## Not changed

- The `admit-node.sh` burn-in record path (no device samples) already omits the temperature when it has none.
- `--json` shapes are unchanged; only evidence strings differ.
- Other `Math.max(...)` spreads in `fleetops/src` over small sets (GPUs, peers) are left as they are.
