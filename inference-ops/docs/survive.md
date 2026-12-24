# survive: can the fleet carry its peak with a site, zone or provider down?

N+1 is usually checked per pool: one spare replica in case one fails. Hybrid fleets fail in bigger pieces. A data
centre loses a power feed and two rows go with it; a neocloud has an outage; an API provider rate-limits a whole
account; an EU model's only out-of-building option is one cloud region. Whether the rest of the fleet can carry each
model's peak when one of those pieces is gone depends on where every deployment sits, and the answer changes every
time a replica moves. This command checks every failure domain against every model's peak and finds the cheapest
replicas to add so that none falls short.

```bash
aiinfra inference survive --fleet fleet.yaml          # the report
aiinfra inference survive --fleet fleet.yaml --fail   # exit 3 when any model falls short (CI on the fleet config)
```

## The fleet

```yaml
models:
  chat-70b:
    demand_rps: 40                      # peak, at the busiest hour
    deployments:
      - { name: dc1-row-a, site: dc1, zone: dc1/row-a, replicas: 3, rps: 8, cost_per_hour: 6.4 }
      - { name: neocloud, site: neocloud-west, provider: neocloud, replicas: 1, rps: 8, cost_per_hour: 9.96 }
      - { name: api, site: api-provider, provider: api-provider, kind: api, rps: 15 }   # the rate limit
scenarios:                              # failures that take several domains at once
  - { name: dc1 shared power feed, down: [zone:dc1/row-a, zone:dc1/row-b] }
```

`rps` is what one replica carries at the SLO (`aiinfra fleetops serving capacity`, or measured); for an API, the
account's rate limit. List only the deployments a model may use: an EU model lists its EU deployments, so residency
is part of the check. `kind: api` marks a deployment you can't add replicas to.

A listed scenario names each domain as `site:X`, `zone:Y` or `provider:Z`. The kind ends at the first colon; the
rest is the name, colons and all, so a site or zone such as `colo:sjc1` or `aws:us-east-1a` is named in full
(`zone:aws:us-east-1a`).

## Method

Scenarios: everything up, each site down, each zone down, each provider down, and the listed ones; scenarios that take
down the same deployments are merged. Per scenario and model, capacity left is the sum over surviving deployments,
and the shortfall is peak demand minus that.

Repair: while some model falls short in some scenario, take the largest shortfall and add one replica to the
deployment with the lowest cost per req/s among those that survive that scenario; repeat. A model whose every
scalable deployment sits in the failing domain can't be fixed by adding replicas: the report says to add a
deployment in another domain.

## Limits

Capacity is additive and static: it doesn't model the time to scale up after a failure (see the coldstart command)
or traffic shifting between models. Demand is the peak; a failure at 3 a.m. needs less. A provider's rate limit is not
a capacity guarantee during a wider incident, when everyone fails over to it at once.
