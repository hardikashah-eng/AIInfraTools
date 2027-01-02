# Collectors

dcgm-exporter exports only the fields its collector list names. Teams trim that list to cut series count, copy it
from an older release, or run the built-in preset without looking at it. A field left out is not exported, and a
health check that reads it has nothing to say: gpu-health reports no ECC problem because it sees no ECC field, not
because the ECC counters are clean. Nothing in Prometheus or Grafana says a check went blind.

`collectors` reads the collector lists, ConfigMaps and exporter manifests you already have and answers three
questions before that happens:

1. **Which gpu-health checks does this list leave blind?** Worked out from the code: the NVIDIA exporter mapping
   (`src/vendors.mjs`, plus any `ingest.mappings` in your config) and the check → field table (`CHECKS`), so the answer
   follows what gpu-health actually reads rather than a hand-kept list.
2. **Will the exporter load it?** Lines that are not three columns, types it does not take, and the retired PCIe
   throughput fields dcgm-exporter 4.8.4 removed (an exporter on 4.8.4 or later fails with a list that names them).
3. **Is it what runs?** For each exporter manifest: the list it loads (flag, env, `--config-file`, a mounted
   ConfigMap, `--configmap-data` or a built-in preset), its version from the image tag, and whether Kubernetes mode is
   on. With `--scrape`, fields the list names that the exporter does not export.

```bash
node tools/gpu-health.mjs collectors examples/collectors/custom-counters.csv                      # one list
node tools/gpu-health.mjs collectors examples/collectors/dcgm-exporter.yaml \
     --scrape examples/collectors/dcgm-exporter-dc1.prom --fail                                  # manifests, ConfigMap and a scrape
kubectl get ds,cm -n gpu-monitoring -o yaml > exporters.yaml
node tools/gpu-health.mjs collectors exporters.yaml --scrape dcgm.prom --json                     # what a cluster runs
```

## Migrating the names

`dcgm-migrate` rewrites the legacy names to their canonical aliases in the files you already have:

```bash
node tools/gpu-health.mjs dcgm-migrate dashboards/*.json rules/*.yaml            # the plan: each rewrite and each name left alone
node tools/gpu-health.mjs dcgm-migrate dashboards/*.json --out migrated/          # copies with the names rewritten
```

Only a name whose canonical alias has the same value is rewritten. `DCGM_FI_DEV_GPU_UTIL` and
`DCGM_FI_DEV_FB_USED_PERCENT` are reported and left alone, because their aliases measure something different or the
release notes don't say. The canonical names exist from dcgm-exporter 4.6.0, so rewrite after the upgrade. Inputs are
never overwritten; `--out` refuses the input's own directory.

It is read-only: it never writes the files or talks to the exporter. It is also reachable over MCP through
`run_command`.

## Inputs

Give any mix, as files; each file can hold several documents (`---`) or a `kind: List`.

| Input | What is read |
|---|---|
| Collector CSV | The three columns dcgm-exporter reads: DCGM field, Prometheus type (`counter`, `gauge`, `untyped`, `label`), help. `#` lines are comments; commas inside the help text are kept. A `label` line attaches the value as a label and is not a series, so it does not count as collected. |
| ConfigMap | Every `data` key that holds a collector CSV, or a v1 YAML config |
| v1 YAML config (`--config-file`) | `version: 1` with `metrics.fields` (entries with `name`, `prometheusType`, `help`) or `metrics.file` (the CSV it loads). Other schema versions are reported and not read. |
| DaemonSet, Deployment, StatefulSet, Job, Pod | Every container whose image or command is `dcgm-exporter`: `-f`/`--collectors` and `DCGM_EXPORTER_COLLECTORS`, `--config-file` and `DCGM_EXPORTER_CONFIG_FILE`, `--configmap-data` and `DCGM_EXPORTER_CONFIGMAP_DATA`, `-k`/`--kubernetes` and `DCGM_EXPORTER_KUBERNETES`, volume mounts (whole-directory, `subPath`, ConfigMap `items` remaps), and the image tag |
| `--scrape F[,F]` (may repeat) | Saved `/metrics` text of the exporters (`curl -s http://node:9400/metrics > dcgm.prom`). Scrapes are pooled: a field counts as exported when any scrape has it. |
| `--exporter-version V` | The dcgm-exporter version, when no manifest gives it (or to check a list against an upgrade) |
| `--config F` | gpu-health's config: fields you mapped in `ingest.mappings.nvidia.fields` count as read |

