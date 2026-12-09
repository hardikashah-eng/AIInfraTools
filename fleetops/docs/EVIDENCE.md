# Performance evidence graph

When an agent request is slow, the answer is spread across layers that different teams watch. The trace shows a 4.5-second LLM call. The serving dashboard shows the pool was saturated. DCGM shows the replica's GPUs throttling, the kernel log shows a fault on one of them, and the change log shows a deploy three hours earlier. `fleetops evidence` joins these for one request, at the time it ran.

```bash
fleetops data import otlp-traces traces.json          # or stream spans to fleetops serve (POST /v1/traces)
fleetops evidence --slowest --service support-bot      # the slowest agent request in the store (or --from/--to)
fleetops evidence a1b2c3d4e5f60718293a4b5c6d7e8f90     # one trace
fleetops evidence a1b2c3d4… --dot | dot -Tsvg > evidence.svg
```

```
trace a1b2…: invoke_agent support-bot, 6.000 s at 2026-12-08T18:00:00Z; 20 nodes, 21 edges
  self time: llm 3.300 s, stage 1.500 s, tool 0.800 s, agent 0.400 s

LLM call chat llama-70b (4.500 s): pool chat, replica chat-0, node gpu-12 GPUs gpu-12/0 gpu-12/1 gpu-12/2 gpu-12/3
  queue 2.500 s, prefill 0.400 s, decode 1.500 s
  pool load: 40 queued, KV 97%, TTFT p99 3.1 s
  GPUs: util 92%, clock 1400 MHz (fleet 1980), throttled, faults xid79

Findings, largest first:
  HARDWARE  2 hard event(s) on gpu-12 during the call: xid79, xid79
            → fleetops impact gpu-12
  QUEUEING  chat llama-70b waited 2.50 s in the queue of chat-0 on gpu-12 (pool chat at 97% KV cache)
            → pool chat was saturated: more replicas or shed lower-priority traffic (fleetops qos)
```

## How the layers join

| From | To | Through |
|---|---|---|
| the request | its spans | `traceId`; the tree from `parentSpanId`, with self time = duration minus the children's (overlaps merged) |
| a span | its class | `gen_ai.operation.name` (`invoke_agent`, `execute_tool`, `chat`, …), `gen_ai.request.model`, or the name: agent, tool, llm, stage (router, queue, prefill, decode) or other |
| an LLM call | pool and replica | `gen_ai.request.model`; `k8s.pod.name`, `replica` or `server.address` |
| a call | queue, prefill, decode | vLLM's `gen_ai.latency.*` attributes, or child stage spans |
| a replica | node and GPUs | the placement live at the call (the pod; DRA devices by UUID through inventory), or the span's host |
| a pool | its load | the latest `serving` record in the call's window ±60 s: queued, KV usage, TTFT p99 |
| the GPUs | utilization, clocks, faults | `device` samples of those GPUs in the window, against GPUs on other nodes |
| the node | events | hard and soft `log` lines, `health` changes, NIC `port` error growth (`ethtool`, `ib-sysfs`) |
| the job or node | kernel profiles | `kernel` records (TraceLens, `data import tracelens`) within an hour of the call |
| node, pool, replica, job | changes | `change` records in the 24 hours before |

The critical path follows, at each level, the child that ends last: what the request was waiting on when it finished.

## Findings

| Finding | When | Next |
|---|---|---|
| hardware | a hard event (a fault code, a hard log line, a quarantine, a link down) on the node during the call; soft ones only are a watch | `fleetops impact NODE` |
| queueing | the call's queue time is over a quarter of its duration | more replicas, or shed lower-priority traffic (`fleetops qos`) |
| gpu | its GPUs were throttled, or below 85% of the clock of GPUs elsewhere | `gpu-health analyze`, `fleetops impact` |
| change | the node, pool, replica or job changed in the day before | compare calls before and after (`fleetops shadow`, `kernels --vs`) |
| kernels | a kernel profile of the job or node exists near the call | `fleetops kernels PROFILE` |

The graph and findings are also in `--json` (nodes, edges with the records behind them, calls, path, findings) and in the MCP catalog as read-only.

## Limits

- Spans need the trace's LLM calls to carry the replica (`k8s.pod.name` or `server.address`). Without it, the call stops at the pool.
- One trace at a time. Use `--slowest` to pick one, and `fleetops rca` for patterns across many.
