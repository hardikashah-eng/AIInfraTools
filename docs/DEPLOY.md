# Deploy the service stack anywhere

One Helm chart ([deploy/helm/aiinfratools](../deploy/helm/aiinfratools)) runs the AIInfraTools services on any
Kubernetes cluster. One script picks the target and does the rest. No GPUs are needed for the services themselves.

| What | Where it runs |
| --- | --- |
| **fleetops**: the store, the ingest endpoints (Prometheus remote_write, OTLP) and the read API | one pod, a persistent volume (50Gi by default) |
| **Grafana**, with the fleetops data source and dashboard provisioned | one pod |
| **The pages**: the landing page, FleetScope (`/fleetscope/`), the Inference Sizer (`/sizer/`) | one pod (nginx, static files) |
| **A collector**: Prometheus in agent mode. It finds the GPU exporters on the cluster (NVIDIA dcgm-exporter, GKE's managed DCGM, AMD's device metrics exporter), vLLM (llm-d's prefill and decode pods, KServe's) and LiteLLM. It sends fleetops only the series it reads, without LiteLLM's per-user, per-key and per-team labels | one pod |
| **A node agent** on every GPU node (DaemonSet): every 5 minutes, the kernel log (XIDs, AER, NVLink, OOM kills), `nvidia-smi -q` or `amd-smi` (GPU UUIDs, PCI addresses, serials, driver) and the NIC and InfiniBand counters, sent to fleetops. This is what lets [`fleetops logs`](../fleetops/docs/LOGS.md) tie a kernel fault to the GPU and the pod that held it | one pod per GPU node |
| **fleetops following the cluster** (`--watch-k8s`): pods and events as they change, nodes and Dynamic Resource Allocation objects every 2 minutes, with a get, list and watch ClusterRole, so every GPU is tied to the pod that held it, from start to end, and NotReady, evictions and BackOffs line up with GPU faults. A site that joins a hub runs this as its own pod, the **cluster watcher**, and sends to the hub | in the fleetops pod; one pod on a site |

The CLIs and the MCP server stay on your laptop (`npx aiinfra-tools …`); they don't need a deployment.

## From the browser

