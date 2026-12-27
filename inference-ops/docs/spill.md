# spill: where the overflow of on-prem GPUs should go, and the gateway config for it

A hybrid fleet owns GPUs sized for the usual day and borrows for the peaks. The borrowing has three shapes with
different economics: cloud or neocloud GPUs reserved all the time (cheap per hour, paid when idle), cloud GPUs on
demand (dearer per hour, slow to start, billed for a minimum run), and an API provider by the token (no idle cost, the
highest marginal price). Which mix is cheapest depends on the *shape* of your overflow: steady evening overflow
favours reserved replicas; rare launch-day spikes favour the API. Gateways can express the routing (LiteLLM's
`order` priorities and rpm limits), but nothing tells you which mix to express. This command does, from a demand
series, and writes the LiteLLM model group.

```bash
aiinfra inference spill --demand demand.csv --options spill.yaml --litellm-out litellm-chat.yaml
```

## Inputs

**Demand** (`--demand`): requests per second over time, rows `{ time | t | hour, rps }` in CSV or JSON. A time is an
ISO date, epoch milliseconds, epoch seconds (as Prometheus exports them) or hours. A week of
hourly points is typical; the interval is the median spacing, and costs are scaled to a year. Export it from
Prometheus (`sum(rate(litellm_proxy_total_requests_metric_total{requested_model="chat"}[1h]))`) or from fleetops gateway records.

**Options** (`--options`, YAML or JSON; [examples/spill-options.yaml](../examples/spill-options.yaml)):

| Key | Meaning |
|---|---|
| `group` | the model group name callers use |
| `isl`, `osl` | mean prompt and output tokens per request (for API prices) |
| `headroom` | share of on-prem capacity kept free (default 0.1) |
| `onprem.rps` | on-prem SLO capacity in requests/s: `aiinfra fleetops serving capacity`, or measured |
| `onprem.sites[]` | `name`, `model`, `api_base` of the on-prem endpoints (`share` to split the rpm unevenly) |
| `onprem.replica_rps`, `onprem.replica_cost_per_hour` | one more on-prem replica: what it would carry and its amortized cost |
| `gpus[]` | cloud GPU options: `name`, `rps_per_replica`, `gpus_per_replica`, `price_per_gpu_hour`, `reserved_price_per_gpu_hour`, `startup_min`, `min_hours`, `max_replicas`, `model`, `api_base` |
| `apis[]` | API options: `name`, `in_per_mtok`, `out_per_mtok`, `model`, `api_base`, `api_key` |

## Method

Per interval, overflow = max(0, demand − on-prem capacity × (1 − headroom)).

- *R* reserved replicas serve up to *R* × their capacity and bill every hour at the reserved price.
- On-demand replicas: the count that minimises replica-hours plus the API cost of what they leave. A replica is
  started when its load would cost more at the API than a replica-hour; a started replica serves nothing during
  `startup_min` (the API covers it), over as many intervals as the startup spans, and bills for at least `min_hours`. Once past `min_hours` it keeps running while
  it is still needed, and stops the first interval it is not; starting again costs another startup.
- The API serves the rest at its token prices (the cheapest API for the request shape is used).

Every reserved count from 0 to the peak need is tried, per GPU option, and the strategies are ranked by yearly cost.
With `onprem.replica_rps` and `onprem.replica_cost_per_hour`, it also answers whether one more on-prem replica pays
for itself: the yearly spill cost it removes against its yearly cost.

## The gateway config

`--litellm-out` writes one LiteLLM model group: the on-prem deployments at `order: 1` with `rpm` at their SLO
capacity, the cloud replicas at `order: 2`, the API last, and `router_settings` with `routing_strategy:
usage-based-routing-v2` and `enable_pre_call_checks: true`. Under usage-based routing a deployment over its rpm for
the current minute is skipped and the order filter falls through to the next order, so the rpm limits are the
spillover. The routing strategy matters: with LiteLLM's default (`simple-shuffle`) the rpm limits don't filter, and
every request goes to order 1 however far past its limit (measured with LiteLLM 1.112 by the hybrid lab,
`validation/hybrid-lab/`). Give every deployment of the group an order, as
LiteLLM requires for order-based priority. The API key is referenced as `os.environ/<NAME>_API_KEY`; nothing secret
is written.

The rpm count is kept per proxy process unless the proxy has Redis (`router_settings.redis_host`): with several
gateway replicas and no Redis, divide each limit by the number of replicas.

On-demand replicas still need something to start them: scale the cloud pool on the gateway's overflow (requests
served by `order: 2` and above), for example with KEDA on the LiteLLM Prometheus metrics.

## Limits

Interval averages hide sub-interval bursts: use 5- or 15-minute points where peaks are short. rpm limits are
per-minute counts, not concurrency: for long generations, set them from the measured capacity, not a sizer estimate
alone. Egress and data residency are not priced here (see the residency command).
