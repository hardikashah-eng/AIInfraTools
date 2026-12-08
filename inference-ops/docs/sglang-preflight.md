# SGLang upgrade preflight

Check a local JSON/YAML profile without starting a server or GPU job:

```sh
printf '%s\n' '{"args":["--disable-cuda-graph"],"config":{"attention_backend":"nsa"}}' |
  aiinfra inference sglang-preflight --profile - --target 1.0 --fail --json
```

Give the flattened launch arguments as an array and any already-resolved YAML server settings under `config`.
The tool reports known removed flags and choice values as advisories for 0.5 and blockers for 1.0.
With `--fail`, a blocker exits 3. Input problems exit 2. Values that don't match a curated check are not
reported as compatible. This is not validation of the entire profile, environment, request API, or hardware;
run a staged startup check before rollout.

Sources: [SGLang 1.0 release notes](https://github.com/sgl-project/sglang/releases/tag/v1.0.0)
and [upstream removals](https://github.com/sgl-project/sglang/pull/51074).
