#!/usr/bin/env python3
"""GPU performance qualification: what each GPU of this node delivers, so a slow-but-not-broken GPU is caught before
it joins production. Diagnostics (DCGM, RVS) answer "is it broken"; this answers "is it as fast as its peers": a GPU
with degraded HBM, a PCIe link trained at x8, or clocks held down passes a diagnostic and still slows every job it is in.

On every GPU, one at a time, with PyTorch (CUDA or ROCm):
  gemm       dense BF16 matrix multiply (--size, default 8192), achieved TFLOPS
  hbm        device-to-device copy of a --hbm-gb buffer, achieved GB/s (read + write)
  h2d, d2h   pinned host-to-device and device-to-host copies of a --pcie-gb buffer, GB/s
Each is the median of --iters timed runs after --warmup untimed ones, timed with device events.

Writes one JSON line per GPU, for `fleetops data import admission` (as admit-node.sh does):

  {"record": "check", "t": 1765216800, "node": "gpu-a17", "gpu": "3", "check": "gpu-perf", "sku": "NVIDIA H100 80GB HBM3",
   "gemmTflops": 712.4, "hbmGBps": 2861.0, "h2dGBps": 51.2, "d2hGBps": 49.8}

`fleetops qualify` and `fleetops admit check` compare each GPU with the same model's peers.
Usage: gpu-qualify.py [--node NAME] [--gpus 0,1] [--size 8192] [--hbm-gb 2] [--pcie-gb 1] [--iters 10] [--warmup 3] > perf.jsonl
Run on idle GPUs (it keeps each busy for tens of seconds). Needs PyTorch with CUDA or ROCm.
"""
import argparse, json, socket, statistics, sys, time


def timed(torch, device, fn, iters, warmup):
    """Median seconds of fn() over iters runs, after warmup runs, timed with device events."""
    for _ in range(warmup):
        fn()
    torch.cuda.synchronize(device)
    out = []
    for _ in range(iters):
        start, end = torch.cuda.Event(enable_timing=True), torch.cuda.Event(enable_timing=True)
        start.record()
        fn()
        end.record()
        end.synchronize()
        out.append(start.elapsed_time(end) / 1000.0)  # elapsed_time is in ms
    return statistics.median(out)


def tflops(size, seconds):
    return 2.0 * size ** 3 / seconds / 1e12 if seconds > 0 else None


def gbps(nbytes, seconds):
    return nbytes / seconds / 1e9 if seconds > 0 else None


def measure(torch, index, size, hbm_gb, pcie_gb, iters, warmup):
    device = torch.device("cuda", index)
    torch.cuda.set_device(device)
    r = {}
    a = torch.randn(size, size, device=device, dtype=torch.bfloat16)
    b = torch.randn(size, size, device=device, dtype=torch.bfloat16)
    r["gemmTflops"] = tflops(size, timed(torch, device, lambda: a @ b, iters, warmup))
    del a, b
    n = int(hbm_gb * 1e9) // 4
    src, dst = torch.empty(n, device=device, dtype=torch.float32), torch.empty(n, device=device, dtype=torch.float32)
    r["hbmGBps"] = gbps(2 * n * 4, timed(torch, device, lambda: dst.copy_(src), iters, warmup))  # read + write
    del src, dst
    m = int(pcie_gb * 1e9) // 4
    host, dev = torch.empty(m, dtype=torch.float32).pin_memory(), torch.empty(m, device=device, dtype=torch.float32)
    r["h2dGBps"] = gbps(m * 4, timed(torch, device, lambda: dev.copy_(host, non_blocking=True), iters, warmup))
    r["d2hGBps"] = gbps(m * 4, timed(torch, device, lambda: host.copy_(dev, non_blocking=True), iters, warmup))
    del host, dev
    torch.cuda.empty_cache()
    return {k: round(v, 1) for k, v in r.items() if v is not None}


def main(argv=None, torch=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--node", default=socket.gethostname().split(".")[0])
    p.add_argument("--gpus", help="comma-separated indexes (default: all)")
    p.add_argument("--size", type=int, default=8192)
    p.add_argument("--hbm-gb", type=float, default=2.0)
    p.add_argument("--pcie-gb", type=float, default=1.0)
    p.add_argument("--iters", type=int, default=10)
    p.add_argument("--warmup", type=int, default=3)
    a = p.parse_args(argv)
    if torch is None:
        try:
            import torch  # noqa: F811
        except ImportError:
            sys.exit("gpu-qualify: PyTorch is needed (with CUDA or ROCm)")
    if not torch.cuda.is_available():
        sys.exit("gpu-qualify: no GPU visible to PyTorch")
    gpus = [int(x) for x in a.gpus.split(",")] if a.gpus else list(range(torch.cuda.device_count()))
    for i in gpus:
        rec = {"record": "check", "t": int(time.time()), "node": a.node, "gpu": str(i), "check": "gpu-perf", "sku": torch.cuda.get_device_name(i)}
        try:
            rec.update(measure(torch, i, a.size, a.hbm_gb, a.pcie_gb, a.iters, a.warmup))
            rec["ok"] = True
        except Exception as e:  # a GPU that cannot run the work is a result too
            rec.update(ok=False, detail=f"{type(e).__name__}: {e}"[:300])
        print(json.dumps(rec), flush=True)


if __name__ == "__main__":
    main()
