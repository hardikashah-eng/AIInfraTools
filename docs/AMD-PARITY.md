# AMD parity: the neocloud features on MI300X and MI355X

Date: 2026-12-21 · Roadmap item AIT-22 (Mar: 0.9 Neocloud Fleet Evidence) · Checked by
[`tests/amd-parity.test.mjs`](../tests/amd-parity.test.mjs) on every pull request.

A neocloud that runs AMD Instinct next to NVIDIA needs every fleet feature to judge both the same way. This page
lists each neocloud feature and where it stands on MI300X and MI355X. The test reads this table: a row that says
`parity` or `fixed here` names a test that exists, and a `gap` names its follow-up. A source file that names NVIDIA
tooling and nothing on AMD fails the test unless it is listed below.

**What is validated.** Everything here runs on **fixtures**, not on hardware: device-metrics-exporter text for MI300X
(SPX, DPX, CPX) and MI355X (SPX), and amd-smi and RCCL output, written from AMD's documented formats
([`gpu-health/tests/fixtures/amd`](../gpu-health/tests/fixtures/amd/README.md),
[`fleetops/tests/fixtures/amd`](../fleetops/tests/fixtures/amd/README.md)). No row has been checked on a real AMD
node or cluster. Replace the fixtures with captures from your own nodes when you have them.

## Statuses

- `parity`: tested on an AMD fixture with the same result as on NVIDIA.
- `fixed here`: an NVIDIA-only path the audit found and fixed (December 21, 2026).
- `same code, no fixture`: the code has no vendor branch, but no fixture for this chip exercises it.
- `gap`: works on NVIDIA only; the follow-up says what to build.
- `n/a`: NVIDIA's own tool or data; nothing to match on AMD.
- `open PR #N`: the feature is in a pull request that isn't merged yet; its AMD row is added after it merges.

## The table

| Feature | Tool | MI300X | MI355X | Evidence or follow-up |
| --- | --- | --- | --- | --- |
| Exporter scrape: socket power, thermal throttle share | gpu-health | parity | same code, no fixture | `gpu-health/tests/amd-mi3xx.test.mjs`: "MI300X SPX: eight GPUs, socket power" |
| Compute partitions (CPX, DPX): no placeholder 0 W | gpu-health | parity | same code, no fixture | `gpu-health/tests/amd-mi3xx.test.mjs`: "MI300X CPX: eight logical GPUs" |
| ECC quarantine | gpu-health | same code, no fixture | parity | `gpu-health/tests/amd-mi3xx.test.mjs`: "MI355X: 288 GB HBM, and an uncorrectable ECC count quarantines" |
| Throttle signal on a thermally limited GPU | gpu-health | parity | same code, no fixture | `gpu-health/tests/amd-mi3xx.test.mjs`: "a thermally limited MI300X raises the throttle signal" |
| Coverage report (what each check can see) | gpu-health | parity | same code, no fixture | `gpu-health/tests/amd-mi3xx.test.mjs`: "coverage: AMD MI3xx now covers throttle" |
| Repair actions (GPU reset, power cap) with the vendor's tool | gpu-health | parity | parity | `gpu-health/tests/vendors.test.mjs`: "vendors: executors are the vendor" |
| Live ingest: Prometheus remote_write into `fleetops serve` | fleetops | fixed here | fixed here | `tests/amd-parity.test.mjs`: "remote_write: MI300X (SPX, CPX, DPX) and MI355X devices keep every field" |
| Live ingest: OTLP metrics | fleetops | same code, no fixture | fixed here | `tests/amd-parity.test.mjs`: "OTLP metrics: an MI355X sent through an OpenTelemetry Collector" |
| Prometheus pull for backtests and game days | fleetops | fixed here | fixed here | `tests/amd-parity.test.mjs`: "Prometheus pull: an MI355X with a new uncorrectable ECC error is quarantined" and "routing: every metric a vendor profile maps" |
| Node admission: diagnostic (RVS), XGMI topology, versions | fleetops | parity | same code, no fixture | `fleetops/tests/amd.test.mjs`: "admit-node.sh on an AMD node" |
| Inventory and firmware from amd-smi | fleetops | parity | same code, no fixture | `fleetops/tests/amd.test.mjs`: "amd-smi static: product, driver, IFWI per GPU" |
| Logs: RCCL, HIP out of memory, amdgpu RAS mapped to a GPU | fleetops | parity | same code, no fixture | `fleetops/tests/amd.test.mjs`: "RCCL and HIP lines" |
| Support bundle (collect.sh) | fleetops | parity | same code, no fixture | `fleetops/tests/amd.test.mjs`: "collect.sh on an AMD node" |
| Kubernetes DRA devices and partitions | fleetops | parity | same code, no fixture | `fleetops/tests/dra.test.mjs`: "other drivers: AMD and TPU devices read as whole devices" |
| Root cause: straggler, and how to check the GPU | fleetops | fixed here | same code, no fixture | `tests/amd-parity.test.mjs`: "rca: a straggling MI300X is checked with amd-smi" |
| Root cause: GPU nodes that offer Kubernetes no GPUs | fleetops | parity | same code, no fixture | `fleetops/tests/config-faults.test.mjs`: "device plugin: nodes with GPUs and none to offer are found" |
| Root cause: why, from the device plugin's own log | fleetops | gap | gap | Follow-up: read the AMD device plugin's messages once they are checked against its source; only NVIDIA's are read, so on AMD the reason comes from a recorded change |
| Root cause: fabric manager and driver versions differ | fleetops | n/a | n/a | NVSwitch systems only; MI300X and MI355X link their GPUs directly over XGMI, with no such service (`fleetops/src/config-faults.mjs`) |
| Power-cap plan with per-node vendor commands | fleetops | parity | same code, no fixture | `fleetops/tests/power.test.mjs`: "plan: caps the job a cap slows least first" |
| Board power and GPU type for power and chargeback | fleetops, gpu-ledger | parity | parity | `tests/amd-parity.test.mjs`: "power and chargeback: MI300X and MI355X telemetry names resolve" |
| Studio Decide: chips and per-vendor telemetry | Studio | parity | parity | `fleetops/tests/studio-decide.test.mjs`: "telemetry per vendor comes from gpu-health profiles" |
| DRA health: device taints and what to do about them | fleetops | gap | gap | Follow-up: read the AMD GPU DRA driver's taint keys once their names are checked against its source; `fleetops/src/dra-health.mjs` reads NVIDIA's only |
| Kubernetes node driver version | fleetops | gap | gap | Follow-up: read the driver version from the AMD node labeller's label (its exact name wasn't checked against the labeller's source here); firmware is read today |
| Fault injection for game days | fleetops | gap | gap | Follow-up: amd-smi clock and power-cap faults in `fleetops/src/inject.mjs` (dcgmi and nvidia-smi only today) |
| Exporter collector check | gpu-health | gap | gap | Follow-up: check device-metrics-exporter's field config the way `gpu-health/src/collectors.mjs` checks dcgm-exporter's |
| Metric-rename lint for dashboards and alerts | gpu-health | fixed here | fixed here | `gpu-health/tests/metrics-lint.test.mjs`: "AMD dashboard and alerts against an exporter on the new names (high-resolution mode on)" and "AMD v1.4.0 renames: exactly the 17 pairs of the release notes table, each with its source" |
| Node acceptance run (AIT-17) | gpu-health | open PR #220 | open PR #220 | PR #220 has MI300X pass and fail fixtures; add its rows here after it merges |
| Per-tenant SLA and goodput report (AIT-19) | fleetops | open PR #227 | open PR #227 | PR #227; add its AMD row after it merges |
| NVLink fabric health (GB200, GB300 NVL72) | gpu-health | n/a | n/a | NVIDIA's NVLink fabric; XGMI link errors come through the AMD profile's RAS counters |
| NVSentinel events and coverage | fleetops | n/a | n/a | NVIDIA's own fault pipeline |