The [deploy page](https://hardikashah-eng.github.io/AIInfraTools/deploy/) (`site/deploy/` in the repository) walks
through the choices below and writes the exact commands:
- a hub or a site joining one, and where it runs (an existing cluster, GKE, EKS, AKS, or one machine with Docker);
- every option `up.sh` takes for that target, checked the way `up.sh` checks it;
- a chart values file (storage, retention, tokens Secret, node agent runtime class, Ingress) to download;
- the token step for a site;
- `aiinfra doctor` to verify, how the next sites join, and `down.sh` to remove it.

It runs nothing and sends nothing: it only writes text. Never type a token into it. A site's commands read the hub
token from `AIINFRATOOLS_HUB_TOKEN`, so it stays out of shell history.

The page's options come from `site/deploy/options.mjs`. `tests/deploy-wizard.test.mjs` checks them against `up.sh`,
`down.sh`, `bin/up.mjs`, `bin/doctor.mjs` and the chart's `values.yaml`, and runs every command the page writes
through `up.sh`'s own option parsing. A flag added to the scripts and not to the page fails the tests.

## One command

```bash
npx aiinfra-tools scan      # first, if you like: what this machine has, and which install fits it
npx aiinfra-tools up        # a Kubernetes cluster if kubectl reaches one, else Docker on this machine
npx aiinfra-tools doctor    # is every signal arriving, from every GPU node? (--k8s on a cluster)
```

`aiinfra up` picks the target from what the machine has (`--detect` says which, and why) and runs the matching
`deploy/cloud/up.sh` below, options and all. `aiinfra doctor` then checks, read-only:

| Check | Fine when | The fix it prints otherwise |
| --- | --- | --- |
| fleetops answers, the token works | `/healthz`, then `/api/summary` with the admin token | port-forward, logs, where the token is |
| GPU metrics (the collector) | a sample in the last 10 minutes | collector logs; start a GPU exporter |
| GPU inventory (the node agent) | `nvidia-smi` or `amd-smi` records in the last hour | node agent logs; pod security |
| Kernel log | kernel lines kept | `nodeAgent.kernelLog` |
| Kubernetes | read in the last 15 minutes | `fleetops.watchKubernetes`, RBAC |
| Coverage | every GPU node in every feed | the nodes a feed misses, by name |

It finds the server and token itself: with `--k8s` it port-forwards to the `fleetops` Service and reads the admin
token from the `fleetops-tokens` Secret (never printed); on a single machine it reads the installer's tokens file.
`--url` and `--token` (or `FLEETOPS_TOKEN`) say otherwise. Exit 1 when something is broken, so it fits a CI job.

### Look around first: `aiinfra up --demo`

`npx aiinfra-tools up vm --demo` (or `up k8s --demo`) installs a hub and fills it with synthetic data, so Studio, Grafana
and the CLI have something to show on a machine with no GPUs: a small fleet's last day, with one GPU fault behind a
burst of failed jobs, and a week of three training jobs that each lose GPU-hours for a different reason. Every record
that has no source of its own says `demo`.

- A demo hub collects nothing: no collector, no node agent, no reading the cluster. `aiinfra doctor` says it is a demo.
- It never mixes with real data. It is refused where a real install runs, and loads only into an empty store.
- To install for real, remove it first: `aiinfra down vm && docker volume rm fleetops_fleetops-data`, or
  `aiinfra down k8s` (which deletes its volume), then `aiinfra up` without `--demo`.

### Before installing on a cluster: `aiinfra preflight`

`aiinfra preflight --namespace NS` reads the cluster that `aiinfra up k8s` would install into, and says what would
fail or go quiet after the install. It runs `kubectl version`, `kubectl get` and `kubectl auth can-i`, reads no Secret
and changes nothing. It exits 1 when a check would fail the install.

| Check | Fails or warns when |
| --- | --- |
| Cluster | the API server does not answer; Kubernetes older than 1.21 |
| Permissions | you cannot create what the chart makes, or lack the reads its two read-only ClusterRoles grant (Kubernetes refuses those) |
| Storage | no default StorageClass, or `fleetops.persistence.storageClass` does not exist; `--platform eks` without EKS Auto Mode's storage driver |
| Pod security | the namespace enforces `baseline` or `restricted`, which refuses the node agent (root with `CAP_SYSLOG`, host network) |
| Room | no node that nothing keeps off can hold the largest pod (by allocatable, not free) |
| Release | the chart's cluster-wide names already belong to another release |
| Each accelerator vendor | the node agent misses some of its nodes (affinity, taints), or its GPU metrics will not reach fleetops: no exporter, an exporter the collector does not scrape, or series the collector drops |

The last row comes from the chart itself (`nodeAgent.affinity`, `nodeAgent.tolerations`, the collector's scrape
jobs and keep-list) with your `--values` files merged over it, so it follows your settings. When the node agent misses
nodes, preflight prints the `nodeAgent` values that reach them. Today's chart collects NVIDIA and AMD GPU metrics;
Intel Gaudi and AWS Neuron nodes show up here with the reason. `--from DIR` reads the same objects from files
(`kubectl get nodes -o json > nodes.json` and so on), for a review away from the cluster;
`tests/fixtures/preflight/mixed` is an example.

### Before installing: `aiinfra scan`

`aiinfra scan` is the installer's first screen. It looks at this machine and changes nothing:

| It looks for | How | Why it matters |
| --- | --- | --- |
| Accelerators of every vendor | `nvidia-smi`, `amd-smi`, `hl-smi` (Intel Gaudi), `neuron-ls` (AWS Trainium and Inferentia), `xpu-smi` (Intel GPUs), `/dev/accel*` (Cloud TPU) | a GPU server install; each model is matched to the sizer's chip |
| Kubernetes | `kubectl config` and `kubectl version` against the current context | an existing-cluster install |
| Docker | `docker info` | the single-machine stack, or fleetops as a user service without it |
| Cloud CLIs | `gcloud`, `aws`, `az`, from their local configuration only | `aiinfra up gcp`, `aws` or `azure` for a new cluster |
| Services on this machine | a GET to the usual port of dcgm-exporter, AMD's and Gaudi's exporters, neuron-monitor, Prometheus, vLLM, SGLang, LiteLLM, Langfuse, Grafana and fleetops, recognised by what each answers | what the tools will read once installed, and whether fleetops is already here |

Then it ranks installer v1's three installs and prints the command for each: an **existing cluster** (`aiinfra up
k8s`) when kubectl reaches one, **one GPU server** (`aiinfra up vm`, or `fleetops/install/install.sh` without Docker)
when an accelerator answers, and the **laptop demo** (`aiinfra demo`), which always fits. When fleetops already answers
it says to run `aiinfra doctor` instead. `--json` gives the same as data; agents can run it through the MCP server,
because it only reads. Services are looked for on `127.0.0.1`; `--host` names another machine.

### Review before it runs: `aiinfra plan`

`aiinfra plan` (or `aiinfra up … --plan FILE`) writes down what `aiinfra up` would do here, and does none of it. It
takes the same target and options as `aiinfra up`, reads the chart and your `--values` files, and asks kubectl or
Docker which target fits. The plan lists:

| Part | What it says |
| --- | --- |
| Steps | each step in order, marked `[changes]` or `[reads]`: create the cluster or use it, add a kubeconfig context, `helm upgrade --install` with every `--set` and `-f` |
| Runs | each Deployment, CronJob and DaemonSet with its image and requests from `values.yaml` with your `--values` files merged over it (Kubernetes targets, as helm merges them), the total, the per-GPU-node agent and the volume |
| Kubernetes permissions | the chart's cluster-wide read-only rules |
| Privileges, egress | the node agent's one capability and host network; which registries the nodes pull from; where a site sends |
| Billed | what the cloud bills for what is created (a new cluster, the store's disk), without guessing a price |
| Undo | the `down.sh` command that removes it |
| Read first | what would stop or surprise you (no kubectl context, Autopilot without the node agent, a public address) |

```bash
npx aiinfra-tools up k8s --namespace ai --plan plan.json   # writes plan.json, runs nothing
npx aiinfra-tools up --from-plan plan.json                 # runs exactly that command
```

`--from-plan` takes no other option: everything is in the plan. It refuses (exit 3) when the chart, a values file,
kubectl's current context or the tool's version changed since the plan was written, or the plan is older than seven
days. A hub token is never written into a plan; for a site, `--from-plan` reads it from `AIINFRATOOLS_HUB_TOKEN`.
Agents can make a plan through the MCP server, because it only reads; only a person runs `up`.


| Target | Command | What it makes |
| --- | --- | --- |
| Google Cloud | `deploy/cloud/up.sh gcp` | a GKE Autopilot cluster (`aiinfratools`, us-central1) if missing, then the chart |
| AWS | `deploy/cloud/up.sh aws` | an EKS Auto Mode cluster with eksctl (us-east-1) if missing, then the chart |
| Azure | `deploy/cloud/up.sh azure` | a resource group and a one-node AKS cluster (free tier, eastus) if missing, then the chart |
| A neocloud's Kubernetes (CoreWeave, Nebius, Lambda, Crusoe, …), on-prem, k3s, any cluster | `deploy/cloud/up.sh k8s` | the chart, in the cluster `kubectl` points at |
| A single machine (a bare GPU server or VM) | `deploy/cloud/up.sh vm` | fleetops and Grafana with Docker Compose |

Run it from the cloud's browser shell, which already has the CLI signed in. Google Cloud Shell and Azure Cloud Shell
also have `kubectl` and `helm`. In AWS CloudShell, `up.sh` installs `helm` and `eksctl` into `~/.local/bin` and checks
their checksums.

[![Open in Cloud Shell](https://gstatic.com/cloudssh/images/open-btn.svg)](https://shell.cloud.google.com/cloudshell/editor?cloudshell_git_repo=https%3A%2F%2Fgithub.com%2Fhardikashah-eng%2FAIInfraTools&cloudshell_tutorial=deploy%2Fcloud%2FTUTORIAL-gcp.md&shellonly=true)
&nbsp; Google: clones the repository into Cloud Shell and opens a short walkthrough.

[![Launch Azure Cloud Shell](https://learn.microsoft.com/azure/cloud-shell/media/embed-cloud-shell/launch-cloud-shell-1.png)](https://shell.azure.com/bash)
&nbsp; Azure, and [AWS CloudShell](https://console.aws.amazon.com/cloudshell/home): these shells open empty. Paste:

```bash
git clone https://github.com/hardikashah-eng/AIInfraTools && cd AIInfraTools && deploy/cloud/up.sh azure   # or aws
```

When it finishes, it prints how to open Grafana and the pages, and where the tokens are. Common options:

| Option | Meaning |
| --- | --- |
| `--cluster NAME`, `--region R` (`--location L`, `--resource-group G` on Azure), `--project P` | where; defaults above |
| `--use-existing` | install into a cluster that exists; never create one |
| `--expose private` (default) | nothing outside the cluster: `kubectl port-forward` |
| `--expose internal` | load balancers on the private network (GKE, EKS and AKS annotations set for you): for a hub that other sites reach over VPN or interconnect |
| `--expose public` | internet-facing load balancers. fleetops needs a token and Grafana a password, but put TLS in front (an Ingress, below) |
| `--site NAME` | this cluster's name on its records (default: the cloud and region, or the kubectl context) |
| `--image-tag TAG` | the images of the chart's release (default), `main` for the latest commit, or `sha-…`. On a cluster, a clone of `main` takes its own commit's images (`sha-…`), since its chart can need more than the last release has; a branch or local commits take `main` |
| `--values FILE` | any other chart value ([values.yaml](../deploy/helm/aiinfratools/values.yaml)): storage class, store size, an Ingress, node selectors |
| `--no-node-agent` | no node agent (on GKE Autopilot it is off anyway: Autopilot allows neither host networking nor `CAP_SYSLOG`) |
| `--demo` | a new hub filled with synthetic data, to look around; nothing real is collected ([above](#look-around-first-aiinfra-up---demo)) |
| `--dry-run` | print what would run; change nothing |

`deploy/cloud/down.sh <target>` removes it. It deletes the store's volume first, so the cloud disk doesn't outlive the
cluster and keep billing (`--keep-data` keeps it), then deletes the cluster if `up.sh` made it (`--keep-cluster`
keeps it). On `k8s` it only uninstalls; on `vm` it stops the containers and keeps their volumes.

### Neoclouds and on-prem

Get the cluster's kubeconfig from the provider's console or your admin, check that `kubectl get nodes` works, then
`deploy/cloud/up.sh k8s`. Two things vary from cluster to cluster:

- **Storage.** The store uses the cluster's default StorageClass. If there is none, or you want another one, pass a
  values file with `fleetops: { persistence: { storageClass: <name> } }`.
- **Load balancers.** Without a cloud load balancer (on-prem without MetalLB, say), keep `--expose private` or use an
  Ingress. `ingress.hosts.fleetops`, `.grafana` and `.web` each get a rule, and `ingress.tls.secretName` adds TLS.

For a GPU server with no Kubernetes (a Lambda or Hyperstack instance, a box in a lab), `up.sh vm` runs, in Docker:
- fleetops, Grafana and the pages (`:8080`: the Inference Sizer at `/sizer/`, FleetScope at `/fleetscope/`);
- a collector for this machine's GPUs, sending to that fleetops.

When it joins a hub (below), it runs only the collector. fleetops listens on 9400, which is also dcgm-exporter's
default port. When 9400 is taken, `up.sh vm` moves fleetops to the next free port (9410, …) and says so. Run it again
and it keeps that port; `--port P` picks one yourself.

The collector reads a GPU exporter on the machine: NVIDIA's dcgm-exporter on `:9400` or AMD's device metrics exporter
on `:5000`. `up.sh vm` doesn't install one. When none answers, it prints the command that starts dcgm-exporter.

The collector also reads vLLM on `:8000` and LiteLLM on `:4000`. Point it elsewhere with `--vllm HOST:PORT[,…]` and
`--litellm HOST:PORT[,…]`, or turn either off with `none`. fleetops turns their counters into records, one per minute or
longer:
- **`serving` records, from vLLM:** request rate, prompt and output sizes, TTFT and TPOT p50 and p99, KV-cache use.
- **`gateway` records, from LiteLLM:** rate, failures, token sizes, the share of prompt tokens served from cache,
  spend, TTFT and latency, and the prefix breaks AIInfraTools' LiteLLM plugin counts.

Grafana's fleetops dashboard shows both.

To check the install end to end, run `deploy/cloud/check.sh vm`. It confirms that:
- fleetops answers and refuses requests without a token;
- every Grafana plugin supports the running Grafana, its data source is healthy, and its dashboard is there;
- the pages load;
- the collector runs without errors;
- the GPU exporter answers;
- GPU records from this machine reached fleetops in the last 5 minutes, and, when vLLM or LiteLLM answers here, their
  records too.

CI runs the same install and check on every change to the deploy files.

## Hybrid: one hub, many sites

```
   on-prem (k8s)            neocloud (k8s)           GPU server (vm)
   collector ──┐            collector ──┐            collector ──┐
   site=onprem-sd           site=coreweave-east      site=lab-1
               └──── HTTPS remote_write, bearer token, X-Fleetops-Site ────┐
                                                                            ▼
                     hub (any target): fleetops + Grafana + pages + its own collector
```

Each site sends its GPU exporter series to one hub. A site only needs **outbound** HTTPS to the hub; nothing connects
into a site. Each request carries the header `X-Fleetops-Site: <site>`, and fleetops stamps it on the records, so
FleetScope, the root-cause tools and Grafana can tell sites apart. If the hub is unreachable, a site's collector keeps what it
couldn't send in its write-ahead log (up to 2Gi on Kubernetes) and resends it when the hub is back; a long outage
loses the oldest data.

1. **The hub**: any target, reachable from the sites. `deploy/cloud/up.sh gcp --expose internal` (sites on a VPN or
   interconnect), or an Ingress with TLS for sites that come over the internet. `up.sh` prints the hub URL when it
   has a load balancer.
2. **The collector token** (ingest only; it can't read):
   `kubectl -n aiinfratools get secret fleetops-tokens -o jsonpath='{.data.collector}' | base64 -d`
3. **Each site:**

   ```bash
   export AIINFRATOOLS_HUB_TOKEN=fo_…        # keeps the token out of your shell history
   deploy/cloud/up.sh k8s --site onprem-sd --hub https://fleetops.example.com       # a Kubernetes site
   deploy/cloud/up.sh vm  --site lab-1     --hub https://fleetops.example.com       # a single server
   ```

   On Kubernetes, a site runs the collector (Prometheus in agent mode), the cluster watcher (pods, events, nodes and
   DRA objects, read-only) and the node agents. Upgrade the hub before its sites. On a VM, it runs one Docker container that scrapes `127.0.0.1:9400` (dcgm-exporter) and `:5000` (AMD).

For a hub with a private CA, set `collector.hub.caSecret.name` to a Secret holding `ca.crt`. A collector sending to
something other than this chart's fleetops can send the same header itself: Prometheus `remote_write.headers`, or the
OpenTelemetry collector's `headers`.

## Terraform

For infrastructure as code. Each folder is a root module: a cluster plus the chart, through a shared module
([modules/aiinfratools](../deploy/terraform/modules/aiinfratools)).

| Folder | Makes | Apply |
| --- | --- | --- |
| [gcp](../deploy/terraform/gcp) | GKE Autopilot cluster | `terraform apply -var project=P` |
| [aws](../deploy/terraform/aws) | VPC (one NAT gateway) and EKS Auto Mode cluster | `terraform apply` |
| [azure](../deploy/terraform/azure) | resource group and AKS (one node, free tier) | `terraform apply -var subscription_id=$(az account show --query id -o tsv)` |
| [existing-cluster](../deploy/terraform/existing-cluster) | nothing: installs into a cluster you have (neocloud, on-prem, any cloud) | `terraform apply -var context=CTX` |

Each root takes `expose`, `site`, `image_tag` (empty: the chart's release), `hub_url` and `hub_token`, so a hybrid fleet is one apply per site.
`terraform destroy` removes the release, its volume and the cluster. The `.gitignore` there keeps state and
`*.tfvars` out of git; use a remote backend for anything shared.

## Images

`ghcr.io/hardikashah-eng/aiinfratools-fleetops`, `…-web` and `…-grafana`, for linux/amd64 and linux/arm64. The
[images workflow](../.github/workflows/images.yml) pushes them on every commit to main (`main`, `sha-…`) and for every
release (`0.8.1`, `latest`). The chart installs the images of its own release unless `image.tag` says otherwise. The collector uses its upstream image (`prom/prometheus`).

`…-grafana` is Grafana with the Infinity data source plugin baked in ([Dockerfile](../deploy/grafana/Dockerfile)), so
nothing is downloaded from grafana.com when it starts. Its tag names both versions (`11.6.16-4.1.8`), not the release.
To run another Grafana, set `grafana.image` to a full reference (with a `/`); for a plain `grafana/grafana` also set
`grafana.plugins: "yesoreyeram-infinity-datasource 4.1.8"`, which it downloads at start. `up vm` falls back to that by
itself when it cannot pull ours.

### The chart, without the repository

From the first release after 0.8.1 each release also publishes the Helm chart as an OCI artifact, signed like the
images, for Argo CD, Flux or plain Helm:

```bash
helm install aiinfratools oci://ghcr.io/hardikashah-eng/charts/aiinfratools --version VERSION \
  --namespace aiinfratools --create-namespace --set site=my-cluster
```

`aiinfra up k8s` does not need it: the npm package carries the chart of its own release.

- **Air-gapped or sovereign.** `aiinfra airgap` does this for you (below).
- **Private registry.** Set `imagePullSecrets`.

### Verify an image

Every image the workflow pushes (from the first release after 0.7.0, and every `main` build from this change on) is
signed by digest with [cosign](https://docs.sigstore.dev/cosign/verifying/verify/), without a key: the images
workflow gets a short-lived Sigstore certificate for its GitHub Actions identity, and the signature is recorded in
Sigstore's public transparency log. The workflow verifies each image before its run passes. To check one yourself
with cosign 3 or later ([install](https://docs.sigstore.dev/cosign/system_config/installation/)):

```bash
TAG=v0.8.0   # a release
cosign verify "ghcr.io/hardikashah-eng/aiinfratools-fleetops:${TAG#v}" \
  --certificate-identity "https://github.com/hardikashah-eng/AIInfraTools/.github/workflows/images.yml@refs/tags/$TAG" \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Use `aiinfratools-web` for the pages image. For a `main` or `sha-…` image, the identity ends in `@refs/heads/main`. A
tag can be moved, so for a deployment pin the digest that `cosign verify` checked (`…-fleetops@sha256:…`); the
signature is on the multi-platform index, which names both architectures' manifests by digest (verify the tag or the
index digest, not one platform's manifest). To enforce signatures in the cluster, a policy controller (Sigstore's
policy-controller, Kyverno) can require the same identity and issuer. The binaries are signed the same way: [BINARIES.md](BINARIES.md#verify-a-download).

### Air-gapped and sovereign clusters: `aiinfra airgap`

```bash
npx aiinfra-tools airgap --registry registry.corp.example/aiinfra --out airgap/
```

It reads the chart (its values, `Chart.yaml` and templates) and writes four files to review and carry across. It pulls,
pushes and installs nothing.

| File | What it is |
| --- | --- |
| `bundle.json` | every image: where it comes from, its name in your registry, what runs it; the chart package; optional exporters |
| `mirror.sh` | `pull` on a machine with internet access: pulls, saves `images/*.tar`, packages the chart, writes `SHA256SUMS`. `push` on the private side: checks the sums, loads and pushes |
| `values-airgap.yaml` | `image.registry` and `collector.image` in your registry, fleetops kept in-cluster |
| `SECURITY-SHEET.md` | one page for the security review: what runs, ports, egress before and after, every ClusterRole rule, privileges, what is stored |

The sheet's permissions and ports are read from the templates, and the tests fail when the chart gains an image, a
rule, a port or a values key the bundle doesn't carry. `--tag` picks another release (default: the chart's).

