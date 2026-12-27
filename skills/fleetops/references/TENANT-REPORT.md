# Per-tenant SLA and goodput report

`fleetops tenant-report` writes one page per tenant that a GPU cluster operator can send to that tenant: GPU-hours,
goodput, who lost which GPU-hours, availability against the SLA, the credit owed, and the incidents that hit them.

```bash
fleetops tenant-report --month 2026-11 --tenants tenants.json --out reports/   # reports/<tenant>.md, one per tenant
fleetops tenant-report --days 30 --tenant acme                                  # one tenant, to stdout
fleetops tenant-report --from 2017-11-08T08:00:00Z --to 2017-11-15T08:00:00Z    # no file: one tenant per namespace
fleetops tenant-report --month 2026-11 --tenants tenants.json --json            # the numbers, for a billing system
```

## The tenants file

A JSON array or JSON lines. A `--tokens` file reads as is (its `tenant` scope; `"*"` is skipped). Example:
[docs/examples/tenant-report/tenants.json](../../docs/examples/tenant-report/tenants.json) in the repository.

| Field | Meaning |
|---|---|
| `name` | the tenant's name on its page and file |
| `scope` | `namespaces`, `owners`, `pools`, `clusters`: the same scope as a token's `tenant` ([SERVICE.md](SERVICE.md)) |
| `sla.target` | availability target in percent, such as `99.5` |
| `sla.credits` | tiers `{ "below": 99.5, "percent": 10 }`; the highest percent whose `below` the availability is under applies |
| `pricePerGpuHour` or `bill` | what the credit is a percent of: allocated GPU-hours × price, or the period's bill |
| `currency` | shown with the credit (default `USD`) |

There are no default tiers or prices: without them the page says no credit could be worked out. The example uses the
tiers of AWS's EC2 instance-level SLA (10% below 99.5%, 30% below 99.0%, 100% below 95.0%;
[aws.amazon.com/compute/sla](https://aws.amazon.com/compute/sla/), updated 25 May 2022) as a familiar starting point,
not as a recommendation. Its prices and bill are placeholders: put in your own.

## What each number is

- **Only the tenant's own records.** Each page is computed on the store seen through the tenant's scope, the same filter
  the read API applies to a scoped token. Another tenant's jobs can't add to, or appear on, the page.
- **GPU-hours and goodput** come from [`fleetops goodput`](GOODPUT.md) on that scoped view.
- **Lost GPU-hours** are a failed attempt's lost work plus the restart after it, put on whoever its job record's
  `cause` names: `device` and `infra` are the provider's, `app` the tenant's, anything else (Philly, AcmeTrace) unknown.
- **Availability** is 1 − provider-lost / allocated GPU-hours. Unknown causes are not counted against the provider, so
  the page also gives availability with them counted, and says how many there were. Choose how the agreement treats
  them; the credit uses the provider's known losses only. The report gives availability to six decimals (0.0001 %);
  the target and the credit tiers are compared with the unrounded value, so 99.9451 % misses a 99.95 % target.
  A value under 100 % is never rounded up to it (0.999999 at most in `--json`), and the page rounds down rather than
  up onto a target it missed, so a sliver of provider loss reads 99.999 %, not 100.000 %.
- **Incidents** are the fleet's `incident` records (from `rca detect --diagnose` or `incidents open`) that overlap one
  of the tenant's failed attempts. Only the id, symptom, severity, times and the cause category are shown: a diagnosis
  title names the namespace or nodes behind it, which may be another tenant's.

## Validated

- **Synthetic, by hand** (`tests/tenant-report.test.mjs`): attribution by cause, restarts, credit tiers, price and
  bill, scope isolation (no other tenant's job, owner, node or incident title on a page), the CLI.
- **Real data, Microsoft Philly, 8–15 Nov 2017**: one page per virtual cluster (11), checked against a golden file;
  the tenants' GPU-hours add up to the fleet's 315,422. Philly records no failure cause, so every tenant shows 100%
  availability with the provider's losses unknown, and between 41.33% (11cb48) and 99.12% (7f04ca) if all of them were
  the provider's. Detected fleet incidents land on the virtual clusters whose attempts failed in them.
- **Not validated:** on a real neocloud's job records with causes, or with a tenant reading the page. Not served by the
  API yet: who may read which tenant's page waits for role-based access.