## NVIDIA-only sources

These files name NVIDIA tooling and have no AMD path. Each is NVIDIA-only by design or a gap in the table above; the
test fails when a new one appears without a line here.

- `fleetops/src/adapters/nvsentinel.mjs`, `fleetops/src/nvsentinel-coverage.mjs`: NVSentinel (n/a).
- `fleetops/src/adapters/philly.mjs`: a public trace recorded on an NVIDIA cluster (n/a).
- `gpu-health/src/fabric.mjs`: NVLink fabric (n/a).
- `fleetops/src/query/saved.mjs`: description text only; the saved fault query counts AMD RAS lines too.
- `fleetops/src/dra-health.mjs`: gap (DRA taints).
- `fleetops/src/inject.mjs`: gap (fault injection).
- `gpu-health/src/collectors.mjs`: gap (collector check).

## What the audit fixed

- **fleetops dropped most AMD series on its live and pull paths.** A remote_write, OTLP or Prometheus series was
  routed to a vendor by the vendor's detect pattern, which for AMD names four metrics. Socket power, thermal violation
  residency, ECC counts, total VRAM, clocks, memory temperature and PCIe speed arrived alone and were dropped as
  unmapped: an MI355X with an uncorrectable ECC error looked healthy in `fleetops serve`, while the same exporter text
  scraped by gpu-health quarantined it. A series is now routed by the metric names each vendor profile maps first.
- **`fleetops pull` asked Prometheus for a fixed list** with six AMD metrics and no SambaNova, Gaudi or Neuron ones.
  The query is now built from the vendor profiles, so a pull keeps what a scrape keeps.
- **The straggler diagnosis told an AMD operator to run nvidia-smi.** The check step now follows the GPU's vendor
  (amd-smi and the ROCm Validation Suite on AMD).

The design is in [docs/design/2026-12-21-amd-parity-audit.md](design/2026-12-21-amd-parity-audit.md).
