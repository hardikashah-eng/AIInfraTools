# NVSentinel coverage example

Synthetic `kubectl get nodes -o json` and `kubectl get pods -A -o json` output for six GPU nodes and one CPU node,
written from the labels and images NVSentinel and the GPU Operator document. Run:

```bash
node fleetops/tools/fleetops.mjs nvsentinel-coverage fleetops/examples/nvsentinel/nodes.json fleetops/examples/nvsentinel/pods.json --at 2026-12-11
```

- `gpu-a01`: H100 with DCGM 4.7.0 (from the dcgm-exporter image): NVLink bit-error checks are gone (partial).
- `gpu-a02`: `nvidia.com/gpu.deploy.client=paused-for-driver-upgrade` left behind: no monitor (blind).
- `gpu-a03`: DCGM 3.x, past the removal date for NVSentinel's DCGM 3.x support (at risk).
- `gpu-b01`: the monitor pod restarts and is not Ready (blind).
- `gpu-b02`: no monitor pod, and the GPU Operator's dcgm-exporter is off (blind).
- `gpu-b03`: watched, but NVSentinel has not labelled its DCGM version.
