# Intelligence Studio, first step: the shell, with Home, Fleet map and Investigate

Date: 2026-12-12 · Status: proposed (draft PR) · Area: `fleetops/src/studio/`, `fleetops/build-studio.mjs`, the Pages site

## Problem

AIInfraTools has many strong tools: the Sizer, FleetScope, Path Doctor, Infrascry, gpu-health, the ledgers and
inference-ops. A reviewer, an SRE lead or a buyer still has to know which tool answers which question. There is no
single page that says what needs a person in this fleet, where it is, and why we think so. The roadmap's Month 1 calls
for "a Studio shell with Home, Fleet map and Investigate (built on Infrascry), plus demo mode on the Pages site". The
owner asked for an app-like Studio that ties the tools together and makes reviewing and deciding easy.

## Goal served and the competitive gap

- Datadog GPU Monitoring's fleet view takes inventory and shows utilization, idle cost and health, with monitors and
  remediation steps. Every GPU reference is NVIDIA, and it is a hosted SaaS product.
  https://docs.datadoghq.com/gpu_monitoring/fleet/
- NVIDIA Mission Control covers scheduling, orchestration, monitoring and recovery for GB200/GB300 NVL72, DGX,
  Blackwell and Rubin. It is NVIDIA hardware only, and a modular platform rather than one review surface.
  https://www.nvidia.com/en-us/data-center/mission-control/

The gap this fills: a vendor-neutral, self-hostable review surface where every claim links to a query you can rerun,
and that works offline. It runs on the same read-only query layer agents use, so a person and an agent see the same
evidence.

## Goals

- **Home.** Six tiles: findings that need a person, GPU hard faults, pools over the TTFT target, gateway spend, failed
  jobs, and accelerators seen. Then up to eight top actions: each finding's own action first, then facts without a
  finding (a faulting node, a pool over TTFT). Each one links to its evidence.
- **Fleet map.** Sites, nodes and GPUs of any vendor, coloured by hard faults and by temperature (at or above 80 °C).
  A node that faults but has no inventory record is shown under "not in inventory".
- **Investigate.** The query layer's own example questions and its saved queries (those with no required parameters),
  opened in Infrascry.
- Every number links to the saved query, query or question that gives it, and the tests check that each link runs.
- Demo mode on the Pages site: the synthetic fleet is bundled and clearly badged. It fetches nothing and changes
  nothing.

## Non-goals (later steps)

- Connecting to a live fleetops. Infrascry's Connect mode already does this, and the Studio will reuse it next.
- Approvals or any action that changes the fleet. Studio proposes; gpu-health's queue and fleetops' dry runs act.
- Cost, sizing and simulation panels. The footer links to the Sizer, FleetScope and Deploy for now.

## Design

```mermaid
flowchart LR
  subgraph page[dist/studio/index.html]
    E[InfrascryEngine\nsame bundle as Infrascry:\nMemStore + demo fleet + /api/fleet-query routes]
    M[StudioModel\nsrc/studio/model.mjs]
    S[shell script\nsrc/studio/page.mjs]
  end
  S -- route #home / #fleet / #investigate --> M
  M -- call POST /saved, POST /, GET /ask, GET /saved --> E
  M -- escaped HTML --> S
  M -. evidence links .-> I[../infrascry/#saved= · #q= · #ask=]
  CLI[fleetops serve · aiinfra query · MCP] -. same routes .- E
```

- **`src/studio/model.mjs`** is pure. `home(call)`, `fleet(call)` and `investigate(call)` turn `/api/fleet-query`
  answers into view models, and `homeHtml`, `fleetHtml` and `investigateHtml` turn those into HTML with every value
  escaped. `evidence(kind, value, params)` builds Infrascry links in the hash format Infrascry already reads (`saved` +
  `p`, `q`, `ask`). The module has no imports and only exported functions and consts, so it can be inlined.
- **`src/studio/page.mjs`** is the shell. It has a header with the demo badge and the data clock, view tabs, a footer
  linking the other tools, and a CSP with no `connect-src`. Its script only routes and sets each view.
- **`build-studio.mjs`** puts together the Infrascry engine bundle (`bundle()` from `build-infrascry.mjs`, so the
  engine is not copied), the model as `window.StudioModel`, and the shell. `npm run build` in `fleetops/` now builds
  both pages.
- **Site.** `studio/index.html` is added to `PAGES` and `TOOL_PAGES`, so it gets the side menu. It is the first entry
  in the tools menu and the first, primary button on the landing page.

## Alternatives considered

- **Extend Infrascry with a home tab.** Infrascry is a query workbench. The Studio is the review layer above every
  tool and will grow sizing, cost and approval panels, so it gets its own page and reuses Infrascry's engine and links.
- **A framework SPA (React or Vue).** The repo has no dependencies, and the other pages are single files with strict
  CSPs. Plain JS keeps the page offline, reviewable and fast (about 270 KB including the engine and the demo fleet).
- **Server-rendered on `fleetops serve` first.** That comes next. The model already takes any `call`, so the server
  can run the same functions against its store.

## Testing

`fleetops/tests/studio.test.mjs` has 6 tests:

- Home tiles and actions on the demo fleet, with exact values; a covered pool is not repeated; every tile and action
  link runs as a query (200).
- The Fleet map on the demo fleet: three sites, the missing-inventory node, node links that run.
- A mixed-vendor fleet (Gaudi, AMD, Neuron) with a hot GPU and a node with no temperature reading.
- Investigate matches `EXAMPLES` and the saved queries that need no parameters.
- Escaping with hostile values, error messages naming the failing query, and an empty fleet.
- The built page is up to date. Its three scripts run in a bare VM context with a minimal document, covering routing,
  the clock, the Fleet map, and the Ask form sending the person to Infrascry.

`tests/site.test.mjs` covers the menu targets and, where Chrome is present (CI), the page rendered in headless Chrome
(Home tiles, a critical action, the Fleet map's `lost-node`).

## Risks and follow-ups

- The demo fleet is NVIDIA-only. A mixed-vendor demo fleet (AMD, Gaudi, Neuron) would show the map's vendor
  neutrality better. It touches the query tests' expected rows, so it is a separate PR.
- Page size: the engine and demo fleet are bundled twice on the site (Infrascry and Studio). Shared caching is a later
  optimization.
- Next Studio steps:
  - Connect: the Studio over a live fleetops with a read token, reusing Infrascry's connect code;
  - a cost panel from gpu-ledger;
  - "size this" from a pool to the Sizer;
  - approvals as a read-only view of gpu-health's queue;
  - a printable review brief.