## Security

- **Private by default.** ClusterIP services; reaching them needs your kubectl credentials.
- **Tokens.** The chart makes three tokens once and keeps them across upgrades, in the Secret `fleetops-tokens`:
  - `admin`;
  - `collector`, which can only ingest;
  - `grafana`, which can only read.

  fleetops mounts only their SHA-256 hashes. To keep the tokens themselves out of the cluster, make them with
  `fleetops/install/install-k8s.sh --dry-run` and pass `tokens.existingSecret`.
- **Grafana.** Its admin password is random, in the Secret `grafana-admin`.
- **Pods.** Every pod runs as non-root with a read-only root filesystem and no capabilities, except the node agent.
  The collector's ClusterRole can only get, list and watch pods and nodes; fleetops' can only get, list
  and watch nodes, pods and events, and get and list DRA objects (`fleetops.watchKubernetes: 0` removes it). On a site
  the cluster watcher has the same role instead (`clusterWatcher.enabled: false` removes it).
- **The node agent** reads, never writes: read-only root filesystem, `/sys` mounted read-only, no service account
  token, no privilege escalation. Two settings need more, and each can be turned off:
  - `nodeAgent.kernelLog` (default on) runs it as root with every capability dropped except `CAP_SYSLOG`, which reading
    the kernel log needs;
  - `nodeAgent.hostNetwork` (default on) puts it on the host network to read the host's NIC counters.

  Pod Security's `baseline` and `restricted` levels refuse both, so the namespace needs
  `pod-security.kubernetes.io/enforce: privileged`, as the GPU Operator's own namespace has. With both off, the agent
  still sends GPU inventory and InfiniBand counters as a non-root user. `nodeAgent.nvidiaSmi` sets
  `NVIDIA_VISIBLE_DEVICES=all`, so the NVIDIA container runtime mounts `nvidia-smi` without allocating a GPU.

## What CI checks

The [deploy workflow](../.github/workflows/deploy.yml) runs on every PR that touches these files:

- the chart, linted and rendered for every platform, both exposure types, site mode and an Ingress;
- every Terraform root, formatted and validated;
- the scripts, shellchecked;
- a hybrid install on kind:
  - a hub installed with `up.sh k8s`;
  - a second site sending to it;
  - records from a stand-in GPU exporter arriving at the hub, tagged with each site;
  - Grafana and the pages answering;
  - `down.sh` removing both.

Creating real GKE, EKS and AKS clusters is not part of CI, because it costs money and needs cloud credentials. The
first run on each cloud should be recorded in [RESULTS.md](RESULTS.md).
