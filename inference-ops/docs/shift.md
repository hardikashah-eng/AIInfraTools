# shift: run deferrable inference where and when GPU-hours are cheapest and cleanest

A lot of inference doesn't need an answer now: nightly evals, batch classification, embedding backfills, synthetic
data generation, offline agent runs. It usually runs as soon as it is submitted, on whatever capacity is nearest.
A hybrid fleet has better options: on-prem GPUs that sit idle at night (their marginal cost is the power), a
neocloud on a grid that is clean at midday, a region with faster GPUs. Prices, free capacity and grid carbon change
by the hour and by the site. This command schedules each job inside its window, on the sites it is allowed, to
minimise cost, emissions, or cost with a carbon price, and compares that with running everything at once.

```bash
aiinfra inference shift --slots slots.csv --jobs jobs.csv --objective blend --carbon-price 100 --schedule-out schedule.csv
```

## Inputs

**Slots** (`--slots`): per site and hour, `site, hour, free_gpus, price_per_gpu_hour, carbon_g_per_kwh`, and optionally
`pue` (default 1.2) and `speed` (work per GPU-hour relative to the GPU the jobs are measured on; a B200 against an
H100 is about 2). Free GPUs on-prem come from the GPU ledger or `fleetops` (idle capacity by hour); the price of an
idle on-prem GPU-hour is its power at your tariff, since the hardware is paid for either way. Carbon intensity per
region and hour comes from the grid operator or a carbon-data service (Electricity Maps, WattTime), as a forecast for
the days ahead.

**Jobs** (`--jobs`): `name, gpu_hours, release, deadline` in the slots' hours, and optionally `max_gpus` (how wide it
can run) and `sites` (allowed site patterns, `|`-separated, or a list in a JSON or YAML jobs file such as
`["dc1", "neocloud-*"]`: data residency). An empty list is an error, not a job that runs nowhere.

In a CSV, a blank cell in an optional column takes its default, as a left-out column does (no `max_gpus`: no cap;
no `sites`: every site). A blank required cell is an error.

## Method

A slot's cost per unit of work: $ = price / speed; kgCO2e = GPU kW × PUE × grid g/kWh / 1000 / speed; blend = $ +
carbon price × kgCO2e / 1000. Jobs are scheduled least slack first (capacity in their window minus their work); each
takes its cheapest slots by the objective, up to its width and the slot's free GPUs, until its work is done. The
baseline runs every job from its release, at the first allowed site in the slots file, as wide as allowed.

This is a greedy heuristic: the exact optimum is a min-cost flow, and greedy can miss it when jobs compete for the
same cheap hours. It reports work it could not fit before a deadline instead of running late silently.

## Reading the result

Per job: where and when it runs, its cost and emissions, and the change against running now. In total: the cost and
emissions both ways. With `blend`, cheap on-prem hours on a dirty grid can win over a clean cloud: the result says so,
and `--objective carbon` shows the emissions-first schedule and what it costs. `--schedule-out` writes the hourly plan
(job, site, hour, GPUs) for a batch scheduler (Kueue, Slurm, Ray) to follow. It is RFC 4180 CSV: a job or site name
with a comma, a double quote or a line break is quoted, so `"evals, nightly"` stays one cell.

## Limits

GPU power is a flat `--gpu-kw` per GPU; inference that is memory-bound draws less (`aiinfra fleetops power fit`
measures it). Data movement between sites is not priced: a job whose inputs are large and in one place should be
limited to the sites near them with `sites`. Hourly slots don't model preemption or start-up time.
