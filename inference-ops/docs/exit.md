# exit: could each provider be left, on its notice?

[survive](survive.md) asks whether the fleet carries its peak when a provider is *down* for an afternoon. An exit is
a different question. Suppose a neocloud raises prices, an API vendor changes terms, a regulator asks for the plan,
or the contract simply ends. The provider then goes away for good, after a notice period, and whatever replaces it
has to be in place by then. Financial-sector rules ask for exactly this for critical third-party providers (DORA
Article 28 exit strategies; the EBA outsourcing guidelines). A platform team wants the same answer before it signs a
renewal.

For every provider the fleet uses, this command reports:

- how much of each model's capacity the provider carries, and how concentrated each model is
- how far each model falls short without it
- the cheapest additions that cover the gap, from existing deployments and from alternatives the fleet doesn't use yet
- whether those additions can be in place before the notice runs out

```bash
aiinfra inference exit --fleet fleet.yaml                    # every provider
aiinfra inference exit --fleet fleet.yaml --provider neocloud
aiinfra inference exit --fleet fleet.yaml --fail             # exit 3 when any provider is not-ready or at-risk
```

## The fleet

The survive fleet, plus four things an exit plan needs:

```yaml
providers:
  neocloud: { notice_days: 30 }                 # contractual termination notice
models:
  support-agent-eu:
    demand_rps: 14
    allowed_regions: [eu-*, europe-*]           # alternatives must be in these regions
    deployments:
      - { name: fra-dc, site: fra-dc, replicas: 2, rps: 6, cost_per_hour: 7.0, lead_time_days: 60 }
      - { name: fra-bedrock, provider: aws, kind: api, rps: 4, cost_per_month: 2500 }
    alternatives:                               # not in use yet: what an exit could move to
      - { name: vertex-eu, provider: gcp, kind: api, rps: 6, cost_per_hour: 4.0, lead_time_days: 30, region: europe-west4 }
```

- `lead_time_days`, on a deployment or an alternative: how long it takes to add capacity there. That might be GPU
  procurement on-prem, a neocloud's onboarding, or a new API account with its rate limit raised.
- `alternatives`: deployments a model could use but doesn't yet. An API alternative (`kind: api`) adds its `rps`
  once. Others add replicas.
- `allowed_regions`: the regions a model's data may go to (patterns, as in [residency](residency.md)). An alternative
  outside them, or with no region, is not considered, and the report says so.
- `cost_per_month` on an API deployment: its bill, so the provider's share of spend is counted.

`--notice-days` sets the notice for providers that have none.

## Method

For each provider, every deployment on it is removed. Each model that loses capacity is then repaired the way
`survive` repairs: repeatedly add one unit at the surviving deployment or allowed alternative with the lowest cost per
req/s (ties go to the shorter lead time) until the model carries its peak. Existing API deployments can't be grown,
and an API alternative is added once. Each deployment and alternative is its own add, with its own site, provider and
lead time, even when two share a name; the text report then names such adds by site (`vllm@b`).

| Verdict | Meaning |
| --- | --- |
| `ready` | Nothing to add: the rest of the fleet carries every model's peak |
| `ready-with-adds` | Additions are needed, and the slowest is in place within the notice |
| `at-risk` | Additions are needed, and the slowest takes longer than the notice (the gap in days is reported), or a lead time or the notice is unknown |
| `not-ready` | A model can't be carried without the provider: it is the only path (lock-in, typically a proprietary model behind one API), or the allowed alternatives fall short |

Concentration is each model's capacity share by provider (on-prem counts as `self`), with the
Herfindahl-Hirschman index (0-10000). A model at 10000 runs on one provider.

`--json` prints the report (`kind: aiinfra.inference.exit`), which [evidence](evidence.md) packs.

## Limits

Capacity is requests per second at the SLO, as in survive: an alternative's `rps` should come from a benchmark or the
provider's committed rate limit. A replacement for a proprietary model is a different model. Listing one as an
alternative says the switch is acceptable, which is a product decision this can't make. Lead times are what you
enter. Data migration, re-evaluation of answers on the new model, and contract steps are not modelled.
