# AIInfraTools as a product: 26-week roadmap (Dec 21, 2026 – Jun 19, 2027)

Status: **DRAFT, waiting for Hardik's approval.** Reviewed every Saturday; the change log is at the bottom.

## 1. Where the product is today (Dec 15, 2026)

| Signal | Value | What it means |
| --- | --- | --- |
| Age of the repository | 7 days (first commit Dec 8) | Everything is new; nothing has been used by an outside team yet |
| Code | ~170k lines, 7 tools, ~20 top-level commands, MCP server, Studio, Helm, Terraform | Wider than most commercial products at their Series A |
| Adoption | 1 star, 0 forks, 0 external issues | **No one outside the team has used it yet** |
| Validation | Strong on public data (InferenceX, MLPerf, Philly, TraceLab, SWE-bench) | A real credibility asset; no real customer fleet yet |
| Shipping pace | 3+ automated feature PRs a day | Features are piling up faster than anyone can check or adopt them |

**Diagnosis.** The product's risk isn't missing features; it's *too many, too unfocused, unproven on a real fleet*.
A neocloud ops lead or an enterprise platform team will ask three questions in their first 10 minutes:
1. *What one problem does this solve for me better than what I already have?*
2. *Can I trust it in my environment?* (SSO, RBAC, air-gap, signed releases, SBOM, upgrades, support)
3. *Who else runs it?*

Today the README answers (1) with 7 tools, and doesn't answer (2) or (3). The roadmap fixes those three, in that order.

## 2. Competitive landscape

| Category | Players | Their strength | Their gap = our opening |
| --- | --- | --- | --- |
| Vendor fleet telemetry | NVIDIA Fleet Intelligence (open-source agent, NGC cloud, May 2026), NVSentinel, DCGM, Mission Control | Free, deep, endorsed by Lambda and others | **NVIDIA-only**, NVIDIA-hosted, observes but doesn't decide; no AMD/Intel/Gaudi/Trainium, no cost or tenant view |
| Commercial observability | Datadog GPU Monitoring (GA Apr 2026, vLLM/Dynamo inference view), Grafana Cloud AI Observability, New Relic | Polished, already bought by enterprises | Per-host SaaS pricing that hurts at GPU-fleet scale; data leaves the site (a no-go for sovereign/neoclouds); they show the problem but don't size, simulate or plan a fix |
| GPU cost / FinOps | Vantage (neocloud K8s GPU cost), Cast.ai AI Enabler, OpenCost, Kubecost | Cost allocation | Cost without goodput, health or SLA context; no "cost per useful token" across API vs self-hosted |
| Scheduling / platform | Run:ai → KAI Scheduler, Rafay, Mirantis, Red Hat OpenShift AI, Saturn Cloud (DSX OS) | Own the control plane | Heavy platform swap; we should plug into them, not compete |
| Serving stacks | llm-d 1.0, KServe, NVIDIA Dynamo, Buoyant Kinference (open hybrid vLLM control plane), GKE Inference Gateway | Run the traffic | They route; they don't explain cost, placement trade-offs or failures across sites and vendors |
| Neocloud ratings | SemiAnalysis ClusterMAX 3.0 | Defines what "good neocloud" means (health checks, observability, goodput, reliability) | Neoclouds need tooling to *prove* they meet it, to themselves and to their tenants |

**Positioning to own:** *the vendor-neutral, self-hosted evidence and decision layer for GPU fleets.* We don't
collect metrics better than DCGM or draw dashboards better than Grafana. We read what is already there, across
vendors and sites, and answer: **what should change, what it saves, and the evidence that proves it.** Three things
no single competitor combines: heterogeneous hardware, self-hosted/air-gapped, and plan → simulate → approve → verify.

## 3. Two offerings instead of seven tools

