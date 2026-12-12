# `aiinfra scan`: the installer's first screen

Date: 2026-12-12 · Status: proposed (draft PR) · Area: installer v1 (`bin/`, `mcp/`)

## Problem

`aiinfra up` (#164) picks one target with two yes/no checks: does kubectl reach a cluster, and does Docker run.
When neither is true it prints four options and stops. It doesn't say what the machine has, so a person on an AMD,
Gaudi or Trainium box has no way to tell whether the tools will see the accelerators, what is already running there,
or which of the three installs in the installer v1 plan (laptop demo, one GPU server, an existing cluster) fits. The
deploy page (#181) writes commands for a choice the person has already made. Nothing helps them make that choice.

## Goal served and the competitive gap

The roadmap's Month 1 calls for installer v1 to cover a laptop demo, one GPU server and an existing cluster. One-click
installs start by finding out what is there. Each vendor's own installer looks only for its own hardware:

- The NVIDIA GPU Operator needs Node Feature Discovery and labels nodes by NVIDIA's PCI vendor ID. Its driver pod finds
  a preinstalled driver. It is NVIDIA-only and runs once the install has already been chosen.
  https://docs.nvidia.com/datacenter/cloud-native/gpu-operator/latest/getting-started.html
- The AMD GPU Operator needs the NFD and Kernel Module Management operators installed first, and its check is a pod
  that asks for one GPU. https://docs.redhat.com/en/documentation/openshift_container_platform/4.21/html/hardware_accelerators/amd-gpu-operator
- The Intel Gaudi Base Operator runs six Gaudi-only DaemonSets (driver, device plugin, metric exporter and others).
  https://docs.habana.ai/en/latest/Orchestration/Gaudi_Kubernetes/Intel_Gaudi_Base_Operator_for_Kubernetes.html

None of them looks across vendors before installing, or says which install fits a machine. A mixed-vendor enterprise or
neocloud wants one read-only look first. That fits this repo's goal of being the most hardware-agnostic option.

## Goals

- One read-only command that lists accelerators from NVIDIA, AMD, Intel Gaudi, AWS Neuron, Intel GPUs and Cloud TPU,
  using each vendor's own list command. Each model is matched to the sizer's registry id, so the chip can be sized next.
- Kubernetes (context, contexts, reachability), Docker, and signed-in cloud CLIs, read from local config only.
- The local services the tools read, each recognised by what it answers, not by its port alone.
- Installer v1's three installs, ranked, each with why, the exact command, and what it needs when it doesn't fit.
- `--json` for scripts, and the command exposed through the MCP server, because it only reads.

## Non-goals

- Installing, starting or configuring anything. `aiinfra up` still does the install; scan only advises.
- Scanning a network. Services are looked for on one host (127.0.0.1 unless `--host`), on fixed, well-known ports.
- Calling a cloud API. Cloud sign-in is read from local CLI config.
- Checking driver versions against a support matrix (follow-up).

## Design

`bin/scan.mjs` exports pure functions over an injectable `probe` (`has`, `run`, `exists`, `list`, `env`, `get`,
`machine`). Only the default probe has side effects:

- `accelerators(p)` runs `VENDOR_PROBES`, one entry per vendor: the tool, its list arguments, and a parser. It groups
  devices by model, records the driver where the tool prints one, and matches each model with `accelerators.js`
  `match()`. A tool that is installed but fails is reported under `tried` with its first error line, never counted.
  JSON parsers look for the model's key anywhere in the output (`market_name` or `product_name`), because
  `amd-smi`'s shape changes between releases. Cloud TPU is found from `/dev/accel*` plus `TPU_ACCELERATOR_TYPE`.
- `kubernetes(p)` runs `kubectl config current-context` and `get-contexts`, then `kubectl version
  --request-timeout=8s`.
- `docker(p)` and `clouds(p)` run `docker info`, `gcloud config get-value account`, `aws configure list-profiles` and
  `az account show`. All of these read local state.
- `services(p)` sends one GET per URL, cached by URL. vLLM and neuron-monitor share `:8000/metrics`; Langfuse and
  Grafana share port 3000 and are told apart by their health bodies. fleetops is checked on 9400 and on 9410, where
  `up.sh vm` moves it when dcgm-exporter holds 9400.
- `profiles(scan)` ranks the installs in this order. **cluster** fits when kubectl reaches a cluster. **gpu-server**
  fits when an accelerator answers: with Docker it runs `aiinfra up vm` from a checkout, or `git clone … && up.sh vm`
  from the npm package, as `bin/up.mjs` requires. Without Docker it runs fleetops' user-service installer.
  **laptop-demo** always fits. When fleetops already answers, nothing is recommended and the next step is `doctor`.

```mermaid
flowchart LR
  subgraph probes[read-only probes]
    V[nvidia-smi · amd-smi · hl-smi · neuron-ls · xpu-smi · /dev/accel*]
    K[kubectl config / version]
    D[docker info]
    C[gcloud · aws · az local config]
    S[GET :9400 :5000 :41611 :8000 :9090 :30000 :4000 :3000 :9410]
  end
  V --> A[accelerators → registry ids]
  K & D & C & S --> F[facts]
  A --> F --> P[profiles: cluster · gpu-server · laptop-demo]
  P --> T[text / --json]
  P -. command .-> UP[aiinfra up k8s / vm · aiinfra demo]
  T -. MCP run_command .-> AG[agents]
```

Wiring: `TOOLS.scan` in `bin/aiinfra.mjs`, and `scan: RUN` in `mcp/catalog.mjs`. `up` is still excluded from MCP and
`doctor` stays RUN. `aiinfra up` now points to `scan` when it can't pick a target.

## Alternatives considered

- **Extend `aiinfra up --detect`.** `--detect` answers one question for a command that then installs. A separate
  read-only command can go to agents through MCP, which `up` never should.
- **Read PCI vendor IDs from `/sys/bus/pci`.** This works without vendor tools, but it can't name the model or the
  driver, and the vendor tool is what the node agent and gpu-health will need anyway. It is a possible fallback.
- **Run it in the browser (deploy page).** A page can't see the machine. The page and scan complement each other, and
  the scan output links to the page.

## Testing

`tests/scan.test.mjs` (7 tests):

- Each vendor's output shape is parsed, grouped and matched (H100, L4, MI300X, MI325X, TPU v6e). A failing
  `nvidia-smi` is reported, not counted.
- Kubernetes, Docker and cloud states are covered. Cloud checks run only local-config commands.
- Services are recognised by their bodies. Each URL is fetched once, only on the named host, and IPv6 hosts are
  bracketed.
- Every profile branch is covered (cluster, server with Docker, from npm, without Docker, laptop, already installed).
- Text and `--json` output; only list and version commands run; `TOOLS` and the MCP catalog are wired.
- The real CLI runs with stand-in `hl-smi` and `amd-smi` on PATH.

The root suite (including MCP coverage), schemas and ESLint all pass.

## Risks and follow-ups

- Vendor output formats drift. Parsers are defensive, and a parse that finds nothing reports nothing rather than
  failing. The JSON keys for `neuron-ls` and `xpu-smi` came from their documentation, not from real hardware.
- Gaudi 3, Trainium and Crescent Island get registry ids once the sizer's estimated chips land (#184).
- `--host` lets a caller point the GETs at another machine, on fixed ports, read-only. A future MCP-side restriction
  to loopback is possible.
- Follow-ups:
  - feed `scan --json` into the deploy page as prefilled answers;
  - have `aiinfra up` call `scan` for its pick;
  - check driver and runtime versions against each vendor's support matrix;
  - add a SambaNova probe once its node tooling is documented.
