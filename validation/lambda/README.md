# Private infrastructure qualification on Lambda

This is a release qualification lab, not an enterprise adoption claim. It extends the reported Nov 30 A100 run with reproducible evidence and explicit failure/unknown states. See [v0.5.2 results](../../docs/RESULTS.md) and [issue #106](https://github.com/hardikashah-eng/AIInfraTools/issues/106).

## One command on a Lambda GPU VM

Provision a **disposable** Linux GPU VM yourself (A100 40 GB recommended for the Llama comparison). Install Git, Python 3.10+, Node 22+, Docker with Compose v2, NVIDIA drivers and NVIDIA Container Toolkit, curl and OpenSSL. Use an account with Docker permission. Allow SSH only from your IP; block inbound 8000, 9400–9499, 3000, 8080, 9091 and other application ports at the cloud firewall. The existing FleetOps compose installer may publish services on all interfaces. Do not run this on a shared/production VM, and do not point it at an existing stack.

From a fresh checkout:

```bash
# Plan only: no Docker, GPU or cloud actions
python3 validation/lambda/run.py --suite all --model llama --requests 600 --repeats 3 --max-minutes 240

# First smoke test: ungated Qwen model, one GPU
python3 validation/lambda/run.py --yes --suite smoke --max-minutes 60

# A100 validation (accept model license on Hugging Face first; export HF_TOKEN privately)
python3 validation/lambda/run.py --yes --suite all --model llama --requests 120 --repeats 1 --max-minutes 180 --hourly-usd 2

# Focus on the original saturation workload after smoke succeeds
python3 validation/lambda/run.py --yes --suite sweep --model llama --requests 600 --rates 2,3,3.5,4,5 --repeats 3 --max-minutes 360
```

Each live VM run requires a clean checkout without generated FleetOps compose credentials, no active Docker containers and an idle selected GPU. To repeat on the same disposable VM, use a fresh checkout; check that the previous stack has stopped. Results are written outside the repo under ~/aiinfra-validation-results by default; override with --out. Review logs before sharing. Do not upload credentials or the generated compose configuration. The model/image tags are recorded, but the upstream model revision is not pinned by this initial runner. Override --image if needed with a verified image tag/digest. The Qwen smoke model is not in the current Sizer catalog, so no Sizer accuracy verdict is claimed for it. Use Llama for the catalog comparison, and specify --sizer-gpu and --hbm-gb to match actual hardware.

**Billing:** --yes authorizes work on the existing VM; the script does NOT create or terminate a Lambda instance, install drivers, or modify cloud firewall rules. --max-minutes bounds subprocess execution, not cloud billing; cleanup can add time. --hourly-usd is the entire VM's hourly rate for an estimated run cost, not a live quote or an invoice. Always download evidence and terminate the VM yourself. A terminated process, lost SSH connection or host failure may leave resources running; use a persistent session such as tmux and verify cleanup manually. Compose volumes and cached images are retained deliberately. No automatic deletion of unrelated resources.

## Experiment matrix

| ID | Suite | Experiment | Evidence and gate |
|---|---|---|---|
| V01 | smoke/all | Real GPU/DCGM exporter and vLLM deployment; FleetOps stack and collector | Native check.sh output; mandatory PASS for GPU data flowing and serving records; unauthenticated summary must return 401 |
| V02 | sweep/all | Fixed 2,000 input / 200 output token nominal shape; offered load 0.5–5 requests/s | Raw benchmark JSON, requested/completed counts, achieved rate, p99 TTFT/TPOT, median TPOT, offered-to-achieved ratio |
| V03 | sweep/all with Llama | Sizer operatingPoint compared with independent vLLM benchmark | Relative TPOT error ≤20%; failed or unavailable prediction flagged. Concurrency inferred from observed mean E2E and achieved rate, so this is a diagnostic comparison, not a blind holdout forecast |
| V04 | mixed/all | Simultaneous independent chat, coding-shaped and report-shaped load | Per-client metrics and failures; synthetic interference only, not tenant isolation or task quality |
| V05 | shadow | Existing three-L4-node shadow-live kit, baseline vs cache-disabled candidate | Paired/canary reports and judge JSON; manual verdict required, execution is not proof of acceptance |
| V06 | planned | True isolated tenants, LiteLLM and auth negative tests | Separate tenant credentials and negative cross-tenant queries; zero leaks |
| V07 | planned | Node, collector and network failure injection | Ground truth labels, detection latency, RCA top-1/top-3, recovery; actual node failure distinct from pod restart |
| V08 | planned | GPU Ledger cost reconciliation, accepted task quality and optimized vs baseline | Independently metered cost, matched task outcomes, billing exports; ≤5% reconciliation error and non-inferiority |
| V09 | planned | Backup/restore, scale and hybrid site outage | Measured restore RTO/RPO and ingestion lag; separate real-site and simulated evidence |

A low throughput/offered-rate ratio is only a saturation signal, not proof of queue instability. Compare sustained queue depth and GPU telemetry, repeat with multiple seeds and record actual token counts. The initial runner uses one seed for repeatability, not statistical independence. Prediction error in the saturation region is expected to fail until #106 is addressed. Random requests do not measure useful task outcomes. Small smoke runs do not establish p99 SLO compliance.

## Distributed shadow test (optional)

On an already provisioned disposable Kubernetes cluster reachable from your Lambda VM or local machine, install kubectl and configure a kubeconfig for three Ready, schedulable NVIDIA L4 GPU nodes with the device plugin, outbound model/image access, Node 22 and enough CPU/RAM. The existing kit hard-codes the L4 selector. A single GPU VM is not a substitute for three physical nodes. This script does not create a Kubernetes cluster or purchase capacity.

```bash
python3 validation/lambda/run.py --suite shadow --context YOUR-LAB-CONTEXT
python3 validation/lambda/run.py --yes --suite shadow --context YOUR-LAB-CONTEXT --max-minutes 180
```

It refuses a pre-existing shadow-live namespace, scopes kubectl to a temporary kubeconfig, and wraps the existing live shadow runner. Review namespace removal and terminate any GPU instances yourself. It copies the existing runner's evidence directory without deleting it; move that directory aside before another run. Do not run on any production cluster.

## Evidence contract

- environment.json: repository commit, Node version, GPU name/memory/driver, model and engine image reference.
- image-digests.json: local image repo digests.
- deployment-check*.txt: existing deployment check receipts (installer stdout omitted because it prints credentials).
- metrics-initial.prom and metrics-final.prom: local vLLM snapshots from synthetic traffic.
- case JSON/log files and experiments.json: independent measured results and diagnostic Sizer comparisons.
- summary.json: FAIL on failed benchmark, failed scored prediction, missing required telemetry, orchestration or cleanup error; otherwise REVIEW_REQUIRED. A zero exit code does not certify enterprise readiness.
- shadow-evidence/: live shadow artifacts when applicable; review manually.

Report only verified configurations and retain failures as evidence. Do not claim enterprise adoption, security certification, production availability or realized ROI from this lab.

## Execution sequence

1. Smoke on an ungated model; capture first-install and live collection evidence.
2. Reproduce the A100 benchmark with Llama and 600 requests at 4 req/s; repeat and add loads below/above the knee. Refit on selected runs and hold out separate workload shapes and seeds before claiming forecast accuracy.
3. Test mixed load, then separate isolated vs mixed comparisons and actual task-quality outcomes.
4. Run the three-node shadow kit on a disposable L4 cluster; inspect known-regression detection and add explicit rollback/fault tests.
5. Add the remaining V06–V09 scenarios, independent ground truth, acceptance assertions and CI release qualification. Keep these marked planned until executed.

CPU-only tests: `python3 -m unittest discover -s validation/lambda -p 'test_*.py'`. See the [vLLM benchmark CLI](https://docs.vllm.ai/en/latest/cli/bench/serve/) for version-specific flags.
