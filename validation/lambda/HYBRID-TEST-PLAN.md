# Hybrid test plan on Lambda: Path Doctor and the hybrid features

Status: **DRAFT for review**. Nothing here has been run yet. It extends the single-VM lab in [README.md](README.md)
(V01–V05) with the hybrid scenarios it lists as planned (V09: hybrid site outage), and turns the
[two-site pilot plan](../../hybrid-tracing/docs/ENTERPRISE-PILOT.md) into concrete runs.

## 1. What this proves, and what it can't

| Proves (if it passes) | Does not prove |
| --- | --- |
| The tools install and collect from two separate networks, and `doctor` sees both sites | Behaviour on a real on-prem network: both sites here are Lambda regions |
| Path Doctor attributes delay to the right component (engine queue, delivery/link, failed attempt) on runs whose cause we planted, and says `unknown` when evidence is missing | Provider internals (Lambda's network, a managed API's queue) |
| Residency and policy checks catch a planted violation and pass a clean config | Compliance or a residency guarantee |
| `ttft-timeout`, `token-limits` and `spill` recommendations hold up when applied and re-measured | Production traffic patterns: all load is synthetic |
| `survive` predicts what happens when a site goes down, against a real site outage | Multi-region failover at scale |

Results go into [docs/RESULTS.md](../../docs/RESULTS.md) only as "checked on a two-region Lambda lab", never as a
customer or on-prem result.

## 2. Topology

```mermaid
flowchart LR
  subgraph A["Site A 'onprem' (Lambda region 1)"]
    C[client / load generator] --> G[LiteLLM gateway<br/>OTel v2, no payloads]
    G --> VA[vLLM A]
    H[fleetops hub + Grafana + Studio]
    CA[collector + node agent] --> H
  end
  subgraph B["Site B 'neocloud' (Lambda region 2)"]
    VB[vLLM B]
    CB[collector + node agent]
  end
  G -- fallback / spill --> VB
  CB -- remote_write --> H
  G -. optional site C .-> API[managed API<br/>OpenAI-compatible]
```

