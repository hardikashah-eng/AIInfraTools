# Hybrid Path Doctor: two-site pilot plan

**Know where hybrid inference lost time, where it actually ran, and whether changing placement helped.**

This plan is for the AI platform owner who has to explain a missed SLO or a failed spillover to SRE, security,
and FinOps. Start with one high-value decision: **should this workload stay on-prem, spill to the neocloud,
or use a public-cloud pool when local capacity is constrained?** Don't ask the customer to replace its gateway,
scheduler, telemetry backend, or billing system to find out.

## Proposed: the Inference Path Receipt

An **Inference Path Receipt** is the proposed review artifact for both an incident and a placement decision:

- **Observed:** one logical request, mapped attempts and their actual dispatch destinations, client first-content
  timing, queue/engine/delivery evidence, and non-winning work. Distinguish successful, failed, and canceled attempts.
- **Unknown:** missing spans, incomplete proxy windows, opaque provider internals, clock uncertainty, and contradictory
  evidence. Separate confirmed delay from correlated signals; never estimate WAN delay as the remainder of unrelated
  percentiles. First text, first tool delta, and complete tool call are separate observations, not substitutes.
- **Decision:** eligible paths under an explicit, versioned policy; paired baseline and candidate; measured tail
  latency and cost per SLO-meeting request. Mark the result **keep**, **reject**, or **inconclusive**. A receipt is
  evidence for a human decision, not a controller or a compliance certificate.

The initial evidence bundle is local JSON plus a human review sheet. The versioned receipt schema, automatic
evidence joining, and comparative decision report are **proposed**, not shipped. Today the repository ships the
synthetic demo, the diagnosis commands and this validation plan, not the receipt.

| Environment | What the pilot can measure | What must remain unknown unless provided |
|---|---|---|
| On-prem GPU pool | Client, gateway, serving queue/engine, instrumented link, and mapped fabric where available | Uninstrumented switch hops or provider services |
| Neocloud or public-cloud GPU pool you operate | Same request path with the relevant tenant/site and egress-meter evidence | Provider internals and unavailable switch/fabric data |
| Managed model API | Client/gateway, observed destination, retries, completion and available usage/billing | Provider queue, replica, GPU, KV movement and downstream data processing |
| Any mix | Compare only eligible routes with equivalent workload and an explicit coverage report | A fully attributed path across an opaque boundary |

### How it fits the tooling teams already use

