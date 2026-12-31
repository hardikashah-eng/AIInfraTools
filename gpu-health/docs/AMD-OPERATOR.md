# AMD GPU Operator and Device Metrics Exporter configs

The AMD GPU Operator runs an AMD GPU fleet on Kubernetes from one or more `DeviceConfig` resources: the amdgpu driver,
the device plugin or (from v1.5.0) the DRA driver, the Device Metrics Exporter and its config, and (from v1.5.0) Auto
Node Remediation on Argo Workflows. The v1.5.x releases add constraints that do not show until a GPU is needed:

- The DRA driver and the device plugin cannot be on in the same DeviceConfig; the operator rejects it.
- With amdgpu 6.19.14 / release 31.40 and later, a DRA driver older than v1.0.1 stops advertising GPUs (a driver
  version-reporting change), so the nodes look fine and publish nothing to claim.
- From ROCm 7.1 the operator takes the amdgpu version (30.20 for ROCm 7.1), not the ROCm version.
- Auto Node Remediation is not fully validated on MI350P and Radeon AI in v1.5.1, supports bare metal only, and reads
  its faults from the exporter, whose high-resolution mode has no AFID errors and no in-band RAS / CPER health checks.
- The exporter's `KFD_PROCESS_ID` label is off by default from v1.5.0, `SlowPeriodSecs` has no effect from v1.5.5,
  `FastPeriodMs` takes 1, 10 or 100, and `HealthService.PollingRate` takes 30s to 24h.

`amd-operator` reads the DeviceConfigs, the exporter configs they load and the nodes they select, and reports each of
these per DeviceConfig. It is read-only: it reads files and contacts nothing. It is reachable over MCP through
`run_command`.

```bash
kubectl get deviceconfigs -A -o yaml > deviceconfigs.yaml
kubectl get configmap -n kube-amd-gpu -o yaml > exporter-configs.yaml
kubectl get nodes -o json > nodes.json
node tools/gpu-health.mjs amd-operator deviceconfigs.yaml exporter-configs.yaml nodes.json --fail
node tools/gpu-health.mjs amd-operator tests/fixtures/amd-operator/*.yaml tests/fixtures/amd-operator/nodes.json   # the fixture fleet
```

The fixture fleet ([tests/fixtures/amd-operator](../tests/fixtures/amd-operator/)) is two DeviceConfigs on one
v1.5.1 install: an MI300X pool moving to the DRA driver with the device plugin still on, a v1.0.0 DRA driver on
amdgpu 31.40.1, and remediation on with high-resolution mode in its exporter config; and an MI350P / Radeon AI pool
with remediation on, `driver.version: "7.1"` and an exporter on v1.4.2 that does not list `KFD_PROCESS_ID`. It has six
errors, three warnings and three notes.

## Inputs

Give any mix, as files (YAML with several documents, JSON, or a `kubectl` List):

| Input | What is read |
|---|---|
| `DeviceConfig` (`amd.com/*`) | `spec.driver.enable`, `spec.driver.version`, `spec.devicePlugin.enableDevicePlugin`, `spec.draDriver.enable` and `.image`, `spec.metricsExporter.enable`, `.image` and `.config.name`, `spec.remediationWorkflow.enable`, `spec.selector` (labels, or `matchLabels`) |
| Exporter config | A ConfigMap with a JSON value holding `GPUConfig`, `CommonConfig` or `HealthService` (the one a DeviceConfig names by `metricsExporter.config.name`, in its namespace), or a plain `config.json`: `GPUConfig.Labels`, `CommonConfig.HighResolution` (`FastPeriodMs`, `FastPeriodSecs`, `SlowPeriodSecs`, `Enable`), `CommonConfig.HealthService.PollingRate` (or a top-level `HealthService`), `ProfilerMetrics` |
| `Node` | labels (the DeviceConfig selector, `amd.com/gpu.product-name`) and `status.nodeInfo.kubeletVersion` |

`--k8s-version V` gives the cluster's Kubernetes version; otherwise the oldest kubelet among the nodes a DeviceConfig
selects is used.

## Checks