| | **A. Neocloud Fleet Evidence** | **B. Hybrid Inference Review** |
| --- | --- | --- |
| Buyer | Neocloud / GPU-cloud ops and SRE leads (tier 2–4 neoclouds, sovereign clouds, GPU resellers) | Enterprise platform / AI infra teams running on-prem + neocloud + API |
| Job to be done | Accept new nodes fast, keep goodput high, show each tenant its SLA, health and usage, score well on ClusterMAX-style criteria | Decide what runs where (on-prem vs neocloud vs API), at what cost per token, within residency policy, and prove it |
| Built from | gpu-health, fleetops (health, goodput, incidents, admission), gpu-ledger (chargeback), Studio | inference-sizer, fleetscope, inference-ops (placement, residency, governance), hybrid-tracing / Path Doctor, harness-ledger |
| Output a buyer can forward | Per-tenant monthly SLA & goodput report; node acceptance certificate; fleet readiness score | Two-week pilot report: placement plan, cost per token per site, residency findings, savings with evidence |
| Must-have to get in the door | Multi-tenant views, AMD + NVIDIA parity, white-label report, Helm on their K8s/Slurm, no data egress | SSO/OIDC, RBAC, air-gap, signed releases + SBOM, Datadog/Grafana exports, security questionnaire answers |

Everything else stays in the repo but leaves the front page.

## 4. What has to happen (themes)

1. **Focus**: one README story, two offerings, persona landing pages, a feature freeze on breadth.
2. **Trust**: OIDC/SSO, RBAC on top of today's token roles, signed images and binaries (cosign), SBOM, SLSA provenance, versioned upgrades and migrations, a security whitepaper, support policy.
3. **Neocloud wedge**: node acceptance/burn-in, per-tenant SLA/goodput reports, white-label, AMD MI3xx parity, Slurm parity, a readiness scorecard.
4. **Hybrid wedge**: a pilot kit, placement decision report, residency + cost per token per site, Datadog/Grafana/OTel export so it sits beside what they already bought.
5. **Proof**: 2–3 design partners, a real-fleet validation entry in RESULTS.md, a case study, benchmarks people can rerun.
6. **Go-to-market**: open-core line (what stays Apache-2.0, what is a paid/supported edition), pricing hypothesis, partner channel (neocloud marketplaces, Rafay/Mirantis/Red Hat catalogs).

## 5. 26 weekly chunks

Rules for every chunk: **one week, at most 2 small PRs, one clear "done when"**. Items marked 👤 are yours (calls,
decisions, outreach) and cost no credits. Weeks 1–2 cover the holidays and are deliberately light.

### Phase 0: Focus (weeks 1–3)
| Wk | Dates | Chunk | Done when |
| --- | --- | --- | --- |
| 1 | Dec 21–27 | Positioning: rewrite README top half around the two offerings; move the 7-tool table lower | README's first screen names one buyer, one problem, one command |
| 2 | Dec 28–Jan 3 | Persona landing pages `docs/neocloud.md` and `docs/hybrid.md`, each with a 10-minute path on demo data | Each page goes from nothing to a forwardable report in ≤10 minutes |
| 3 | Jan 4–10 | 👤 Pick 10 design-partner targets (5 neocloud, 5 hybrid). Repo: "pilot" issue template + `SUPPORT.md` | Outreach list and a pilot intake form exist |

### Phase 1: Trust and packaging (weeks 4–9)
| Wk | Dates | Chunk | Done when |
| --- | --- | --- | --- |
| 4 | Jan 11–17 | OIDC login for `fleetops serve` and Studio (map IdP groups to existing roles and tenant scopes) | Login via a test OIDC provider in CI; tokens still work |
| 5 | Jan 18–24 | RBAC: viewer / operator / approver / admin; approvals require the approver role | Tests prove an operator can't approve and a tenant can't see another tenant |
| 6 | Jan 25–31 | Supply chain: cosign-signed images and binaries, CycloneDX SBOM per release, SLSA provenance | `verify` instructions in BINARIES.md pass in CI |
| 7 | Feb 1–7 | Upgrades: versioned store schema, `aiinfra upgrade --plan`, Helm upgrade test from previous minor | CI upgrades N-1 → N with data intact |
| 8 | Feb 8–14 | Security pack: `docs/SECURITY-WHITEPAPER.md` (data flow, egress = none, secrets, threat model) + filled standard questionnaire answers | A security reviewer can answer "where does data go" from one page |
| 9 | Feb 15–21 | Release 0.8 "enterprise-ready" + 👤 first 3 partner calls | Tagged release; calls booked |

