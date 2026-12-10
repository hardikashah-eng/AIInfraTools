# Enterprise economics and GPU reliability (experimental)

Read-only reports, no new scheduler, no automatic quarantine. The existing gpu-ledger, harness-ledger, GPU Health risk and flakiness tools remain authoritative for their own domains.

## Unified FinOps

Generate native reports for the same UTC epoch-second window and mutually exclusive accounting scopes:

    node bin/aiinfra.mjs ledger report --usage usage.jsonl --config ledger.json --from 0 --to 3600 --json > gpu.json
    node bin/aiinfra.mjs harness-ledger report api-only-calls.jsonl --json > api.json

The second command expects a prefiltered API-only export covering precisely the declared window. Do not include self-hosted calls in it. The GPU ledger already charges allocated GPU time, including shared allocation. Use raw totals, not loaded group costs. Capacity inventory must be non-overlapping and account for the same GPU pool. Do not combine overlapping scopes, invoices or duplicate task outcomes. To find where a cloud bill's FOCUS export and an AI gateway's FOCUS export overlap, and to write one allocation that counts the spend once, run `aiinfra ledger focus-reconcile` ([gpu-ledger/docs/FOCUS-RECONCILE.md](../gpu-ledger/docs/FOCUS-RECONCILE.md)).

Create manifest.json next to the exports:

    {
      "from": 0, "to": 3600, "currency": "USD", "disjointScopes": true,
      "scopes": [{
        "id": "engineering-coding", "team": "engineering", "workload": "coding",
        "gpuReport": "gpu.json", "capacityComplete": true,
        "apiReport": "api.json", "apiOnly": true, "apiFrom": 0, "apiTo": 3600,
        "outcomes": {"successes": 90, "failures": 10, "unknown": 0},
        "invoiceUsd": 150
      }]
    }

    node bin/aiinfra.mjs enterprise finops --input manifest.json --out economics.json

GPU seconds convert to GPU-hours. The report includes total accounted cost, GPU/API/unallocated costs, useful/idle/lost GPU-hours, modeled waste upper bound, outcome coverage, cost per successful task (including failed attempt cost), and optional reconciliation within 5% of a same-scope invoice. Reported costs may be partial; coverage flags and warnings indicate this. Incomplete prices, utilization, capacity or outcome coverage withhold affected unit economics. Invoice reconciliation is not validation of savings. The manifest attestations are not independently proven by the tool; actual invoice scope must match, with taxes/discounts/credits/other overhead handled before input. No currency conversion, tax calculation or automatic invoicing. API price-card estimates are not cash spending. Outcomes are deduplicated externally; a successful report or chat and a successful coding task are different units, so interpret scope-level economics first rather than pooled results.

For a matched experiment:

    node bin/aiinfra.mjs enterprise finops --input candidate.json --baseline baseline.json --matched-cohort --slo-passed --out comparison.json

The comparator requires equal duration, scopes, total attempts, complete cost/outcome coverage and no more than 1 percentage point pooled success-rate loss; the flags attest that task cohorts and SLOs were actually matched/validated externally. Each scope must independently satisfy the quality gate and equal attempt count. Mixed outcome units suppress pooled cost-per-success; per-scope comparison remains available. Optional scope budgetUsd adds budget variance; outcomeUnit overrides workload as the unit label. Observed invoice delta is shown only when both invoices reconcile and success counts match; not a causal cash-savings claim. Normalized cost reduction is not realized savings; no statistical confidence is asserted. Never add modeled opportunity totals across overlapping optimization proposals.

## Historical GPU maintenance screening

Use normalized GPU Health samples (JSONL), preferably enriched with physical UUID, site, node, GPU slot, SKU, job and power. Epoch seconds. Example:

    {"t":1700000000,"site":"lab","node":"n1","gpu":"0","uuid":"GPU-abc","sku":"A100","job":"training-1","powerW":250,"tempC":80,"memTempC":90,"eccSbeTotal":120,"eccDbeTotal":0,"memUsedGB":38,"memTotalGB":40}

    node bin/aiinfra.mjs enterprise maintenance --samples samples.jsonl --nccl events.jsonl --now 1700086400 --out maintenance.json

