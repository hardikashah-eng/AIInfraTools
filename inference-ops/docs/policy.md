# policy: one gate for the gateway config and the serving manifests

A platform team writes the rules once: which data class may go to which regions, which models are approved, that
every deployment is rate-limited, that serving images come from the internal registry by digest, that nobody runs
`--trust-remote-code`. Today those rules live in a wiki and in reviewers' heads, and the gateway config and the
Kubernetes manifests are reviewed by different people. This command checks both against one policy file, before they
deploy, and names the rule, the file and the line for every finding. With `--sarif` the findings show on the pull
request through code scanning.

```bash
aiinfra inference policy --policy policy.yaml --config litellm.yaml --manifests serving.yaml          # the report
aiinfra inference policy --policy policy.yaml --config litellm.yaml --manifests serving.yaml \
  --sarif policy.sarif --fail                                                                       # CI: exit 3 on an error
```

## The policy

The residency policy's `classes` and `regions` (see [residency.md](residency.md)), plus three optional sections.
`keys` is read by [keys](keys.md); the example is [examples/policy.yaml](../examples/policy.yaml).

```yaml
gateway:
  models: [hosted_vllm/meta-llama/*, bedrock/meta.llama3-3-*]   # approved underlying models (patterns)
  require_limits: true                  # every deployment sets rpm or tpm
  require_fallback: [support-agent]     # groups (patterns) that must fail over somewhere
  forbid_default_fallbacks: true        # default_fallbacks (or a fallbacks "*" entry) applies to every group, whatever it carries
workloads:
  registries: [registry.internal.example/*]
  require_digest: true                  # images by @sha256, not a tag
  forbid_args: [--trust-remote-code]    # in a container's command or args (also --flag=value)
  require_labels: [data-class, owner]
  class_label: data-class               # the label naming the data class a workload carries
  region_label: topology.kubernetes.io/region
```

## Rules

| Rule | Level | What it finds |
| --- | --- | --- |
| `residency/leak` | error | A data class can reach a deployment outside its allowed regions, through fallbacks, aliases, wildcards or `default_fallbacks`. The line is the fallback or alias that opens the path. |
| `residency/unknown-region` | warning | A path reaches a deployment whose region can't be read from the file |
| `residency/missing-deployment` | error | A fallback leads to a group with no deployment |
| `gateway/unapproved-model` | error | A deployment serves a model not in `gateway.models` |
| `gateway/wildcard-deployment` | error | A wildcard deployment (`openai/*`) admits models nobody approved, unless the exact wildcard is approved |
| `gateway/no-limits` | warning | A deployment sets neither `rpm` nor `tpm` |
| `gateway/no-fallback` | error | A group in `require_fallback` has no fallback: no `fallbacks` entry of its own and no `"*"` entry or `default_fallbacks`, or an empty entry of its own (which overrides both, as in LiteLLM) |
| `gateway/default-fallbacks` | error | `default_fallbacks`, or a `fallbacks` entry keyed `"*"` (LiteLLM's generic fallback, which it treats the same way), is set while forbidden |
| `workload/registry` | error | An image is from a registry not in `workloads.registries` |
| `workload/unpinned-image` | error | An image is referenced by tag |
| `workload/forbidden-arg` | error | A container runs with a forbidden argument |
| `workload/missing-label` | warning | A workload lacks a required label |
| `workload/region` | error | A workload carrying a class is pinned (node selector or required node affinity) to a region the class does not allow |
| `workload/region-unpinned` | warning | A workload carrying a class can be scheduled in any region: no region node selector, or a required node affinity term without a region `In` (terms are alternatives, so one such term admits every region) |
| `workload/unknown-class` | error | A workload names a class the policy does not define |

Manifests are Deployments, StatefulSets, DaemonSets, Jobs, CronJobs, Pods, LeaderWorkerSets and KServe
InferenceServices (the predictor's containers; the model it names in `storageUri` or `model` is not checked), as multi-document YAML, JSON, or a `kubectl get -o json` List. Init
containers are checked too.

`--fail` exits 3 when there is an error finding; with `--strict`, a warning too. `--json` prints the report
(`kind: aiinfra.inference.policy`), which [evidence](evidence.md) packs.

## In CI

```yaml
- run: npx aiinfra inference policy --policy policy.yaml --config gateway/litellm.yaml --manifests deploy/serving.yaml --sarif policy.sarif --fail
- if: always()
  uses: github/codeql-action/upload-sarif@v3
  with: { sarif_file: policy.sarif, category: aiinfra-policy }
```

## Limits

It reads files, not the running system: a key's model list, a team override or a tag-based route in the proxy
database is not seen (see [keys](keys.md) for keys and teams), and admission controllers or mutating webhooks can
change a manifest after this check. It is a pre-deploy gate, and pairs with an admission policy (Kyverno, Gatekeeper)
for what is actually admitted.