[Portkey](https://portkey.ai/docs/product/ai-gateway) and [LiteLLM](https://docs.litellm.ai/docs/observability/opentelemetry_v2)
are gateway and instrumentation inputs. [Datadog](https://docs.datadoghq.com/llm_observability/investigate/metrics/)
already exposes LLM span performance and cost. [DCGM](https://docs.nvidia.com/datacenter/dcgm/latest/reference/command-line-reference/dcgm-exporter.html)
exports device telemetry. [llm-d](https://docs.vllm.ai/en/latest/deployment/integrations/llm-d/) and
[NVIDIA Dynamo](https://developer.nvidia.com/dynamo) include serving, routing, and optimization capabilities.
[AIPerf](https://docs.nvidia.com/dynamo/latest/digest/aiperf-benchmarking) is a source of load-test evidence.
Path Doctor's aim is narrower: combine those signals into a portable, read-only decision record that ties actual
cross-site dispatch, evidence gaps, policy, and independently measured SLO economics together.
This is a differentiated workflow to validate, not a claim that no other vendor can assemble it.

## First deployment: two sites, one workload, one decision

Start with one on-prem (or private-cloud) vLLM pool and one leased or already-available GPU pool, reached through
one pinned LiteLLM gateway configuration. Two separate site networks are required; two containers on loopback
do not qualify. Use identical model revision, serving parameters, GPU type where possible, and deterministic
synthetic inputs. If GPU type differs, report a placement comparison, not a causal estimate of network impact.
Use streaming chat for the first pilot. Test the same deployment pattern on a third provider only after two sites
work. Verify supported versions rather than asserting compatibility with every gateway and backend.

1. **Preflight and baseline.** Run a direct and a proxied stream per site. Verify correlation through retry and
   cancel, actual site mapping, client first content, per-process timing, and independent transfer timing.
   Use payload-disabled LiteLLM OTLP v2. Run `aiinfra hybrid doctor --input trace.json --sites sites.json`, then
   diagnose the export. Retain an explicit coverage manifest and a synthetic baseline with no impairment.
2. **Blind attribution.** In an isolated staging environment and within an approved test window, collect matched
   windows for baseline, engine queue pressure, controlled link degradation, upstream failure/fallback, and deliberately
   missing telemetry. Use impaired and control runs with the same request schedule, promptly remove impairments
   after each window, and unblind ground truth only after diagnosis. Where independent delivery timing is absent,
   expected behavior is unknown, not a WAN verdict.
3. **Compare one change.** Randomize or alternate matched replay windows for local-only and policy-eligible spillover.
   Use the same offered arrivals, prompt/output buckets, cache warmness and cancel rules. Keep unsuccessful
   requests and non-winning attempts in the denominator and cost. For KV-specific claims compare colocate/move/recompute
   as a separate study. Use an independently captured holdout day or run before recommending rollout.
4. **Hand off a decision.** The platform owner reviews latency and recovery; security reviews observed dispatch,
   denied destinations and evidence access; FinOps reconciles the approved rate card and available meters. Changes
   are executed only by the existing approved rollout mechanism, outside Path Doctor. No customer production traffic
   or automatic reconfiguration is needed to run this pilot.

### Proposed pilot gates (agree before collecting results)

| Gate | Pass condition or reason to withhold |
|---|---|
| Dispatch and privacy | Zero observed disallowed dispatches in the candidate. Test a seeded synthetic policy violation separately; it must be detected. Missing attempt destinations are not a pass. Keep payloads, raw credentials, and endpoint names out of the shared receipt. |
| Attribution and coverage | At least 95% of instrumented eligible requests link client, gateway, and actual attempt destination. Correctly separate controlled engine vs. delivery delay in at least 90% of predeclared windows; report ambiguity, false positives, and counts. Withhold attribution if required independent evidence is missing. |
| SLO and cost | Report p95 client first-content, completed requests meeting the agreed latency SLO divided by **all offered logical requests**, and total attributable cost divided by that SLO-meeting count. Count retry compute, egress and serving spend once; distinguish estimated, metered and invoiced amounts. Never report zero cost when evidence or the denominator is missing. |
| Recommend or withhold | As a starting target, require no lower SLO attainment beyond an agreed non-inferiority margin, plus at least 10% better p95 first-content or cost per SLO-meeting request. Use uncertainty from independent paired windows, not individual correlated requests. Require enough windows and a confirming holdout; inconclusive is a valid outcome. |
| Review and rollback | Customer reviewers sign off on versioned policy, completeness and timestamp uncertainty. Run read-only with customer-owned storage, scoped credentials and retention. Verify access and isolation before sharing data. Exercise the customer's rollback in staging before promotion. |

Measure wall-clock time to isolate the cause against the team's existing dashboards on blinded cases. Report it
alongside the SLO/cost decision, as a measurement rather than an assumed saving. The evidence package should
include versions, workload cohorts, scenario labels after unblinding, sample counts and missing-field rates, plus
raw/normalized artifact hashes and a machine-readable scorecard. Keep sensitive inputs in the customer boundary.
No compliance, residency guarantee, support SLA, or vendor certification is implied by this pilot.

## Build order

1. **Demo and preflight:** synthetic demo and LiteLLM preflight. The demo illustrates a failed attempt consuming the
   budget, an explicit policy finding, and an abstention on thin KV evidence.
2. **Receipt v1:** correlate attempts with versioned source provenance, cohort fingerprints, clock uncertainty,
   typed missing reasons, and retention controls. Produce stable Markdown and JSON from the same evidence.
3. **Two-site verifier:** replay matched placement arms, publish a blinded result and held-out scorecard, then
   add real Azure/AWS/GCP and neocloud adapters based on observed pilot gaps, not provider checklists.

**Proof today:** the native LiteLLM adapter was verified with a running local proxy and stand-in providers;
the synthetic loopback SSE lab distinguishes staged engine and relay delay. A real Lambda/vLLM deployment is
documented separately. A live two-site placement outcome, production-grade integrations, and an independent
customer validation are not yet established. See [the diagnosis contract](PATH-DOCTOR.md) and
[measured results](../../docs/RESULTS.md).
