# `aiinfra preflight`: can this cluster take the chart, for each GPU vendor on it

Date: 2026-12-13. Status: draft PR.

## Problem

`aiinfra up k8s` installs the chart, waits up to 15 minutes for every pod, and then `aiinfra doctor` says what is
missing. The usual failures are all visible before the install: a namespace whose pod security refuses the node
agent, no default StorageClass (the store's volume stays Pending), a user who cannot create the chart's ClusterRoles
(or lacks the reads they grant, which Kubernetes then refuses), an earlier release holding the chart's cluster-wide
names. On a mixed fleet there is a quieter one: the node agent's affinity and tolerations name NVIDIA and AMD nodes,
and the collector's scrape job and keep-list name NVIDIA's and AMD's exporters. Intel Gaudi and AWS Trainium nodes
therefore get no node agent and no GPU metrics in fleetops, with no error anywhere. `aiinfra scan` looks at one
machine and `doctor` looks after the fact. Nothing looks at the cluster before the install.

## Goal and competitive gap

A read-only check, run before `aiinfra up k8s`, that names each problem with its fix, and is honest per vendor about
what the install will and will not see.

- Replicated's preflight checks are the standard enterprise pattern for Helm-delivered software: cluster version,
  storage classes, node resources and RBAC, checked before installing
  ([Replicated docs](https://docs.replicated.com/vendor/preflight-running)).
- NVIDIA Fleet Intelligence covers NVIDIA GPUs only
  ([NVIDIA blog](https://developer.nvidia.com/blog/introducing-nvidia-fleet-intelligence-for-real-time-gpu-fleet-visibility-and-optimization/)),
  and Datadog GPU Monitoring builds on DCGM ([Datadog docs](https://docs.datadoghq.com/gpu_monitoring/)). Saying,
  vendor by vendor, which telemetry a mixed cluster will deliver is where a heterogeneous-first tool can lead.
- Intel and SambaNova's heterogeneous inference design puts different chips in one deployment
  ([Intel newsroom](https://newsroom.intel.com/artificial-intelligence/intel-and-sambanova-advance-agentic-ai-with-xeon-6)),
  which makes mixed clusters the case to plan for.

## Goals

- Checks: API server and version (batch/v1 CronJob needs 1.21); permissions through `kubectl auth can-i`, including
  `list pods/nodes/events` that the chart's ClusterRoles grant (RBAC escalation prevention); storage (default class,
  named class, the EKS Auto Mode class the chart makes); pod security of the namespace against the node agent; room
  for the largest pod; an earlier release holding cluster-wide names (ClusterRoles, the EKS StorageClass).
- Per vendor (NVIDIA, AMD, Intel Gaudi, AWS Neuron, Intel GPU, Cloud TPU), found by the extended resource each device
  plugin advertises: node and device counts, models, whether the node agent lands (affinity, node selector, taints,
  cordons), and whether GPU metrics reach fleetops (an exporter DaemonSet, scraped by the collector's job or the
  annotation job, and its series on the keep-list).
- Judged from the chart itself, with `--values` merged over it the way Helm merges, so it follows your settings.
- When the node agent misses nodes, print the `nodeAgent` values that reach them. Lists replace in Helm, so the
  values keep the chart's own entries. The test checks that they round-trip.
- `--from DIR` for exported objects (review away from the cluster); `--json`; exit 1 on a failing check; MCP
  `run_command`.

## Non-goals

- Changing the chart so the collector keeps Gaudi and Neuron series. That needs the exporters' real pod labels and
  ports checked on real clusters. This PR makes the gap visible and measurable, and the chart fix is a follow-up.
- Free capacity. Pods' requests across the cluster are not read (that list is large). The check uses allocatable
  and says so.
- Admission policy engines (Kyverno, Gatekeeper) and the cluster's default pod security level. These cannot be read
  with ordinary permissions, so the check says it cannot tell.

## Design

```mermaid
flowchart TB
  CLI[aiinfra preflight] --> SRC{--from DIR?}
  SRC -->|no| K[kubectl version / get / auth can-i]
  SRC -->|yes| F[nodes.json, storageclasses.json, …]
  K --> PF[preflight]
  F --> PF
  CH[chart values.yaml + your --values] --> PF
  CC[collector.yaml: job regex, ports, keep-list] --> PF
  PF --> C1[cluster, permissions, storage, pod security, room, release]
  PF --> C2[per vendor: nodes, node agent reach, metrics reach]
  C2 --> SV[nodeAgent values that reach the missed nodes]
```

- The cluster reader is an interface (`version`, `list(kind)`, `namespace`, `canI`) with a kubectl implementation
  and a directory implementation, so tests and offline reviews share all of the logic.
- Scheduling follows Kubernetes rules: `nodeSelector` labels; `nodeSelectorTerms` OR'ed with their expressions AND'ed
  (`In`, `NotIn`, `Exists`, `DoesNotExist`, `Gt`, `Lt`); `NoSchedule` and `NoExecute` taints against tolerations (an
  empty key with `Exists` tolerates all); cordons.
- The collector rules are read from the chart's `collector.yaml` and anchored the way Prometheus anchors relabel
  regexes. A pod's `app;app.kubernetes.io/name` is matched as Prometheus joins `source_labels`.

## Alternatives

- Fold it into `aiinfra scan`. Scan is about one machine and needs no cluster permissions. Preflight needs a
  kubeconfig and a target namespace.
- Fold it into `aiinfra up`, or run it inside up.sh. It can be added there later, behind a flag. Run on its own, it
  can be handed to a cluster admin and run from MCP.
- `helm install --dry-run=server`. This needs helm, does the API server's admission but not pod security for
  DaemonSet pods (they are refused at pod creation), and says nothing about GPU coverage.

## Testing

`tests/preflight.test.mjs` uses the mixed fixture (two CPU, two H100, two MI300X, two Gaudi 3 and one trn2 node, with
exporter DaemonSets for three vendors). It covers:
- statuses and per-vendor results, with Neuron counting devices rather than cores;
- the printed values round-tripping until every node is reached;
- the collector rules read from the chart, including an unannotated Gaudi exporter and a widened keep-list;
- scheduling operators and tolerations, and quantities;
- storage cases (no default, named and missing, EKS with and without Auto Mode, a StorageClass taken by another
  namespace, two defaults, site mode);
- permissions denied or unknown, and a new namespace needing `create namespaces`;
- pod security of a new or privileged namespace, tainted nodes, an earlier release (ours and another's), an API server
  that does not answer, Kubernetes 1.20, and no accelerators;
- the kubectl reader issuing only `version`, `get` and `auth can-i` and never reading a Secret;
- the CLI's exit code, text and JSON, and its CLI and MCP registration.

## Risks

- Vendor exporters' DaemonSet names and labels differ by operator version. Detection matches names, labels and images
  loosely, and the message names the DaemonSet it judged, so a wrong match is visible.
- Instance-type labels are the suggested selector. On clusters where one instance type mixes GPU and CPU pools, the
  suggestion may be wider than needed (the node agent only reads, so a wider reach is harmless).
