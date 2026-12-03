# inference-ops

Inference optimization for hybrid fleets: on-prem GPUs, neoclouds, cloud GPUs and API providers serving the same
models. Each command answers one question that the serving stack (vLLM, SGLang, llm-d, KServe, LiteLLM) leaves to
you, from data you already collect: vLLM and LiteLLM metrics, request traces, gateway configs, price and carbon
tables.

```bash
npx aiinfra-tools inference --help            # the commands
npx aiinfra-tools inference <command> --help  # one command's options
```

Every command:

- is read-only. It reads files or queries Prometheus, and prints a plan. Nothing is changed, deployed or sent.
- takes `--json` for machine-readable output and `--out FILE` (`.json`, `.yaml`, or text).
- has its method, inputs and limits written up in [docs/](docs/), one page per command, with an example in
  [examples/](examples/) that the tests run.
- uses the Inference Sizer's catalog for model and GPU facts (KV bytes per token, weight size, HBM), so its numbers
  agree with `aiinfra sizer` and FleetScope.
