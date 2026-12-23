# aiinfra kube-preflight: before a GPU cluster moves to Kubernetes v1.38

Kubernetes v1.38 was released on 2026-12-16. Some of its changes stop a component from starting; others change what
the cluster does without an error. `aiinfra kube-preflight` reads the files a cluster already has and reports, per
file and field, what v1.38 breaks or silently changes, before the upgrade.

```bash
aiinfra kube-preflight --target 1.38 \
  --file /etc/kubernetes/manifests/kube-apiserver.yaml \
  --file /etc/kubernetes/manifests/kube-controller-manager.yaml \
  --file /etc/kubernetes/manifests/kube-scheduler.yaml \
  --file /var/lib/kubelet/config.yaml \
  --file serving.yaml --file training-jobs.yaml \
  --nodes nodes.json            # kubectl get nodes -o json
```

It is read-only and offline: it calls no API server and runs no kubectl. `--json` gives the same report as data;
`--fail` exits 3 when a finding blocks the upgrade (for CI). The MCP server reaches it through `run_command`.

## Inputs

| Input | What is read |
|---|---|
| Static pod manifests (`/etc/kubernetes/manifests/*.yaml`), or any workload whose container runs `kube-apiserver`, `kube-controller-manager`, `kube-scheduler` or `kubelet` | `--feature-gates` (as `--feature-gates=A=true,B=false` or as two words; repeated flags are merged) and the API server's `--runtime-config` |
| kubeadm `ClusterConfiguration` | `apiServer`, `controllerManager` and `scheduler` `extraArgs`, as a map (v1beta3) or a list of `{name, value}` (v1beta4) |
| kubeadm `InitConfiguration` / `JoinConfiguration` | `nodeRegistration.kubeletExtraArgs` |
| `KubeletConfiguration` | `featureGates`, `memorySwap.swapBehavior` |
| A command line (a systemd drop-in's `ExecStart`, a `ps` listing) whose first word is one of the four binaries | its flags |
| Workload manifests: Pods, Deployments, StatefulSets, DaemonSets, Jobs, CronJobs, Services, APIServices, or a `kubectl get -o yaml` List | pod specs, Services, Jobs' `spec.scheduling`, `apiVersion` |
| `--nodes` (`kubectl get nodes -o json` or YAML) | node labels, for gang topology keys |

YAML (several documents per file) or JSON; `-` reads stdin once.

## Rules

Each finding names its rule (`id`), the file, the object, the field, what happens, what to do, and its source:
[v1.38 release](https://kubernetes.io/blog/2026/12/16/kubernetes-v1-38-release/) or
[v1.38 workload-aware scheduling](https://kubernetes.io/blog/2026/12/17/kubernetes-v1-38-workload-aware-scheduling/).

| id | severity | What v1.38 does | Source |
|---|---|---|---|
| `gate-removed` | error | Removes the gates `DynamicResourceAllocation`, `NodeSwap`, `SeparateTaintEvictionController`, `PodSchedulingReadiness`, `MatchLabelKeysInPodAffinity`, `RelaxedEnvironmentVariableValidation`, `CustomResourceFieldSelectors`, `CRDValidationRatcheting`, `ExecProbeTimeout`, `SystemdWatchdog`, `KubeletTracing`, `SupplementalGroupsPolicy` and `AggregatedDiscoveryRemoveBetaType`. The features remain; the switches are gone: "remove them from --feature-gates before upgrading". Whatever the value (`=false` too). GPU clusters running DRA drivers often set `DynamicResourceAllocation=true`: DRA stays on, the gate must go. | release |
| `gate-merged` | error | `PodGroupPreemptionPolicy` is merged into `GenericWorkload`. | workload-aware scheduling |
| `api-removed` | error | Removes `metrics.k8s.io/v1alpha1` and `apidiscovery.k8s.io/v2beta1`: manifests of those versions, an `APIService` registering them, and `--runtime-config` enabling them. | release |
| `ip-strict` | error | Strict IP and CIDR validation (`StrictIPCIDRValidation`, KEP 4858, stable) rejects leading zeros (`010.0.0.1`), IPv4-mapped IPv6 addresses (`::ffff:10.0.0.1`) and ambiguous CIDRs (host bits set, `10.1.2.3/16`) in a pod's `dnsConfig.nameservers` and `hostAliases[].ip`, and a Service's `clusterIP`, `clusterIPs` and `loadBalancerSourceRanges`. The advice gives the canonical CIDR. | release |
| `swap-none` | warning | On cgroup v2 nodes with `swapBehavior: LimitedSwap`, a Pod whose pod-level memory request equals its limit gets no swap. Raised only when a given `KubeletConfiguration` has `LimitedSwap`; quantities are compared by value (`8Gi` = `8192Mi`). | release |
| `gang-dropped` | error | Workload-aware scheduling (gang scheduling of a Job's `spec.scheduling`) is beta and opt-in. It needs `--runtime-config=scheduling.k8s.io/v1beta1=true` on the API server; `GenericWorkload` on the API server, controller manager and scheduler; `WorkloadWithJob` on the API server and controller manager; and `TopologyAwareWorkloadScheduling` on all three when the Job has topology constraints. "When a feature gate is disabled, kube-apiserver silently drops the compiled fields that depend on that gate": the pods are placed one by one. `AllBeta=true`, `api/beta=true` and `api/all=true` count as on; an explicit `=false` wins. | workload-aware scheduling |
| `gang-partly-checked` | info | Some control-plane components were given and others not: the missing ones are named. | workload-aware scheduling |
| `gang-unchecked` | info | Jobs with `spec.scheduling` but no control-plane file: the gates could not be checked. | workload-aware scheduling |
| `gang-min-count` | error | `schedulingPolicy.gang.minCount` missing, or not a positive whole number. | workload-aware scheduling |
| `gang-unreachable` | warning | `minCount` above the most pods the Job runs at once (its `parallelism`, default 1, capped by `completions`). | workload-aware scheduling |
| `gang-topology-key` | warning | A `schedulingConstraints.topology[].key` that no node in `--nodes` carries as a label. | workload-aware scheduling |

The verdict is `blocked` with any error, `review` with warnings only, else `ready`.

## Not checked

- **Deployments with gang scheduling.** v1.38 adds an alpha Deployment integration (gate `WorkloadWithDeployment`,
  which requires `GenericWorkload`; gang scheduling on a Deployment requires the `Recreate` strategy). Its field shape
  was not confirmed from the posts, so Deployments are not checked for it.
- CronJob children: v1.38 no longer creates Workload or PodGroup objects for owned Jobs that omit `spec.scheduling`;
  nothing to check in the files.
- Everything else in v1.38 (69 enhancements): kubectl's removed `KUBECTL_REMOTE_COMMAND_WEBSOCKETS` and
  `KUBECTL_PORT_FORWARD_WEBSOCKETS`, kuberc's `name` alias, the new kubelet certificate key algorithm fields, and more.
  Read the release post.

## Caveats

- **"Will not start"**: the release post says to remove the gates before upgrading; that a component refuses an
  unrecognised gate at startup is Kubernetes' general behaviour, not restated in the post.
- **`gang-unreachable`** is an inference from the semantics ("places all 8 Pods in a single rack, or none of them"): a
  gang larger than what the Job runs at once cannot form.
- Parts of both posts were read as summaries; the rules above use only what was quoted or confirmed. Field names come
  from the posts' examples (`spec.scheduling.schedulingPolicy.gang.minCount`,
  `spec.scheduling.schedulingConstraints.topology[].key`).
- Only `--target 1.38` is checked today.
- The files are what is checked: a flag set some other way (a wrapper script, an environment file the manifest does not
  show) is not seen. Feed every control-plane node's manifests when they differ.
