# Trace lint: is this trace export fit to use, and fit to keep?

A cross-site trace is evidence only if it can be read and only if it holds nothing it shouldn't. In a hybrid stack the
trace comes from many hands: the gateway, each site's engines, agents and SDKs, at different instrumentation versions.
Some ways it goes wrong:

- a neocloud service exports with no site, so its spans can't be placed
- a gateway still writes `gen_ai.system`, so dashboards grouped by `gen_ai.provider.name` miss it
- an agent framework records the full prompt, a customer's email in it, in the trace backend of another region
- the clocks disagree, so the engine's span starts before the gateway called it

`aiinfra hybrid lint` reads an OTLP/JSON export and reports all of these.

```bash
aiinfra hybrid lint --input traces.json                       # the report
aiinfra hybrid lint --input traces.json --fail                # CI: exit 3 on an error (with --strict, a warning too)
aiinfra hybrid lint --input traces.json --rules lint.json --json
```

The input is one `ExportTraceServiceRequest`, an array of them, or JSON lines (the collector's file exporter). Run it
on a sample export from each site before it goes to a shared backend, and in CI on the traces an integration test
produces.

## Rules

| Rule | Level | What it finds |
| --- | --- | --- |
| `privacy/content-captured` | error | Prompt, completion, system-instruction or tool-call content in attributes (`gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.call.arguments`/`result`, the older `gen_ai.prompt`/`completion` and indexed `gen_ai.prompt.N.*`, OpenInference `input.value`/`output.value`, `llm.input_messages`) or in GenAI message events |
| `privacy/pii` | error | A value that looks like an email address, a payment card number (Luhn-checked), a US SSN or an international phone number |
| `privacy/secret` | error | A value that looks like a credential: a private key, AWS key id, GitHub or Slack token, `sk-…` API key, JWT, bearer token, or a key in a URL query |
| `resource/no-service-name` | error | A resource has no `service.name` |
| `genai/missing-operation` | error | A GenAI client span has no `gen_ai.operation.name` |
| `genai/missing-provider` | error | A GenAI client span has neither `gen_ai.provider.name` nor the deprecated `gen_ai.system` |
| `span/negative-duration` | error | A span ends before it starts |
| `span/duplicate-id` | error | Two different spans share a trace and span id |
| `privacy/user-id` | warning | `enduser.id`, `user.id`, `user.email` and similar on a span or resource |
| `resource/unknown-service` | warning | `unknown_service:*`, the SDK default |
| `resource/no-site` | warning | A resource names none of the site keys (default `site`, `cloud.region`, `cloud.availability_zone`, `k8s.cluster.name`) |
| `genai/deprecated-attribute` | warning | `gen_ai.system`, `gen_ai.usage.prompt_tokens`/`completion_tokens`, `gen_ai.prompt`/`completion`, and `gen_ai.usage.cache_creation.input_tokens` (renamed `gen_ai.usage.cache_write.input_tokens` in semantic-conventions-genai v0.1.0, [PR #374](https://github.com/open-telemetry/semantic-conventions-genai/pull/374)) |
| `genai/missing-model` | warning | An inference span (`chat`, `text_completion`, `generate_content`, `responses`) has no `gen_ai.request.model` |
| `genai/error-without-type` | warning | A failed GenAI span has no `error.type` |
| `schema/mixed` | warning | Services export different semantic-convention versions (`schemaUrl`) |
| `clock/causality` | warning | A child on another machine starts before its parent, or a server ends after its client; see [CLOCKS.md](CLOCKS.md) and `aiinfra fix-skew` |
| `span/missing-time` | warning | A span has no start or end time |
| `genai/missing-usage` | note | A successful inference span records no token usage |
| `schema/missing` | note | No `schemaUrl`, so the convention version is unknown |
| `span/orphan` | note | A span's parent is not in the export: expected for a partial export, a sign of broken tail sampling otherwise |

A GenAI *client* span is one with `gen_ai.operation.name`, a span named for a GenAI operation (`chat …`, `embeddings
…`, `execute_tool …`), or a CLIENT span with `gen_ai.*` attributes. An engine's own server span, such as vLLM's
`llm_request`, carries `gen_ai.*` attributes but no operation; it is counted and checked for deprecated attributes
only. The attribute names follow the OpenTelemetry GenAI semantic conventions, which moved out of the core
semantic-conventions repository into `semantic-conventions-genai` in 2026. In those conventions the content
attributes are Opt-In.

Findings are grouped by rule, service and attribute, with a count and up to three example spans (`trace…/span`). A
flagged value is never printed or returned. The finding carries its kind and a mask (`ja… (20 chars)`), so the output
can go into a ticket or an [evidence pack](../../inference-ops/docs/evidence.md) without leaking what it found.

## Rules file

```json
{
  "site_keys": ["site", "cloud.region"],
  "allow_content": false,
  "pii": true,
  "secrets": true,
  "ignore_keys": ["user.id"]
}
```

`ignore_keys` lists attribute keys to skip, on resources and spans alike (a nested key as `parent.child`): no
user-id or content finding and no PII or credential scan for them. An event attribute is named as its finding shows
it (`event gen_ai.user.message: content`).

`--allow-content` is the same as `"allow_content": true`, for a pipeline where content capture is deliberate and the
backend is cleared for it.

## Limits

The patterns find common shapes, not all personal data: names, addresses and free-text identifiers are not detected,
and a value that matches a pattern may be harmless (a test card number, a support address). Content that is hashed or
truncated by the instrumentation is not recognised as content. The clock check needs spans from at least two machines
in one trace.
