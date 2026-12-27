# drift: one model group, different engines

A gateway treats every deployment of a model group as the same model. In a hybrid fleet they are often not: the
on-prem cluster runs one vLLM version with a 128k context and the Llama 3 JSON tool parser; the neocloud replica,
set up in a hurry during last quarter's capacity crunch, has a 32k context, an fp8 KV cache and no tool parser at
all. Most requests never notice. The ones that spill do: a long prompt fails, an answer comes back slightly
different, and an agent's tool call comes back as plain text, only on the requests that landed there. These bugs
are hard to reproduce because they depend on routing.

This command reads each site's engine settings and compares them model by model, classing each difference by what it
changes.

```bash
aiinfra inference drift --site dc1=deploy/llama-70b.yaml --site neocloud=neocloud/serve.sh \
  --site cloud=cloud/args.txt,cloud/metrics.prom
aiinfra inference drift … --fail     # exit 3 when a behavior setting differs: a CI check on the manifests
```

## Inputs, per site

- a **command line** (`vllm serve MODEL --flag value …`, or the `python -m vllm.entrypoints.openai.api_server` form),
  split as a shell would;
- **Kubernetes manifests** (Deployment, StatefulSet, LeaderWorkerSet, Pod, an llm-d / KServe resource, several in one
  file, or a whole `kubectl get deploy -A -o yaml` list): every container whose image or command mentions vLLM, its
  command, args and image;
- a **`/metrics` scrape**: vLLM reports its effective cache config as the labels of `vllm:cache_config_info` (KV cache
  dtype, prefix caching, block size, memory utilization, served model name).

A site can have several files (`NAME=args.txt,metrics.prom`): the command line wins where both say something. A file is a
scrape when it ends in `.prom` or `.metrics` or its content has `# HELP` / `# TYPE` lines or `vllm:` series (so
`metrics.txt` from `curl …/metrics` is one and `args.txt` is not), a manifest when it ends in `.yaml`, `.yml` or `.json`,
and a command line otherwise. A file nothing is read from is exit 2 naming the site and the file. A site
can serve several models: each is compared with the same model at the other sites (by served name, or by `--model`),
and a scrape joins the deployment with its served model name. Flags and
metric labels are put on one name (`--kv-cache-dtype` and `cache_dtype` are the same setting), and so are vLLM's
single-dash aliases: `-tp`, `-pp`, `-dp` and `-q` are `--tensor-parallel-size`, `--pipeline-parallel-size`,
`--data-parallel-size` and `--quantization`. Other single-dash words (`-O3` among them) are not read.

## Classes

| Class | Settings | What a difference does |
|---|---|---|
| behavior | precision, quantization, KV cache dtype, context length, model/revision/tokenizer, chat template, tool-call parser, `--enable-auto-tool-choice`, reasoning parser, structured output backend, generation config, RoPE scaling, image (engine version) | answers differ, requests fail, or tool calls break on one site only |
| capacity | memory utilization, `max-num-seqs`, batched tokens, chunked prefill, prefix caching, speculative decoding, parallelism, block size, offload, LoRA limits, CUDA graphs | one site carries less or is slower; spillover arrives earlier than planned |
| other | the rest | listed with `--all` |

Values a site derives from its hardware (the number of KV blocks) and ports, hosts and log settings are not compared.

A setting given on one site's command line and not on another's is drift (one is the default, and defaults change
between versions). A value only *reported* by an engine's metrics, or an image tag, says nothing about a site that
doesn't report it, so only reported values that disagree are shown.

## Limits

Defaults are not known: "(default)" against an explicit value may be the same value on that engine version. Settings
passed through environment variables or config files mounted into the container are not read. Only vLLM's flag
names are recognised for the classes; SGLang and TensorRT-LLM settings are compared but land in "other".