### Phase 2: Neocloud Fleet Evidence (weeks 10–15)
| Wk | Dates | Chunk | Done when |
| --- | --- | --- | --- |
| 10 | Feb 22–28 | Node acceptance: one `aiinfra accept` run (burn-in, DCGM/ROCm diag, NCCL/RCCL, fabric) → signed certificate | Certificate JSON + PDF on demo data for NVIDIA and AMD |
| 11 | Mar 1–7 | Per-tenant SLA & goodput monthly report (availability, lost GPU-hours, incidents, credits owed) | One report per tenant from the Philly demo week |
| 12 | Mar 8–14 | White-label: logo, colors and name in Studio and reports via one config file | Report renders with a neocloud's brand |
| 13 | Mar 15–21 | Fleet readiness scorecard mapped to public neocloud criteria (health checks, observability, goodput, Slurm/K8s) | `aiinfra scorecard` with evidence links per item |
| 14 | Mar 22–28 | AMD parity audit: every neocloud feature checked on MI300X/MI355X fixtures; gaps fixed or listed | Parity table in docs, no silent NVIDIA-only paths |
| 15 | Mar 29–Apr 4 | Release 0.9 + neocloud pilot kit (Helm values, runbook, success criteria) + 👤 first neocloud pilot started | A partner has it installed |

### Phase 3: Hybrid Inference Review (weeks 16–21)
| Wk | Dates | Chunk | Done when |
| --- | --- | --- | --- |
| 16 | Apr 5–11 | `aiinfra review` pilot report: placement plan, cost per token per site (on-prem / neocloud / API), residency findings | One HTML/PDF report from demo data |
| 17 | Apr 12–18 | Export to what they already run: Grafana dashboards bundle, Datadog custom-metrics export, OTel metrics out | Findings appear in Grafana and in a Datadog payload fixture |
| 18 | Apr 19–25 | Burst/spill policy simulator in Studio: "if on-prem is full, what spills, at what cost and latency" | One what-if with before/after cost and p95 |
| 19 | Apr 26–May 2 | Governance: residency + model allow-list checks produce audit-ready evidence (maps to existing evidence packs) | Evidence pack for one pilot scenario |
| 20 | May 3–9 | Pilot kit for enterprises (2-week plan, data checklist, success metrics) + 👤 first hybrid pilot started | A partner has shared data or installed it |
| 21 | May 10–16 | Fix week: top issues from both pilots | Pilot blockers closed |

### Phase 4: Proof and go-to-market (weeks 22–26)
| Wk | Dates | Chunk | Done when |
| --- | --- | --- | --- |
| 22 | May 17–23 | Real-fleet validation entry in RESULTS.md from a pilot (anonymized) | First "checked on a customer fleet" row |
| 23 | May 24–30 | 👤 Open-core decision: what stays Apache-2.0, what becomes a supported/paid edition; pricing hypothesis | One-page decision written |
| 24 | May 31–Jun 6 | Case study + 3-minute demo video for each offering | Published in docs |
| 25 | Jun 7–13 | Distribution: listings in neocloud/K8s catalogs (Artifact Hub Helm chart, Grafana plugin), 👤 talk/CFP submission | Chart on Artifact Hub |
| 26 | Jun 14–19 | Release 1.0 + review of the six months; plan H2 | 1.0 tagged; H2 draft |

## 6. What to stop or slow down

- **Pause the "Daily AIInfraTools differentiation" scheduled task** (Opus, ~35 minutes a day, 3 PRs a day). It is
  the biggest credit cost and it adds breadth this roadmap says to freeze. Its industry scan is already covered by the
  Sunday "competitor watch".
- New tools or new integrations only when a design partner asks or a weekly review finds a clear competitive threat.

## 7. Credit budget (how this plan stays inside your allowance)

I can't see your remaining credits, so the plan caps work by design:

| Run | When | Budget |
| --- | --- | --- |
| Weekly review + next week's proposal | Saturday | 1 run; reads the repo, the Sunday competitor-watch output and this file; ≤5 web searches; no code |
| Build runs | Mon, Tue, Wed, Thu (only after approval) | 1 run per day; **only the approved week's chunk**; ≤1 PR per run, drafts only; no web search; stop the day's run once its slice is done or if tests fail twice |
| Friday | none | Buffer: nothing runs |

That is at most 5 runs a week, against today's 7 daily-differentiation runs (21 PRs a week). If you tell me a
number (for example "4 build runs a week"), I'll cap to it.

## 8. Change log

| Date | Change | Why |
| --- | --- | --- |
| 2026-12-15 | First draft | Product review and competitive scan |
| 2026-12-15 | Paused the "Daily AIInfraTools differentiation" scheduled task | Approved by Hardik: save credits, freeze breadth |
