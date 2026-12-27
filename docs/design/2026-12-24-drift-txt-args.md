# drift: a command line saved as `.txt` is a command line

Date: 2026-12-24. Status: draft PR.

## Problem

`inference-ops/src/drift.mjs` `fromFile` picks a reader per `--site` file. Any name ending in `.txt` went to the
`/metrics` reader, which keeps only `vllm:cache_config_info` series. A vLLM command line saved as `.txt` therefore
read as an empty scrape: no settings, no model, and the file dropped out of the comparison without a word.
`inference-ops/docs/drift.md` shows exactly that layout (`--site cloud=cloud/args.txt,cloud/metrics.prom`).

Reproduction on `main` (`inference-ops/examples`, files copied under new names):

- `--site neocloud=neo.txt --site cloud=args.txt --fail` (the shipped `drift-neocloud.args` and `drift-cloud.args`)
  printed an empty line and exited 0. The same files as `.args` report 4 behavior differences (32,768 vs 131,072
  context, fp8 KV cache, a missing tool parser and `--enable-auto-tool-choice`) and exit 3.
- `--site dc1=drift-dc1.yaml --site cloud=args.txt,drift-cloud.prom` listed the cloud site's context, tool parser,
  model and tensor parallelism as `(default)`; only the scrape's labels were read.

The same silence hit any file that gave nothing: a scrape without `vllm:cache_config_info`, a blank command line, a
manifest container with neither args nor image.

## Change

- `fromFile`: `.prom` and `.metrics` stay scrapes by name; `.txt` is no longer one by name. Content still decides
  first: `# HELP` / `# TYPE` lines or a line starting `vllm:` make any file a scrape, so `curl …/metrics > metrics.txt`
  (which always carries `# HELP` lines) still reads as metrics.
- `commands/drift.mjs`: a site file that yields no settings (no model in a scrape, an empty settings object for a
  command line or every manifest container) is a `UsageError`, exit 2, naming the site, the file and what was
  expected.

## Trade-offs and assumptions

- A `.txt` scrape with neither `# HELP`/`# TYPE` lines nor `vllm:` series is now read as a command line and then
  refused as empty (exit 2). vLLM's `/metrics` output always has both (from memory of the Prometheus text format and
  vLLM's exporter, not re-checked for this change), so only a hand-trimmed file is affected, and it fails loudly.
- A scrape that has no `vllm:cache_config_info` next to a command line used to be ignored; it is now exit 2. The
  user named the file, so a file that contributes nothing is more likely a wrong path or wrong engine than a choice.
- `--json` keeps its shape; output changes only for inputs that were misread or dropped before.
- `fromFile` is also `aiinfra inference bom`'s reader, so an `args.txt` site now appears in the bill of materials
  instead of being missing from it (checked in the new test). The exit-2 check on empty files is in `drift`'s command
  only; `bom` keeps its behaviour for such files, to keep this change to one command's contract.
- The shared parser (`words`, `fromArgs`) used by `vllm-preflight`, `probes`, `kube-preflight` and fleetops' disagg
  adapter is untouched.
