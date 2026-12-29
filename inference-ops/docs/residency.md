# residency: where can a request really end up?

Gateways route by region, and teams check that each model group's deployments sit in the right place. The leaks
are elsewhere: in the paths a request takes when its first choice fails. An EU group whose primaries are all in
Frankfurt, with a `fallbacks` entry to a global group, sends EU personal data to the US exactly when the EU
deployments are overloaded or down. A `default_fallbacks` entry, or a `"*"` key in `fallbacks`, applies to every
group that has no fallbacks of its own. An alias or a wildcard
deployment (`openai/*`) can serve a name nobody listed. LiteLLM's own multi-region guide notes that location-based
routing alone does not enforce data residency.

This command walks every path, fallbacks included, from each model group to every deployment that can serve it, and
checks each deployment's region against the regions allowed for the data the group carries. It runs in CI on every
change to the gateway config.

```bash
aiinfra inference residency --config litellm.yaml --policy residency.yaml          # the report
aiinfra inference residency --config litellm.yaml --policy residency.yaml --fail   # exit 3 on a leak (CI)
aiinfra inference residency --config agent-router.yaml --policy residency.yaml     # Agent Router (Envoy AI Gateway)
```

## The policy

```yaml
classes:
  eu-personal:                       # a data class
    allowed: [eu-*, europe-*, fra-dc1]   # region patterns it may be processed in
    groups: [support-agent, embed-*]     # model groups (patterns) that carry it
  public:
    allowed: ["*"]
    groups: [chat-global]
regions:
  hosts:                             # api_base host pattern → region (self-hosted and neocloud endpoints)
    "*.fra-dc1.internal": fra-dc1
  providers:                         # providers whose deployments carry no region parameter
    openai: us
```

A deployment's region is, first found: `model_info.region`; the provider's region parameter (`aws_region_name`,
`vertex_location`, `region_name`); the `api_base` host matched against `regions.hosts`; the provider default in
`regions.providers`. Otherwise it is *unknown*: reported, and a failure with `--strict`. Values written as
`os.environ/…` are not resolved: a region read from the environment can't be checked from the file, so give such
deployments `model_info.region`.

## What is walked

From each group a class covers: the group's deployments; the groups its `fallbacks`, `context_window_fallbacks` and
`content_policy_fallbacks` lead to (in `router_settings` or `litellm_settings`), transitively; and, from every group
with no entry of its own of that kind, the generic ones: a `"*"` key and `default_fallbacks`, which LiteLLM's Router
adds as one more `"*"` entry. A group's own entry, even an empty list, overrides them, as in LiteLLM. When both a
`"*"` key and `default_fallbacks` are set, both are walked (LiteLLM takes the last `"*"`, so the report may list a
path it would not take; a gate should err that way). A `"*"` key in `context_window_fallbacks` or
`content_policy_fallbacks` is walked the same way. Also walked: aliases (`model_group_alias`), and wildcard
deployments for a name no group defines. A fallback to a group with no deployment is reported as *missing*. Groups no class covers are listed, so a
new group can't slip in unchecked.

## Amazon Bedrock cross-Region inference profiles

