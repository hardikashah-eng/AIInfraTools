#!/usr/bin/env python3
"""Bounded, opt-in real-GPU qualification on an already provisioned Lambda VM."""
import argparse
import concurrent.futures
import json
import math
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parents[2]
IMAGE = "vllm/vllm-openai:v0.32.0"
DCGM = "nvcr.io/nvidia/k8s/dcgm-exporter:4.2.3-4.1.3-ubuntu22.04"
MODELS = {
    "qwen": ("Qwen/Qwen2.5-1.5B-Instruct", None),
    "llama": ("meta-llama/Llama-3.1-8B-Instruct", "llama31-8b"),
}
PROFILES = {"chat": (512, 128), "coding": (2000, 200), "report": (4096, 512)}
PORTS = (8000, 9400, 3000, 8080, 9091)


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def classify(data, offered, prediction=None):
    """Benchmark execution and prediction agreement are separate verdicts."""
    completed = data.get("completed")
    throughput = data.get("request_throughput")
    median = data.get("median_tpot_ms")
    if not all(finite(x) for x in (completed, throughput, median)) or completed <= 0 or throughput <= 0 or median <= 0:
        return {"status": "FAIL", "reason": "missing/invalid measurement"}
    result = {"status": "MEASURED", "completed": completed, "request_throughput": throughput,
              "median_tpot_ms": median, "p99_ttft_ms": data.get("p99_ttft_ms") if finite(data.get("p99_ttft_ms")) else None,
              "p99_tpot_ms": data.get("p99_tpot_ms") if finite(data.get("p99_tpot_ms")) else None,
              "offered_rps": offered, "throughput_ratio": throughput / offered,
              "saturation_signal": throughput / offered < 0.9}
    if prediction and all(finite(prediction.get(k)) for k in ("tpot", "ttft", "maxRate")) and finite(prediction.get("tpot")) and prediction["tpot"] > 0:
        error = abs(prediction["tpot"] * 1000 / median - 1)
        result.update(prediction=prediction, tpot_relative_error=error,
                      accuracy_gate="PASS" if error <= 0.20 else "FAIL")
    else:
        result["accuracy_gate"] = "NOT_EVALUATED"
    return result


def parser():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--yes", action="store_true", help="run on a disposable, already-billed VM")
    p.add_argument("--suite", choices=("smoke", "sweep", "mixed", "all", "shadow"), default="smoke")
    p.add_argument("--model", choices=MODELS, default="qwen")
    p.add_argument("--image", default=IMAGE)
    p.add_argument("--gpu-id", default="0", help="one Docker NVIDIA device index")
    p.add_argument("--sizer-gpu", default="A100", help="catalog ID; explicitly match physical GPU")
    p.add_argument("--hbm-gb", type=int, default=40)
    p.add_argument("--requests", type=int, default=120)
    p.add_argument("--rates", default="0.5,1,2,3,3.5,4,5")
    p.add_argument("--repeats", type=int, default=1)
    p.add_argument("--max-minutes", type=int, default=90)
    p.add_argument("--hourly-usd", type=float, help="whole instance hourly rate, for estimate only")
    p.add_argument("--out", type=Path, default=Path.home() / "aiinfra-validation-results")
    p.add_argument("--context", help="explicit disposable Kubernetes context for shadow suite")
    return p


def plan(a):
    rates = [float(x) for x in a.rates.split(",")]
    if not rates or len(set(rates)) != len(rates) or any(not math.isfinite(r) or r <= 0 for r in rates):
        raise ValueError("rates must be positive finite numbers")
    if not 1 <= a.requests <= 10000 or not 1 <= a.repeats <= 10 or not 1 <= a.max_minutes <= 720:
        raise ValueError("requests/repeats/max-minutes outside supported bounds")
    if a.hourly_usd is not None and (not math.isfinite(a.hourly_usd) or a.hourly_usd < 0):
        raise ValueError("hourly-usd must be nonnegative")
    if not re.fullmatch(r"[0-9]+", a.gpu_id) or a.hbm_gb <= 0:
        raise ValueError("use a numeric GPU index and positive HBM")
    cases = []
    if a.suite in ("smoke", "all"):
        cases.append(("smoke", "chat", 1.0, min(a.requests, 40)))
    if a.suite in ("sweep", "all"):
        for rep in range(a.repeats):
            for rate in rates:
                cases.append(("sweep-%d-%g" % (rep + 1, rate), "coding", rate, a.requests))
    if a.suite in ("mixed", "all"):
        for rep in range(a.repeats):
            for profile in PROFILES:
                cases.append(("mixed-%d-%s" % (rep + 1, profile), profile, 0.5, a.requests))
    return cases