- **Two VMs in two different Lambda regions**, one GPU each, the same GPU type and the same model in both
  (two separate networks are required: two containers on one VM don't count).
- **Model:** an ungated small model that fits one GPU (the lab's default Qwen model), the same revision and
  vLLM flags on both sites.
- **Optional site C:** any OpenAI-compatible managed API, to test spill-to-API and residency with an
  "opaque provider".
- **Your laptop:** browser checks (Path Doctor page, Studio) and holding the sealed answer key in phase 3.

## 3. Before you start

- [ ] Release 0.8.0 is published (the npm install path in phase 0 needs it; until then, run from a clone at main).
- [ ] Both VMs are disposable; the Lambda firewall allows SSH only from your IP, and the ports the test needs
      only between A and B (fleetops 9400 on A from B; vLLM on B from A).
- [ ] Clocks: chrony running on both VMs (`chronyc tracking`).
- [ ] Each VM has Node 22+, Docker with Compose v2, NVIDIA Container Toolkit, Python 3.10+ (as in [README.md](README.md)).
- [ ] LiteLLM is pinned to one version, with OTel v2 on and message logging off (no prompts or responses in traces).
- [ ] Budget agreed: hours × each VM's hourly rate from Lambda's current price list (see §7). Stop and tear down
      when the budget is reached, even mid-phase.
- [ ] Two people for phase 3: one plants the faults (keeps the answer key), the other diagnoses without seeing it.

## 4. Test cases

Every case records: commit, versions, command, raw output (JSON), pass/fail, and notes. IDs continue the lab's
numbering (H = hybrid).

### Phase 0: install on two sites (also tests week 1's install work) · ~1 h

| ID | Steps | Pass when |
| --- | --- | --- |
| H00.1 | On A: `npx aiinfra-tools scan`, `plan vm`, `up vm` | Hub up; `scan` names the GPU; `plan` lists egress and undo |
| H00.2 | On B: `npx aiinfra-tools up vm --site lambda-b --hub http://<A>:9400` with `AIINFRATOOLS_HUB_TOKEN` set to A's collector token | Collector and node agent running on B; the token never appears in shell history or logs |
| H00.3 | On A: `npx aiinfra-tools doctor` | GPU metrics, inventory and kernel-log feeds fresh for **both** `vm-a` and `lambda-b` |
| H00.4 | Studio from the laptop (through an SSH tunnel to A) | Both sites visible, with the right GPU type and count |
| H00.5 | Time from the first command to H00.4 passing | Recorded (it's the time a buyer's trial takes) |

### Phase 1: baseline and evidence quality · ~1.5 h

| ID | Steps | Pass when |
| --- | --- | --- |
| H01.1 | Direct stream to vLLM A and to vLLM B; proxied stream through LiteLLM to each; 100 requests each, fixed prompts | All succeed; client first-content time recorded per request |
| H01.2 | Export LiteLLM OTel v2 traces; `aiinfra hybrid lint --input trace.json --fail` | No captured prompts, PII or credentials; semantic-convention gaps listed. **Seed one canary prompt string and confirm it is absent from the export** |
| H01.3 | Write `sites.json` mapping each deployment to site A, B (and C); `aiinfra hybrid doctor --input trace.json --sites sites.json` | ≥95% of requests link client, gateway and the actual attempt destination; every unmapped attempt is listed, not ignored |
| H01.4 | `aiinfra hybrid diagnose --preset litellm-v2 --input trace.json --sites sites.json --json` | Baseline windows report no large component; nothing is blamed on the network |
| H01.5 | Same export dropped into the Path Doctor page (browser) | Report matches the CLI JSON for the same input; the browser makes no network request (check DevTools) |

### Phase 2: clocks across sites · ~0.5 h

| ID | Steps | Pass when |
| --- | --- | --- |
| H02.1 | With chrony healthy, export traces spanning both sites; `aiinfra fix-skew trace.json --ref-site onprem --dry-run --json` | Estimated skew is small (within the chrony offset reported by `chronyc tracking`) |
| H02.2 | On B only: stop chrony, step the clock by a known +250 ms, rerun H01.1 on B, export, rerun `fix-skew` | Estimated skew is within ±25 ms of 250 ms; after correction, child spans no longer start before their parents. Restore chrony afterwards |

### Phase 3: blind attribution (the core Path Doctor test) · ~3 h

The person planting faults draws the window order at random and seals the answer key. Each window: same request
schedule (e.g. 200 requests at a fixed rate), 10 minutes, a control window between faults. Faults are removed
right after each window.

| Window | How it's planted | Expected Path Doctor verdict |
| --- | --- | --- |
| W-base | Nothing | No large component |
| W-queue | Saturate vLLM B with a separate load generator, then send the test schedule through the gateway to B | Engine/queue time dominates on site B |
| W-link | `tc qdisc add dev <nic> root netem delay 80ms` on B's interface, only for traffic to A | Delivery/transport time dominates; engine time normal |
| W-fail | Stop vLLM A mid-window; LiteLLM falls back to B | The failed attempt on A is named as what cost the time; the successful attempt on B is identified |
| W-blind | Drop B's spans from the export (or disable its OTel exporter) | `unknown` for B's components, **not** a network or engine verdict |

| ID | Pass when |
| --- | --- |
| H03.1 | ≥90% of planted windows get the right verdict (the pilot gate) |
| H03.2 | W-blind is reported as `unknown` (missing evidence is never a pass and never a guessed cause) |
| H03.3 | No window is blamed on the network without delivery-timing evidence |
| H03.4 | Time to the right answer with Path Doctor vs. with Grafana dashboards alone, for each window | Recorded, not assumed |

### Phase 4: policy and residency · ~0.5 h (no GPU load needed)

| ID | Steps | Pass when |
| --- | --- | --- |
| H04.1 | Residency policy: data class "internal" may go to site A's and B's regions only; `aiinfra inference residency --config litellm.yaml --policy residency.yaml --fail` on the clean config | Passes |
| H04.2 | Add a fallback from the internal model group to site C (a disallowed region); rerun | Fails, naming the fallback chain and the region |
| H04.3 | `aiinfra inference policy --policy policy.yaml --config litellm.yaml --sarif out.sarif` | SARIF has the planted violation and nothing else |
| H04.4 | Send traffic with the planted config while A is down; `hybrid diagnose` on the export | The out-of-policy dispatch is reported from **observed** dispatch, not only from the config |

### Phase 5: tuning recommendations, applied and re-measured · ~2 h

| ID | Steps | Pass when |
| --- | --- | --- |
| H05.1 | `aiinfra hybrid ttft-timeout --input export --sites sites.json --config litellm.yaml --sweep 2,5,10 --patch-out patch.yaml` with W-fail-like windows | A timeout and a patch are proposed |
| H05.2 | Apply the patch to LiteLLM, rerun the same schedule | p95 client first content improves, with no lower success rate. Otherwise the recommendation is marked **rejected**, and that is a valid result |
| H05.3 | `aiinfra hybrid token-limits --input requests --config litellm.yaml --patch-out limits.yaml` (site C's real or test limits) | Proposed limits keep rejects under the given `--max-reject` when replayed |

### Phase 6: spill decision · ~2 h

| ID | Steps | Pass when |
| --- | --- | --- |
| H06.1 | Measure A's capacity at the SLO (the lab's `sweep` suite on A), write `spill.yaml` with A as "onprem", B as neocloud GPU and C as API | — |
| H06.2 | `aiinfra inference spill --demand demand.csv --options spill.yaml --onprem-rps <measured> --litellm-out spill-litellm.yaml` | A recommendation with cost and the LiteLLM config |
| H06.3 | Replay the same arrivals in alternating windows: A only vs. the spill config | Report p95 first content, SLO attainment over **all offered** requests, and cost per SLO-meeting request (failed attempts counted). Verdict keep, reject or inconclusive against the pre-agreed gate (≥10% better on one, not worse beyond margin on the other) |

### Phase 7: a real site outage · ~1 h

| ID | Steps | Pass when |
| --- | --- | --- |
| H07.1 | `fleet.yaml` with both sites' measured rps per replica; `aiinfra inference survive --fleet fleet.yaml` | A prediction for "site B down" and "site A down" |
| H07.2 | Stop B entirely (vLLM, collector, node agent) under the H06 load | `doctor` on A flags site B as stale within the collector interval; the measured shortfall on A matches the H07.1 prediction within 20% |
| H07.3 | Restart B | B's feeds recover with no manual steps; no data loss on A |

### Phase 8: teardown and evidence · ~0.5 h

| ID | Steps | Pass when |
| --- | --- | --- |
| H08.1 | `aiinfra down vm` on B, then on A; then terminate both instances in the Lambda dashboard | No containers left; instances terminated (check the dashboard, not just the CLI) |
| H08.2 | Evidence bundle: versions, configs (secrets removed), raw exports, JSON outputs, the answer key, a scorecard, SHA-256 of every file | Bundle complete; scorecard filled from the outputs, not by hand |

## 5. Scorecard (filled at the end)

| Gate | Target | Result |
| --- | --- | --- |
| Two-site install works from npm (H00) | All pass | |
| Trace linkage (H01.3) | ≥95% | |
| No payloads in exports (H01.2) | Canary absent | |
| Clock-skew estimate (H02.2) | ±25 ms | |
| Blind attribution (H03.1) | ≥90% of windows | |
| Missing evidence → `unknown` (H03.2) | Yes | |
| Planted residency violation caught (H04.2, H04.4) | Yes, config and observed | |
| Applied recommendations (H05.2, H06.3) | Keep, reject or inconclusive, with numbers | |
| Outage prediction (H07.2) | Within 20% | |
| Clean teardown (H08.1) | Yes | |

## 6. Bugs and gaps to log as issues

Anything that needs a manual workaround, a wrong or unclear message, a missing field in an export, or a
verdict that was wrong. Each becomes a GitHub issue labelled `lambda-hybrid-lab`, linked from the scorecard.

## 7. Time and cost

About 12 hours of wall time with both VMs running, so roughly **2 VMs × 12 h × the hourly rate** of the GPU you
pick (check Lambda's current price list; the smallest GPU that runs the model is enough). Phases 0–4 alone (~6.5 h)
already cover install, evidence quality, clocks, blind attribution and residency, so stop there if the budget is
tight. Phase 4 needs no GPU and can run on the exports alone after the VMs are gone.

## 8. What to automate after the first manual run

Fold phases 0, 1 and 4 into `validation/lambda/run.py` as a `--suite hybrid` (two hosts over SSH), so later
releases rerun them. Keep phase 3's blinding manual: an automated run knows the answer.