A Bedrock model ID that starts with `global.`, `us.`, `eu.`, `apac.`, `jp.`, `au.`, `ca.`, `in.` or `us-gov.`, an
`inference-profile/…` ARN, or an `application-inference-profile/…` ARN (in `model` or `model_id`) is not a model in the
Region the gateway calls. It is an inference profile, and Bedrock runs the request in one of the profile's destination
Regions. `aws_region_name: eu-central-1` on `bedrock/global.anthropic.claude-sonnet-4-5-20250929-v1:0` looks EU-clean,
and the request "can be processed by compute across supported commercial AWS Regions worldwide"
([global cross-Region inference](https://docs.aws.amazon.com/bedrock/latest/userguide/global-cross-region-inference.html)).
A geographic profile stays in its geography, but which Regions that is depends on the profile and on the Region it is
called from, and AWS says: "Don't rely on the geographic prefix in an inference profile ID alone to determine where
requests can be routed" ([supported Regions and models for inference profiles](https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html)).
An India profile reaches Mumbai and Hyderabad; a class allowed only `ap-south-1` is not clean on it.

So the destinations come from Bedrock itself. Save, per source Region you call from:

```bash
aws bedrock list-inference-profiles --region eu-central-1 > eu-central-1.json
aws bedrock get-inference-profile --inference-profile-identifier ARN --region us-east-1 > app-profile.json   # application profiles
aiinfra inference residency --config litellm.yaml --policy residency.yaml --bedrock-profiles eu-central-1.json,app-profile.json
```

Each profile's `models[].modelArn` names a destination Region; a region-less ARN (`arn:aws:bedrock:::foundation-model/…`)
is any commercial Region. A profile's row is checked on every destination **and** the calling Region (the request is
sent and logged there): all of them must be allowed. Without the files, first found:

1. the policy's `regions.bedrockProfiles`, profile ID patterns → Regions (or Region patterns):

   ```yaml
   regions:
     bedrockProfiles:
       "eu.*": [eu-*]                                  # any EU Region
       "us.amazon.ergo-1.0": [us-east-1, us-east-2, us-west-1, us-west-2]
   ```

2. a `global.` profile is any commercial Region: a violation for any class not allowed `"*"`;
3. anything else is *unknown* (a failure with `--strict`), unless the calling Region itself is not allowed, which is a
   violation already. A class allowed `"*"` takes any profile.

A profile row adds `profile` (`kind`: `global`, `geographic` or `application`; `id`), `sourceRegion` (the calling
Region) and `destinations` (`["*"]` for any) to the JSON; `region` is the destinations joined with commas, or the calling
Region while they are unknown. The same applies on Agent Router to an `AWSBedrock` backend: the model is the
`modelNameOverride`, or the requested model when there is none, and the calling Region is the
`BackendSecurityPolicy`'s `awsCredentials.region`. Other commands that read a deployment's region (`bom`) are unchanged.

This reads the gateway's config before traffic. Path Doctor's [processing evidence](../../hybrid-tracing/docs/PATH-DOCTOR.md)
reads where requests were processed afterwards, from CloudTrail.

## Agent Router (Envoy AI Gateway)

Agent Router is Envoy AI Gateway under its new name (it joined the Agentic AI Foundation in September 2026; the API
group `aigateway.envoyproxy.io`, its v1beta1 CRDs and the `aigw` CLI are unchanged), and KServe v0.21 ships it as its
gateway. Its provider fallback is `priority` on an `AIGatewayRoute`'s `backendRefs`: priority 0 takes the traffic,
priority 1 only when priority 0 fails. That is the same bad-day path as a LiteLLM fallback, so the same audit applies.
Give `--config` the resources instead of a LiteLLM config; they are recognised by their API group, and the policy,
output and exit codes are the same:

```bash
aiinfra inference residency --config agent-router.yaml --policy residency.yaml --fail
kubectl get aigatewayroutes,aiservicebackends,backendsecuritypolicies,backends.gateway.envoyproxy.io -A -o json > live.json
aiinfra inference residency --config live.json --policy residency.yaml --fail   # what the cluster runs
```

The input is YAML documents (`---`) or JSON, a single object, an array or a `kubectl` List. How it is read:

- **Groups.** Each value an `AIGatewayRoute` rule matches on the `x-ai-eg-model` header (the model the client asked
  for) is a model group, which the policy's classes name like LiteLLM groups. A rule with no `x-ai-eg-model` match
  serves any model: it is a catch-all, walked like a LiteLLM wildcard deployment, and reaches only the models no
  other rule names. A `RegularExpression` match is read as a pattern (`.*` and `.+` become `*`); one that can't be
  (alternation, classes) is read as a catch-all, and either is reported in the notes. A model two rules both match
  counts the backends of both.
- **Paths.** Every `backendRef` of the rule is a place the request can go. A priority above 0 shows as
  `priority N fallback` in the path, and the fix names the ref and the rule. Each row carries the ref's `weight` and
  its `share` of the weight at its priority, and `modelNameOverride` (the model sent upstream) when set.
- **Regions, first found.** The region of the `BackendSecurityPolicy` that targets the `AIServiceBackend`
  (`awsCredentials.region`, `gcpCredentials.region`, with `projectName`); the host of its Envoy Gateway `Backend`
  (`spec.endpoints[].fqdn.hostname` or `ip.address`) against `regions.hosts`, so
  `bedrock-runtime.eu-central-1.amazonaws.com`, `europe-west4-aiplatform.googleapis.com` or `myres.openai.azure.com`
  need a host pattern there (Azure credentials carry no region); when no `Backend` is in the input at all, the provider default in `regions.providers` (the
  schema's provider: `OpenAI` → `openai`, `AWSBedrock` → `bedrock`, `AzureOpenAI` → `azure`, `GCPVertexAI` and
  `GCPAnthropic` → `vertex_ai`, `Anthropic` → `anthropic`). A credentials region that disagrees with the host's is
  reported. A `Backend` whose endpoints sit in different regions is one row per endpoint. A `Service` backend (the
  default kind of `AIServiceBackend.spec.backendRef`) is matched as `name.namespace.svc.cluster.local`, then by name
  in `regions.pools`.
- **InferencePools.** A `backendRef` of kind `InferencePool` (`inference.networking.k8s.io`, or the older
  `inference.networking.x-k8s.io`) is a self-hosted pool in the gateway's cluster. Its region comes from the
  policy's `regions.pools`, patterns on `namespace/name` or `name`; otherwise it is unknown.
- **Dangling references** are rows, not crashes: a `backendRef` to an `AIServiceBackend` that isn't in the input, or
  an `AIServiceBackend` whose `Backend` isn't (when the input has Backends), is *missing* and fails `--fail`. A
  `BackendSecurityPolicy` targeting a backend that doesn't exist is a note.

```yaml
regions:
  hosts:
    "bedrock-runtime.eu-central-1.amazonaws.com": eu-central-1
    "europe-west4-aiplatform.googleapis.com": europe-west4
    "myres.openai.azure.com": swedencentral
  pools:                             # InferencePool (and in-cluster Service) → region
    "llm/*": fra-dc1
```

The JSON output has the LiteLLM report's fields, plus `gateway: "agent-router"` and `findings` (notes, each with a
`kind`), and on each row `route`, `rule`, `backendKind`, `schema`, `priority`, `weight`, `share`,
`modelNameOverride` and, when not ok, `fix`.