| rule | severity | when | source |
|---|---|---|---|
| `dra-with-device-plugin` | error (warning when the device plugin is not set) | `draDriver.enable: true` with `devicePlugin.enableDevicePlugin` true, or not set to false | operator v1.5.0, DRA page |
| `dra-driver-too-old` | error, or warning | a DRA driver image tag below v1.0.1: an error when the operator installs amdgpu 31.40 or later, a warning when the driver is older, unset or not managed by the operator | operator v1.5.1 |
| `dra-driver-unpinned` | warning with amdgpu 31.40+, info otherwise | a DRA driver image without a version tag (`:latest`, the reference default) | operator v1.5.1 |
| `dra-kubernetes` | error below 1.32, info on 1.32 and 1.33 | the DRA driver on a Kubernetes version it does not support, or that needs the `DynamicResourceAllocation` gate | DRA page |
| `driver-version-scheme` | error | `driver.version` 7.1 or later that reads as a ROCm version, where the amdgpu version is due | operator v1.4.1 |
| `anr-unvalidated-platform` | warning | remediation on a DeviceConfig that selects MI350P or Radeon AI nodes (by `amd.com/gpu.product-name`) | operator v1.5.1 |
| `anr-high-resolution` | error | remediation on, and the exporter config the DeviceConfig loads turns high-resolution mode on: the RAS faults remediation acts on are not collected | exporter v1.5.4, remediation page |
| `anr-requirements` | info | remediation on: bare metal only, Argo Workflows v4.0.3, Node Problem Detector | remediation page |
| `exporter-config-not-given` | info | the exporter config a DeviceConfig names was not among the inputs | reference DeviceConfig |
| `exporter-kfd-label` | warning | an exporter image below v1.5.0 whose config does not list `KFD_PROCESS_ID`: upgrading drops the label | exporter v1.5.0 |
| `profiler-mi350p-driver` | warning | amdgpu 31.60 on MI350P nodes with the profiler metrics not turned off (`"ProfilerMetrics": {"all": false}`) | exporter v1.5.4 |
| `exporter-slow-period` | warning | `SlowPeriodSecs` set: deprecated, no effect | exporter v1.5.5 |
| `exporter-fast-period` | error | `FastPeriodMs` not 1, 10 or 100; `FastPeriodSecs` outside 1 to 60 | exporter v1.5.4, v1.5.5 |
| `exporter-high-res-platform` | warning | `FastPeriodMs` for nodes that are not MI3xx | exporter v1.5.5 |
| `exporter-high-res-health` | info | high-resolution mode on without remediation: health from this exporter is partial | exporter v1.5.4 |
| `exporter-polling-rate` | error | `HealthService.PollingRate` not a duration from 30s to 24h | exporter v1.5.0 |

Sources, all AMD Instinct documentation (main branch):
[GPU Operator release notes](https://instinct.docs.amd.com/projects/gpu-operator/en/main/releasenotes.html),
[DRA driver](https://instinct.docs.amd.com/projects/gpu-operator/en/main/dra/dra-driver.html),
[auto remediation](https://instinct.docs.amd.com/projects/gpu-operator/en/main/autoremediation/auto-remediation.html),
[reference DeviceConfig](https://instinct.docs.amd.com/projects/gpu-operator/en/main/fulldeviceconfig.html),
[Device Metrics Exporter release notes](https://instinct.docs.amd.com/projects/device-metrics-exporter/en/main/_sources/releasenotes.md).

## Output

`--json` kind is `gpu-health.amd-operator`: `summary` (counts, `ok` when there is no error), `deviceConfigs[]` (the
nodes each selects, their products, driver, device plugin or DRA driver, remediation, exporter image and config),
`exporterConfigs[]` (whether a DeviceConfig loads each, and high-resolution mode), and `findings[]` with `rule`,
`severity`, `where`, `setting`, `message`, `fix` and `url`. `--fail` exits 3 when there is an error. Wrong arguments
and unreadable inputs exit 2.

## Limits

- Only what a DeviceConfig, an exporter config or a node label shows. Whether the operator, the DRA driver, Argo
  Workflows or Node Problem Detector actually run, and what the exporter exports, are not checked: for the exporter's
  series against your dashboards, use `metrics-lint`.
- The exporter config's keys come from the exporter's release notes; its configuration reference was not read, so a
  key under another path is not seen. The amdgpu release behind a ROCm version, and an inbox driver's version, are
  unknown, so those cases are warnings.
- Products are read from `amd.com/gpu.product-name` (the node labeller's); Radeon AI nodes show `AMD_Radeon_Graphics`
  there (operator v1.5.1 known limitation). Whether a node is bare metal is not read.
- A DeviceConfig with `matchExpressions` in its selector is matched on its labels only.