Flags and environment variables follow the [dcgm-exporter command-line reference](https://docs.nvidia.com/datacenter/dcgm/latest/reference/command-line-reference/dcgm-exporter.html):
an explicit `--collectors` or `--configmap-data` replaces a YAML config's source, the default list is
`/etc/dcgm-exporter/default-counters.csv`, and Kubernetes mode is off unless turned on. Image tags are
`<dcgm-version>-<dcgm-exporter-version>[-variant]` (`4.6.1-4.8.4-distroless` is exporter 4.8.4), per the
[release notes](https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html).

## gpu-health's checks and the fields they read

| Check | Reads (any one is enough to run it) |
|---|---|
| `utilization` | `DCGM_FI_PROF_PIPE_TENSOR_ACTIVE`, `DCGM_FI_PROF_SM_ACTIVE`, `DCGM_FI_PROF_DRAM_ACTIVE` |
| `memory` | `DCGM_FI_DEV_FB_USED` |
| `ecc` | `DCGM_FI_DEV_ECC_SBE_AGG_TOTAL`, `DCGM_FI_DEV_ECC_DBE_AGG_TOTAL` |
| `rowRemap` | `DCGM_FI_DEV_CORRECTABLE_REMAPPED_ROWS`, `DCGM_FI_DEV_ROW_REMAP_PENDING`, `DCGM_FI_DEV_ROW_REMAP_FAILURE` |
| `temperature` | `DCGM_FI_DEV_GPU_TEMP` |
| `hbmTemperature` | `DCGM_FI_DEV_MEMORY_TEMP` |
| `power` | `DCGM_FI_DEV_POWER_USAGE` |
| `throttle` | `DCGM_FI_DEV_CLOCKS_EVENT_REASONS`, `DCGM_FI_DEV_CLOCK_THROTTLE_REASONS` (the bitmask ingest decodes) |
| `pcie` | `DCGM_FI_DEV_PCIE_LINK_WIDTH`, `DCGM_FI_DEV_PCIE_LINK_GEN` |
| `interconnect` | `DCGM_FI_DEV_NVLINK_CRC_FLIT_ERROR_COUNT_TOTAL` |
| `faults` | `DCGM_FI_DEV_XID_ERRORS` |

The table is generated from the code at run time (`requirements` in the JSON output), so it changes when the mapping
does.

**DCGM's canonical names count too.** DCGM 4.6.0 and 4.7.0 gave most fields a canonical name (`DCGM_FI_DEV_GPU_TEMP` →
`DCGM_FI_DEV_GPU_TEMP_CELSIUS`, `DCGM_FI_DEV_POWER_USAGE` → `DCGM_FI_DEV_BOARD_POWER_WATTS`,
`DCGM_FI_PROF_SM_ACTIVE` → `DCGM_FI_PROF_SM_UTIL_RATIO`, `…_BANDWIDTH_L*` → `…_THROUGHPUT_L*` …). "Existing names remain
available as deprecated aliases" ([DCGM release notes](https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/changelog.html)),
and NVIDIA's [exporter metrics reference](https://docs.nvidia.com/datacenter/dcgm/latest/reference/dcgm-exporter-metrics.html)
lists each legacy configured name with its canonical field; the default collector list still uses the legacy names.
gpu-health reads either name of every field in the table above, so a list that moved to the canonical names keeps
its checks (`requirements[].canonical` gives the pairs). The exception is `faults`: gpu-health reads XIDs from
`DCGM_FI_DEV_XID_ERRORS` only, so a list with just `DCGM_FI_DEV_XID_ERROR` is blind and says so (`canonical-unread`).
Two names are not treated as aliases of the same value: `DCGM_FI_DEV_GPU_UTIL_RATIO` is a new field (ID 1613, 0.0–1.0)
beside the integer percentage (DCGM 4.7.0), and the notes don't give the unit of `DCGM_FI_DEV_FB_USED_RATIO`.

Each list's legacy names are reported under `sources[].deprecated` (and one line per list in the text), not as
findings: nothing breaks while DCGM keeps the aliases. When you move a list to the canonical names, the series named
after them move too, so change dashboards and alerts in the same rollout and run [`metrics-lint`](METRICS-LINT.md). `memory` reads `DCGM_FI_DEV_FB_USED` (MiB); a list with only dcgm-exporter 4.9's `DCGM_FI_DEV_FB_USED_BYTES`
leaves it blind unless you map that field in the config.

## Rules

