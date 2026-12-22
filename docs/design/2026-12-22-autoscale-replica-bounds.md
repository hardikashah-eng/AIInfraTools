# `fleetops serving deploy --autoscale`: replica bounds used as given, 0 refused

Date: 2026-12-22. Status: draft PR.

## Problem

`planDeployment` (`fleetops/src/serving.mjs`) wrote the KEDA ScaledObject's bounds as
`Math.max(1, opts.minReplicas || Math.ceil(lay.instances / 4))` and `Math.max(min, opts.maxReplicas || lay.instances)`.
`||` treats 0 as unset, so:

- `--min-replicas 0` (asking for scale-to-zero) became the default floor. On `main`,
  `fleetops serving deploy --model llama33-70b --gpu H100 --rate 60 --autoscale --min-replicas 0` sizes 21 × TP2 and
  prints "Autoscaling between 6 and 21": at least 6 replicas, 12 H100s, stay up, and nothing says the flag was ignored.
- `--max-replicas 0` became the sized instance count.
- A `--max-replicas` under the default floor was raised to it: `--max-replicas 3` gave 6 to 6.
- `--min-replicas` above `--max-replicas` silently raised the max; `1.5`, `-1` and `abc` (NaN) were taken or ignored.

## Why 0 is refused, not clamped to 1

The only trigger is a Prometheus query on `vllm:num_requests_waiting`, a gauge each vLLM server exports on its own
`/metrics` (the pods carry the scrape annotations in the same manifest). At zero replicas there is no pod, so no series:
the query returns nothing, KEDA's Prometheus scaler reads that as no activity (or an error, with
`ignoreNullValues: false`), and the workload is never scaled back up from zero. A gateway-side metric or a KEDA HTTP
add-on interceptor could activate from zero, but neither is rendered here.

Clamping 0 to 1 with a note would produce a working manifest, but someone who asked for scale-to-zero to free GPUs
would get one replica held forever, and a note is easy to miss in scripted use. Refusing costs one re-run with an
explicit 1 and can't leave GPUs held by surprise, so the change refuses it, with the reason in the message.

## Change

- With `--autoscale`, `--min-replicas` and `--max-replicas` must be whole numbers of 1 or more, and min must not exceed
  max; otherwise `planDeployment` throws before sizing (so the CLI exits 1 and writes no manifest).
- A bound that is given is used as given. With only `--max-replicas`, the default floor (a quarter of the sized
  instances, at least 1) is capped at it. With only `--min-replicas` above the sized instances, the max is still raised
  to the min, as before.
- Without `--autoscale` the bounds are not used, so they are not checked (unchanged behaviour for those callers).

## Trade-offs and assumptions

- A script that passed `--min-replicas 0` and relied on the silent default now fails. That run never got what it asked
  for, so failing loudly is the intent.
- The Deployment or LeaderWorkerSet still starts at `replicas: lay.instances`; KEDA takes over after it creates the HPA.
  With a `--max-replicas` below the sized instances the first rollout briefly asks for more pods than the max. Not
  changed here.
- The disaggregated (`--mode disagg`) path renders no ScaledObject, so `--autoscale` there is ignored; the bound checks
  still run because they happen before the mode is chosen. Not changed here.
- No numbers are added: the default floor (a quarter of the instances) and ceiling are the existing ones.

## Sources

- vLLM production metrics, `vllm:num_requests_waiting`: https://docs.vllm.ai/en/latest/usage/metrics.html
- KEDA Prometheus scaler (`ignoreNullValues`, activation): https://keda.sh/docs/latest/scalers/prometheus/
- KEDA ScaledObject `minReplicaCount` / `maxReplicaCount`: https://keda.sh/docs/latest/reference/scaledobject-spec/