Fields read: `AIGatewayRoute.spec.rules[].matches[].headers[]` (`name`, `type`, `value`) and `.backendRefs[]`
(`name`, `namespace`, `group`, `kind`, `priority`, `weight`, `modelNameOverride`, which Agent Router ignores on an
InferencePool); `AIServiceBackend.spec.schema.name` and `.backendRef` (`name`, `namespace`, `kind`), and the v1alpha1
`.backendSecurityPolicyRef`; `BackendSecurityPolicy.spec.targetRefs[]`, `awsCredentials.region`,
`gcpCredentials.region` and `.projectName`; `Backend.spec.endpoints[]` (`fqdn.hostname`, `ip.address`, `unix.path`).
Not read: `parentRefs` and the Gateway (every route is assumed attached), other header and path matches (a rule is
assumed to serve every request whose model it matches), `GatewayConfig`, `MCPRoute` (tool calls are not model traffic
here), `BackendTrafficPolicy` retries (a priority 1 ref is counted whether or not a retry would reach it), weight 0
(still counted: one edit from taking traffic), and Gateway API conflict resolution between routes. The example
(`examples/residency-agent-router.yaml`) was built from the upstream API and its provider-fallback example and is
checked against the latest CRDs weekly (`npm run check:formats`); it was not run against a live cluster.

## Limits

The audit reads the config, not traffic: tag-based routing, per-key model access and team-level overrides that live in
the proxy database are not seen. A provider's "region" is where the endpoint runs, or for a Bedrock inference profile where it processes requests;
whether a provider stores data elsewhere (abuse monitoring: Bedrock may keep prompts and outputs in opt-in Regions for
abuse detection, per its inference-profile page) is a contract question this can't answer. Bedrock destinations change
when AWS adds Regions to a profile: refresh the saved `--bedrock-profiles` files with the gateway config.
