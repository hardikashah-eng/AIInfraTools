# Per-tenant SLA and goodput report (`fleetops tenant-report`)

Date: 2026-12-21. Backlog item: **AIT-19** (P0, "Per-tenant monthly SLA and goodput report", milestone Mar: 0.9 Neocloud
Fleet Evidence). Status: draft PR.

## Problem

A neocloud or an internal GPU platform team has to tell each tenant, every month, what it got: GPU-hours, how much of
them did useful work, what failed and whose fault it was, whether the SLA was met and what credit is owed. Today that is
a spreadsheet built by hand from several tools. fleetops already has the parts (goodput per job and team, incidents,
tenant scopes for the read API) but no page per tenant that can be forwarded as is.

## Item and goal

The H1 2027 roadmap (`docs/product/ROADMAP-2027H1.md`, week 11) lists "Per-tenant SLA & goodput monthly report
(availability, lost GPU-hours, incidents, credits owed)", done when there is "one report per tenant from the Philly demo
week". It is part of the neocloud offering's "output a buyer can forward". It fits the platform goal: the report reads
job records from any scheduler and any accelerator vendor (it never looks at the chip), so an operator with AMD, Intel
and NVIDIA pools gets one report.

The backlog lists AIT-08 (RBAC) as a dependency. That dependency is about *who may read* a tenant's page over the API.
Computing the page needs only the tenant scopes, which are on `main` (`src/security.mjs`, `src/query/scoped-store.mjs`).
So this PR ships the CLI, which the operator runs, and leaves the API route to follow AIT-08.

## Goals and non-goals

Goals:
- One Markdown page per tenant, and the same numbers as JSON for a billing system.
- Each page built only from records the tenant's scope sees.
- Lost GPU-hours split by who caused them, availability, SLA met or missed, credit owed from the tenant's own terms.
- Fleet incidents that hit the tenant, without leaking other tenants' names.
- A golden-file test on the real Philly week.

Non-goals (this PR):
- An API route or a Studio view (waits for RBAC, AIT-08).
- HTML or PDF output (Markdown forwards and converts; HTML is a follow-up if partners ask).
- Node-level uptime from health or device records (ClusterProof, AIT-35 to AIT-40, measures that).
- Serving availability per tenant from gateway records (gateway records carry no tenant field today).
- A JSON schema entry in `schemas/commands.mjs` (several open PRs edit it; add once they merge).

## Design

```mermaid
flowchart LR
  F[tenants file or --tokens file] --> T[tenants]
  S[(store: placement, job, step, incident)] --> V[scopedStore per tenant]
  T --> V
  V --> G[goodput per tenant]
  G --> A[lost GPU-hours by cause\nprovider / tenant / unknown]
  A --> AV[availability = 1 - provider lost / allocated]
  AV --> C[SLA met? credit tier x price or bill]
  S --> I[fleet incidents overlapping the tenant's failed attempts]
  I --> R[page: id, symptom, severity, cause category only]
  C --> R
  G --> R
  R --> MD[Markdown per tenant / --json]
```

- **Tenants.** `--tenants FILE`: JSON array or lines of `{ name, scope | tenant, sla?, pricePerGpuHour?, bill?,
  currency? }`. A `--tokens` file reads as is (`tenant: "*"` skipped). Without a file, one tenant per namespace with a
  placement in the window, which is what a Philly virtual cluster is.
- **Scoping.** `scopedStore(store, scope)` is the same view the read API gives a scoped token, so the page cannot be
  built from another tenant's records. On Philly, each tenant's GPU-hours equal the unscoped goodput's namespace roll-up,
  and they add up to the fleet's 315,422.
- **Attribution.** For each job's attempts in order: a failed attempt's `lost-work` GPU-hours go to its cause, and the
  next attempt's `restart` GPU-hours go to the same cause. Causes follow the data layer's job `cause`: `device`, `infra`
  → provider; `app` → tenant; anything else → unknown.
- **Availability** = 1 − provider-lost / allocated. The page also states availability with unknown causes counted
  against the provider, and how many failed attempts had no cause.
- **Credits.** Only from the tenants file: tiers `{ below, percent }`, highest applicable percent, of `bill` or of
  allocated GPU-hours × `pricePerGpuHour`. No defaults.
- **Incidents.** Stored `incident` records whose window overlaps the report window and contains the end of at least
  one of the tenant's failed attempts. The page shows id, symptom, severity (`incidents.mjs` rules), times, the top
  hypothesis's cause category, and the count of the tenant's failed attempts in it. Never the title or evidence.

## Alternatives considered

- **Filter one unscoped goodput run by namespace.** Faster (one run instead of N), but it applies its own notion of
  "belongs to the tenant" instead of the API's. Per-tenant runs take about 0.1–0.6 s each on the Philly week; reusing
  the API's scope was worth that.
- **Count unknown causes against the provider by default.** Safer for the tenant, but on data with no causes at all
  (Philly, AcmeTrace) it would turn every application crash into a credit. Showing both numbers and crediting only known
  provider losses is the reversible choice; an agreement-specific rule can be added as a field later.
- **Ship default credit tiers.** Every agreement differs; a default would print money owed that nobody agreed to.
- **Depend on ClusterProof contracts (#223) for SLA terms.** That file format is still in review; the tenants file
  keeps three fields and can later point at a contract.

## Testing

- `fleetops/tests/tenant-report.test.mjs`: hand-made fleet with provider, tenant and unknown failures and a restart;
  credit tiers with price and with bill; an empty window; tenants-file parsing and refusals, including the documented
  example; scope isolation (no other tenant's job, owner, node or incident title on a page).
- Real data: Philly 8–15 Nov 2017, 11 virtual clusters, compared with `fleetops/tests/fixtures/tenant-report/philly-week.md`
  (regenerate with `UPDATE_GOLDEN=1`); with incidents from `detectJobFailures` + `diagnose`, each page names no other
  virtual cluster.
- CLI: `--month`, `--tenants`, `--out`, `--json`, `--tenant`, error messages.

## Risks

- **Philly has no failure causes**, so the real-data check exercises the unknown path only; provider and tenant paths are
  tested on synthetic data. Stated in the docs.
- **The golden file** changes when goodput or the Philly adapter changes. That is intended: a reviewer sees the effect on
  a tenant-facing page.
- **Incident attribution by time overlap** can list a fleet incident for a tenant whose attempt failed for an unrelated
  reason in the same window. The page says "your failed attempts in it", not "caused by".

## Trade-offs and assumptions

- Markdown only, no HTML or PDF: smallest package cost; conversion is easy downstream.
- The CLI, not the API: the operator runs it until RBAC decides who may read which page.
- Unknown causes are not credited (reversible: a later `sla.unknownCause` field).
- No default tiers or prices; the example file's tiers are AWS EC2's instance-level SLA
  (https://aws.amazon.com/compute/sla/, updated 25 May 2022), its prices placeholders.
- No new JSON schema entry this round, to stay clear of open PRs editing `schemas/commands.mjs`.

## Follow-ups

- `GET /api/tenant-report` once AIT-08 lands, readable by the tenant's own token.
- A Studio view and HTML/PDF (with the white-label config, AIT-20).
- Read SLA terms from a ClusterProof contract (AIT-37/38) when it merges.
- Serving availability per tenant when gateway records carry a tenant or pool.
- `schemas/fleetops.tenant-report.schema.json` once the open schema PRs merge.