For DCGM text snapshots use a JSON array of entries with t, file, site and node, and optionally vendor. The existing GPU Health exporter adapter converts each snapshot. For historical comparisons, normalized UUID and workload enrichment is recommended. Snapshot mode preserves NVIDIA UUID when labels supply one and reconstructs framebuffer total from used plus free if total is absent. It otherwise falls back to slot identity and cannot infer an absent job. MIG snapshots require separately normalized physical-device samples.

    node bin/aiinfra.mjs enterprise maintenance --snapshots snapshots.json --now 1700086400

NCCL events must be unique incident IDs, not every repeated log line. Example:

    {"id":"incident-42","t":1700000500,"kind":"collective-timeout","site":"lab","node":"n1","gpu":"0","uuid":"GPU-abc","attribution":"device-evidence","evidenceRef":"diagnostic-42"}

A collective timeout alone is not proof of a GPU fault. Correlation requires explicit operator-supplied device evidence (e.g. diagnostics/PCIe/NVLink/XID evidence) and matching identity. Otherwise the event remains unattributed. An observed uncorrectable ECC counter increase is a fault signal, not a definitive replacement decision.

Default screening over completed hourly windows in a 24h history: corrected ECC >=10/hour, thermal delta >=8C vs at least two same-node/SKU/job peers at similar power and memory occupancy, or >=5C rise vs own older load-matched history, persistent in 3 of last 4 windows. Memory occupancy >=95% is workload pressure, not hardware failure. Two distinct device-correlated NCCL incidents in the lookback create a watch signal. Missing, stale and reset counters do not become positive ECC deltas. Device risk is an explainable heuristic rank, not a probability of failure or a time-to-failure model. Thresholds are starting points and configurable via --config (JSON keys hours, maxGapS, minSamples, minHourCoverage, eccPerHour, tempOverPeersC, tempRiseC, memoryFraction, ncclRepeat, persistence). No automated action is taken.

For repeat failure after repair, continue using the existing historical lifecycle report:

    node bin/aiinfra.mjs gpu-health flakiness --state gpu-health-state --days 60 --format html --out flakiness.html

Add --state gpu-health-state to the enterprise maintenance command to include its digest in the same JSON report. Optional --health-config config.json sets the native lifecycle configuration. The lifecycle section preserves native node/slot identity; do not blindly merge replacement hardware across histories. The new report also counts distinct recurrent warning episodes (separated by observed normal readings), and reports coverage per signal. This existing lifecycle report measures repeat exits, bounces, repair durability and cohort failure patterns. The new screening report complements it; it does not label a memory-heavy or hot GPU as proven flaky without historical lifecycle evidence.

## Private qualification plan

1. CPU synthetic fixtures: accounting conservation, price/outcome gaps, duplicate scope rejection, cohort quality gates, ECC reset, thermal peers, ambiguous NCCL, memory-only pressure, stale telemetry.
2. Lambda A100: record DCGM snapshots every minute over 24h; compare idle vs loaded windows. Verify exporter supports counters, and retain unavailable metrics as unavailable. Run the v0.5.2 deployment check and separate validation harness. No intentional thermal stress, ECC injection or hardware changes.
3. Three-node lab: replay synthetic NCCL event fixtures, compare real benign collective runs, label network versus device faults; do not induce destructive device failures.
4. Reconcile the same test window against Lambda invoice data. Compare equal tasks and independent quality/SLO checks; report estimated vs actual cost separately.
5. Longitudinal evaluation: freeze thresholds, hold out devices and time periods, label actual failures and maintenance outcomes, evaluate precision/recall, false alerts per 1,000 GPU-days, and lead time. Until then do not claim calibrated predictive maintenance or production accuracy.

Run CPU tests with node --test tests/enterprise.test.mjs. No GPU or cloud credentials required. Live GPU validation and enterprise adoption remain unverified.