| Rule | Severity | When |
|---|---|---|
| `blind-check` | **error** for `faults`: no XID means no GPU is ever drained or quarantined for a hard fault | none of a check's fields is collected |
| | **warning** for the others | |
| `not-exported` | **error** when no field of the check is exported: blind in practice | with `--scrape`: a listed field no scrape has. Profiling fields (`DCGM_FI_PROF_*`) need GPUs and a driver with DCP support; a near name in the scrape (a unit suffix, a near spelling) is named, with the `ingest.mappings` fix |
| | **warning** when another field of the check is exported | |
| `retired` | **error** on an exporter at 4.8.4 or later | `DCGM_FI_DEV_PCIE_TX_THROUGHPUT` or `DCGM_FI_DEV_PCIE_RX_THROUGHPUT`. dcgm-exporter 4.8.4 removed the retired PCIe throughput fields and fails with custom lists that use them; the release notes name `DCGM_FI_PROF_PCIE_TX_BYTES` and `DCGM_FI_PROF_PCIE_RX_BYTES` as the replacements |
| | **warning** before 4.8.4 (it breaks on upgrade) or when the version is unknown | |
| `malformed` | **error** | a line without three columns, or a v1 config entry without a name: the exporter does not load the list |
| `bad-type` | **error** | a type other than `counter`, `gauge`, `untyped`, `label` |
| `unknown-field` | warning | a name that is not `DCGM_FI_…` or `DCGM_EXP_…` |
| `duplicate` | warning | a field listed twice |
| `both-names` | warning | a field listed under its legacy and its DCGM 4.6/4.7 canonical name: one DCGM field exported twice, so a query that sums across names counts it twice (for `DCGM_FI_DEV_GPU_UTIL` and `DCGM_FI_DEV_GPU_UTIL_RATIO`: two different fields, say so) |
| `canonical-unread` | **error** for the XID field (the `faults` check is blind), warning otherwise | a canonical name whose legacy name gpu-health reads but which gpu-health does not read itself, with the legacy name not collected |
| `old-name` | info | a field dcgm-exporter 4.10.0 ships under a new name (`…_BYTES` → `…_BYTES_PER_SECOND`): the list keeps exporting the old name, so dashboards written for the new collectors find nothing. Run [`metrics-lint`](METRICS-LINT.md) on the dashboards. |
| `no-pod-attribution` | warning | an exporter without Kubernetes mode: no series names the pod on a GPU, so per-job receipts and savings, and fleetops `impact` and `logs`, cannot tie a GPU to its job |
| `source-missing` | warning | an exporter loads a file, config or ConfigMap that was not given: its coverage is unknown, not complete |
| `preset` | info | an exporter loads a built-in preset (`default-counters.csv`, `dcp-metrics-included.csv`, `1.x-compatibility-metrics.csv` under `/etc/dcgm-exporter/`): its contents depend on the release, so give that release's file to check it |
| `unsupported-config` | info | a YAML config schema version other than 1 |

## Output

Text: each exporter (version, the list it loads, Kubernetes mode), then each list's checks as `covered`, `blind` or
`not-exported`, then the findings worst first. `--json` prints one object:

```json
{
 "kind": "gpu-health.collectors",
 "summary": { "sources": 1, "exporters": 2, "scrapes": 1, "checks": 11, "blind": 1, "errors": 2, "warnings": 1, "infos": 1 },
 "sources": [{ "id": "ConfigMap gpu-monitoring/dcgm-collectors fleet-counters.csv", "kind": "configmap", "fields": 23, "collected": ["…"], "usedBy": ["DaemonSet/gpu-monitoring/dcgm-exporter exporter"],
              "deprecated": [{ "name": "DCGM_FI_DEV_GPU_TEMP", "canonical": "DCGM_FI_DEV_GPU_TEMP_CELSIUS", "release": "DCGM 4.6.0", "same": true }] }],
 "exporters": [{ "id": "…", "image": "…", "version": "4.8.4", "versionFrom": "image tag", "collectors": "/etc/dcgm-exporter/fleet-counters.csv",
                 "via": "collectors flag or DCGM_EXPORTER_COLLECTORS", "source": "…", "preset": null, "kubernetes": true }],
 "checks": [{ "source": "…", "check": "utilization", "status": "not-exported", "fields": ["…"], "missing": [], "notExported": ["…"] }],
 "findings": [{ "severity": "error", "rule": "retired", "source": "…", "exporter": null, "field": "DCGM_FI_DEV_PCIE_TX_THROUGHPUT", "message": "…", "fix": "…", "url": "https://…" }],
 "requirements": [{ "check": "ecc", "fields": ["DCGM_FI_DEV_ECC_SBE_AGG_TOTAL", "DCGM_FI_DEV_ECC_DBE_AGG_TOTAL"] },
                  { "check": "temperature", "fields": ["DCGM_FI_DEV_GPU_TEMP"], "canonical": { "DCGM_FI_DEV_GPU_TEMP": "DCGM_FI_DEV_GPU_TEMP_CELSIUS" } }]
}
```

`--fail` exits 3 when there is any error (for CI on the repository that holds the exporter's values or manifests);
usage errors exit 2.

## Limits

- **gpu-health's checks, NVIDIA's exporter.** The coverage is for what gpu-health reads from dcgm-exporter. Other
  consumers of the same series (your dashboards, fleetops power and pull queries) may read fields gpu-health does not;
  check dashboards with `metrics-lint`. AMD's exporter has no collector list of this kind.
- **The retired field names.** The 4.8.4 release notes say the retired PCIe throughput fields are removed and name
  the replacements, not the removed names. The two checked are the NVML-era PCIe throughput fields older
  `default-counters.csv` files carried (`DCGM_FI_DEV_PCIE_TX_THROUGHPUT`, `DCGM_FI_DEV_PCIE_RX_THROUGHPUT`).
- **Presets are not read.** The built-in lists change between releases; give the release's file to check one.
- **Pooled scrapes.** Scrapes are not matched to exporters. A field missing on one site's exporter and present on
  another's counts as exported; scrape each site separately to tell them apart.
- **dcgm-exporter 4.8.4's version 2 YAML schema** is reported, not read: only the v1 schema is documented in what we
  could verify. Give the CSV it loads instead.
- The YAML reader is a subset (no anchors or tags), enough for manifests and ConfigMaps.