class Run:
    def __init__(self, a):
        self.a = a
        self.started = time.monotonic()
        self.deadline = self.started + a.max_minutes * 60
        self.out = a.out.expanduser().resolve() / (time.strftime("%Y%m%dT%H%M%SZ", time.gmtime()) + "-" + uuid.uuid4().hex[:8])
        self.out.mkdir(parents=True, mode=0o700)
        self.engine = "aiinfra-validation-vllm-" + self.out.name.lower()
        self.exporter = "aiinfra-validation-dcgm-" + self.out.name.lower()
        self.owned = []
        self.stack = False
        self.rows = []
        self.cleanup_errors = []
        self.model, self.catalog_model = MODELS[a.model]

    def remaining(self):
        return max(0, self.deadline - time.monotonic())

    def cmd(self, args, *, timeout=None, capture=False, log=None, check=True, env=None):
        limit = min(self.remaining(), timeout if timeout is not None else self.remaining())
        if limit <= 0:
            raise TimeoutError("run deadline exceeded")
        if log:
            with (self.out / log).open("w") as f:
                return subprocess.run(args, cwd=ROOT, stdout=f, stderr=subprocess.STDOUT,
                                      timeout=limit, check=check, env=env)
        return subprocess.run(args, cwd=ROOT, stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
                              stderr=subprocess.PIPE if capture else subprocess.DEVNULL,
                              text=True, timeout=limit, check=check, env=env)

    def write(self, name, data):
        (self.out / name).write_text(json.dumps(data, indent=2, allow_nan=False) + "\n")

    def http(self, port, path):
        with urllib.request.urlopen("http://127.0.0.1:%d%s" % (port, path), timeout=5) as r:
            return r.read()

    def wait_http(self, port, path, seconds):
        end = min(self.deadline, time.monotonic() + seconds)
        while time.monotonic() < end:
            try:
                return self.http(port, path)
            except OSError:
                time.sleep(3)
        raise RuntimeError("endpoint did not become ready: %d%s" % (port, path))

    def preflight(self):
        import shutil
        import socket
        for exe in ("docker", "node", "git", "nvidia-smi", "bash", "curl", "openssl"):
            if not shutil.which(exe):
                raise RuntimeError("missing prerequisite: " + exe)
        self.cmd(["docker", "info"], timeout=20)
        self.cmd(["docker", "compose", "version"], timeout=20)
        if self.cmd(["docker", "ps", "-q"], capture=True).stdout.strip():
            raise RuntimeError("existing running containers: use a disposable VM with no active Docker workloads")
        version = self.cmd(["node", "-p", "process.versions.node"], capture=True).stdout.strip()
        if int(version.split(".")[0]) < 22:
            raise RuntimeError("Node.js >=22 required")
        # Existing stack uses fixed container names and ports: refuse to touch it.
        if (ROOT / "fleetops/deploy/compose/.env").exists():
            raise RuntimeError("existing FleetOps compose state; use a clean clone on a disposable VM")
        if self.cmd(["docker", "ps", "-a", "--filter", "name=^/aiinfratools-collector$", "--format", "{{.Names}}"], capture=True).stdout.strip():
            raise RuntimeError("existing collector; refusing to overwrite")
        for port in PORTS:
            with socket.socket() as s:
                try:
                    s.bind(("0.0.0.0", port))
                except OSError as e:
                    raise RuntimeError("port %d already in use" % port) from e
        gpu = self.cmd(["nvidia-smi", "-i", self.a.gpu_id, "--query-gpu=name,memory.total,driver_version",
                        "--format=csv,noheader"], capture=True).stdout.strip()
        (self.out / "gpu.txt").write_text(gpu + "\n")
        if self.a.model == "llama" and (self.a.sizer_gpu.lower() not in gpu.split(",")[0].lower() or abs(float(gpu.split(",")[1].strip().split()[0]) / 1024 - self.a.hbm_gb) > 2):
            raise RuntimeError("physical GPU differs from sizer GPU/HBM settings; specify matching values")
        active = self.cmd(["nvidia-smi", "-i", self.a.gpu_id, "--query-compute-apps=pid", "--format=csv,noheader"],
                          capture=True, timeout=10).stdout.strip()
        if active:
            raise RuntimeError("selected GPU already has compute processes")
        self.write("environment.json", {"commit": self.cmd(["git", "rev-parse", "HEAD"], capture=True).stdout.strip(),
                    "node": version, "gpu": gpu, "model": self.model, "image": self.a.image,
                    "sizer_gpu": self.a.sizer_gpu, "hbm_gb": self.a.hbm_gb})
        if self.a.model == "llama" and not os.environ.get("HF_TOKEN"):
            raise RuntimeError("Llama requires accepted Hugging Face license and HF_TOKEN in environment")

    def start(self):
        # Only owned containers are removed. No cloud resources are created or terminated.
        self.owned.append(self.exporter)
        self.cmd(["docker", "run", "-d", "--name", self.exporter, "--gpus", "all",
                  "--cap-add", "SYS_ADMIN", "-p", "127.0.0.1:9400:9400", DCGM])
        self.wait_http(9400, "/metrics", 180)
        if b"DCGM_FI_" not in self.http(9400, "/metrics"):
            raise RuntimeError("DCGM exporter missing real GPU series")
        self.owned.append(self.engine)
        cmd = ["docker", "run", "-d", "--name", self.engine, "--gpus", "device=" + self.a.gpu_id,
               "--ipc=host", "-p", "127.0.0.1:8000:8000", "-v", str(self.out) + ":/results"]
        if os.environ.get("HF_TOKEN"):
            cmd += ["-e", "HF_TOKEN"]
        cmd += [self.a.image, "--model", self.model, "--served-model-name", "validation",
                "--dtype", "bfloat16", "--max-model-len", "8192", "--gpu-memory-utilization", "0.9",
                "--no-enable-prefix-caching"]
        self.cmd(cmd)
        self.wait_http(8000, "/health", 1800)
        metrics = self.http(8000, "/metrics")
        if b"vllm:" not in metrics:
            raise RuntimeError("missing live vLLM metrics")
        (self.out / "metrics-initial.prom").write_bytes(metrics)
        self.cmd(["docker", "image", "inspect", self.a.image, "--format", "{{json .RepoDigests}}"],
                 log="image-digests.json")
        self.stack = True
        # Existing installer prints Grafana password: never capture or publish that output.
        self.cmd(["bash", "deploy/cloud/up.sh", "vm", "--litellm", "none"], timeout=900)
        self.cmd(["bash", "deploy/cloud/check.sh", "vm", "--wait", "240"], timeout=360,
                 log="deployment-check.txt", check=False)

    def benchmark(self, case):
        name, profile, rate, n = case
        isl, osl = PROFILES[profile]
        args = ["docker", "exec", self.engine, "vllm", "bench", "serve", "--backend", "vllm",
                "--base-url", "http://127.0.0.1:8000", "--model", self.model, "--served-model-name", "validation",
                "--dataset-name", "random", "--random-input-len", str(isl), "--random-output-len", str(osl),
                "--random-range-ratio", "0.0", "--num-prompts", str(n), "--request-rate", str(rate),
                "--ignore-eos", "--seed", "42", "--percentile-metrics", "ttft,tpot,itl,e2el", "--metric-percentiles", "50,95,99", "--save-result", "--result-dir", "/results",
                "--result-filename", name + ".json"]
        try:
            self.cmd(args, log=name + ".log")
            data = json.loads((self.out / (name + ".json")).read_text())
            pred = None
            # Little's-law concurrency from observed mean E2E; diagnostic fit, not a blind prediction.
            e2e = data.get("mean_e2el_ms")
            achieved = data.get("request_throughput")
            if self.catalog_model and name.startswith("sweep-") and finite(e2e) and finite(achieved) and e2e > 0 and achieved > 0:
                config = {"model": self.catalog_model, "gpu": self.a.sizer_gpu, "hbmGB": self.a.hbm_gb,
                          "avgIn": isl, "avgOut": osl, "B": max(1, round(e2e * achieved / 1000))}
                try:
                    js = """const C=require('./inference-sizer/src/catalog.js'),M=require('./inference-sizer/src/model.js');const x=JSON.parse(process.argv[1]);const m=C.MODELS.find(y=>y.id===x.model),g=C.GPUS.find(y=>y.id===x.gpu);if(!m||!g)throw Error('unknown catalog ID');const s=Object.assign({},M.SETTINGS,C.MODEL_DEFAULTS,m,g,{hbmGB:x.hbmGB,wprec:'bf16',kvprec:'bf16',avgIn:x.avgIn,peakIn:x.avgIn,avgOut:x.avgOut,peakOut:x.avgOut,ctx:8192,prefixHit:0});const md=M.derive(s),c=M.configs(s,md).find(y=>y.g===1);if(!c)throw Error('no one-GPU layout');const p=M.operatingPoint(s,md,c,x.B);console.log(JSON.stringify({tpot:p.tpot,ttft:p.ttft,maxRate:p.maxRate,saturated:p.saturated,concurrency:x.B}));"""
                    pred = json.loads(self.cmd(["node", "-e", js, json.dumps(config)], capture=True, timeout=30).stdout)
                except (subprocess.SubprocessError, ValueError, TimeoutError):
                    pass
            row = classify(data, rate, pred)
            if row.get("completed") != n:
                row.update(status="FAIL", reason="not all requested completions succeeded")
            if name.startswith("sweep-") and self.catalog_model and row.get("accuracy_gate") == "NOT_EVALUATED":
                row.update(status="FAIL", reason="catalog prediction unavailable")
            return dict(row, name=name, profile=profile, requested=n, input_tokens=isl, output_tokens=osl)
        except (OSError, ValueError, subprocess.SubprocessError, TimeoutError) as e:
            return {"name": name, "profile": profile, "status": "FAIL", "reason": type(e).__name__}

    def execute(self, cases):
        self.preflight()
        self.start()
        for case in cases:
            if not case[0].startswith("mixed-"):
                self.rows.append(self.benchmark(case))
                self.write("experiments.json", self.rows)
        # Concurrent independent clients, not actual application tenants or quality tasks.
        for rep in range(1, self.a.repeats + 1):
            group = [x for x in cases if x[0].startswith("mixed-%d-" % rep)]
            if group:
                with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
                    self.rows.extend(pool.map(self.benchmark, group))
                self.write("experiments.json", self.rows)
        (self.out / "metrics-final.prom").write_bytes(self.http(8000, "/metrics"))
        self.cmd(["bash", "deploy/cloud/check.sh", "vm", "--wait", "240"], timeout=360,
                 log="deployment-check-final.txt")
        check = (self.out / "deployment-check-final.txt").read_text()
        for label in ("data flowing", "vllm"):
            if not re.search(r"^PASS\s+" + label + r"\s", check, re.M):
                raise RuntimeError("required live telemetry check did not pass: " + label)

    def shadow(self):
        if not self.a.context:
            raise RuntimeError("shadow requires explicit --context for a disposable 3-L4-node cluster")
        import tempfile
        with tempfile.TemporaryDirectory() as td:
            kube = Path(td) / "config"
            kube.write_text(self.cmd(["kubectl", "--context", self.a.context, "config", "view", "--minify",
                                      "--flatten", "--raw"], capture=True).stdout)
            kube.chmod(0o600)
            env = dict(os.environ, KUBECONFIG=str(kube))
            kc = ["kubectl", "--context", self.a.context]
            nodes = json.loads(self.cmd(kc + ["get", "nodes", "-l", "nvidia.com/gpu.product=NVIDIA-L4", "-o", "json"],
                                        capture=True, env=env).stdout)["items"]
            ready = [x for x in nodes if not x["spec"].get("unschedulable") and
                     int(x["status"].get("allocatable", {}).get("nvidia.com/gpu", 0)) >= 1 and
                     any(c["type"] == "Ready" and c["status"] == "True" for c in x["status"]["conditions"])]
            if len(ready) < 3:
                raise RuntimeError("need three Ready schedulable L4 GPU nodes")
            ns = self.cmd(kc + ["get", "namespace", "shadow-live", "--ignore-not-found", "-o", "name"],
                          capture=True, env=env).stdout.strip()
            if ns:
                raise RuntimeError("shadow-live namespace exists; refusing to overwrite")
            old = ROOT / "fleetops/deploy/shadow-live/out"
            if old.exists():
                raise RuntimeError("existing shadow evidence directory; move it aside first")
            try:
                self.cmd(["bash", "fleetops/deploy/shadow-live/run.sh", "--yes"], env=env, log="shadow.log")
                self.rows.append({"name": "shadow", "status": "REVIEW_REQUIRED",
                                  "reason": "inspect paired and canary verdicts; execution alone is not a pass"})
            finally:
                import shutil
                if old.exists():
                    shutil.copytree(old, self.out / "shadow-evidence")
                # Existing script owns the namespace; this fallback covers a timeout.
                try:
                    subprocess.run(kc + ["delete", "namespace", "shadow-live", "--ignore-not-found", "--wait=false"],
                                   env=env, timeout=30, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                except (OSError, subprocess.SubprocessError):
                    self.cleanup_errors.append("shadow namespace cleanup failed")

    def cleanup(self):
        def stop(cmd):
            try:
                subprocess.run(cmd, cwd=ROOT, timeout=120, check=True,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except (OSError, subprocess.SubprocessError):
                self.cleanup_errors.append("cleanup failed: " + " ".join(cmd))
        if self.stack:
            stop(["bash", "deploy/cloud/down.sh", "vm"])
        for name in reversed(self.owned):
            # docker rm returns nonzero for an absent container; inspect before removing.
            try:
                exists = subprocess.run(["docker", "ps", "-a", "--filter", "name=^/" + name + "$",
                                         "--format", "{{.Names}}"], capture_output=True, text=True, timeout=15, check=True)
                if exists.stdout.strip() == name:
                    stop(["docker", "rm", "-f", name])
            except (OSError, subprocess.SubprocessError):
                self.cleanup_errors.append("could not check container " + name)

    def report(self, failure):
        elapsed = (time.monotonic() - self.started) / 3600
        failed = any(x["status"] == "FAIL" or x.get("accuracy_gate") == "FAIL" for x in self.rows)
        verdict = "FAIL" if failure or failed or self.cleanup_errors else "REVIEW_REQUIRED"
        self.write("summary.json", {"verdict": verdict, "failure": failure, "cleanup_errors": self.cleanup_errors,
                   "elapsed_hours": elapsed, "estimated_instance_cost_usd": None if self.a.hourly_usd is None else elapsed * self.a.hourly_usd,
                   "experiments": self.rows, "scope": "private lab only; no enterprise adoption or realized ROI claim"})
        print("Evidence:", self.out, "\nVerdict:", verdict)
        print("Lambda instance remains billable until YOU terminate it. Compose volumes and image caches are retained.")
        return 1 if verdict == "FAIL" else 0


def main():
    a = parser().parse_args()
    try:
        cases = plan(a)
    except ValueError as e:
        parser().error(str(e))
    if not a.yes:
        print(json.dumps({"mode": "plan only; no infrastructure changes", "suite": a.suite,
                          "cases": cases, "max_minutes": a.max_minutes,
                          "estimated_budget_usd": None if a.hourly_usd is None else a.max_minutes / 60 * a.hourly_usd,
                          "shadow_context": a.context}, indent=2))
        return 0
    os.umask(0o077)
    import fcntl
    lock = open(Path.home() / ".aiinfra-validation.lock", "a")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("another validation run is active", file=sys.stderr)
        return 2
    r = Run(a)
    failure = None
    def interrupted(signum, frame):
        raise KeyboardInterrupt("signal %d" % signum)
    signal.signal(signal.SIGTERM, interrupted)
    try:
        if a.suite == "shadow":
            r.shadow()
        else:
            r.execute(cases)
    except (Exception, KeyboardInterrupt) as e:
        failure = type(e).__name__ + ": " + str(e) if not isinstance(e, subprocess.SubprocessError) else type(e).__name__
        print("Run failed:", failure, file=sys.stderr)
    finally:
        r.cleanup()
    return r.report(failure)


if __name__ == "__main__":
    sys.exit(main())
