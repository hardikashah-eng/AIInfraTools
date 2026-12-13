// Upstream metric and label renames that break dashboards and alert rules without an error, for `gpu-health
// metrics-lint`. Only renames checked against the upstream release notes or docs linked here are listed: a wrong
// entry would tell people to rewrite a query that works. Add an entry only with its source.
//
// release   who changed it, as the messages say it ("dcgm-exporter 4.10.0")
// meaning   'same'     the replacement carries the same value: swap the name
//           'changed'  the replacement measures something different: rewrite the query (see `rewrite`)
//           'removed'  (labels) the label is gone; the replacement splits by metric name instead (see `replacedBy`)
// variants  optional, keyed by the value of a matcher on `variantLabel` in the same query: a replacement and a rewrite
//           for that value (gen_ai_token_type="input" → the input-token counter)
// mixed     optional, appended when a scrape still exports the old name: what running both conventions means

export const SOURCES = {
  dcgm410: 'https://newreleases.io/project/github/NVIDIA/dcgm-exporter/release/4.10.0',
  dcgm49: 'https://newreleases.io/project/github/NVIDIA/dcgm-exporter/release/4.9.0',
  dynamo: 'https://docs.nvidia.com/dynamo/dev/reference/observability/metrics-catalog',
  genai: 'https://github.com/open-telemetry/semantic-conventions-genai/pull/374',
  genaiPython: 'https://github.com/open-telemetry/opentelemetry-python-genai/issues/1176',
};

const DCGM410 = 'dcgm-exporter 4.10.0', DCGM49 = 'dcgm-exporter 4.9.0', DYNAMO = 'NVIDIA Dynamo\'s metrics catalog (old name deprecated)';
const dcgm410 = (from, to) => ({ from, to, meaning: 'same', release: DCGM410, source: SOURCES.dcgm410,
  note: 'Same unit (bytes per second); the name now says so. The collectors shipped with 4.10.0 use the new name; a custom collector CSV can still export the old one.' });

// OpenTelemetry GenAI semantic conventions (semantic-conventions-genai, first standalone release v0.1.0): PR #374 removes
// the operation-agnostic gen_ai.client.token.usage histogram and its required gen_ai.token.type attribute, and adds
// monotonic counters by gen_ai.token.modality (gen_ai.client.inference.usage.input_tokens, .output_tokens,
// .cache_read.input_tokens, .cache_write.input_tokens, .reasoning.output_tokens) and per-operation histograms
// (gen_ai.client.inference.operation.input_tokens, .output_tokens). Names below are as Prometheus stores OTLP
// metrics by default: dots to underscores, the {token} unit annotation dropped, _bucket/_sum/_count on histograms and
// _total on counters; the same names with dots kept (Prometheus 3 without escaping) are generated after the list.
const GENAI = 'OpenTelemetry GenAI semantic conventions (semantic-conventions-genai v0.1.0, PR #374)';
const IN = 'gen_ai_client_inference_usage_input_tokens_total', OUT = 'gen_ai_client_inference_usage_output_tokens_total';
const OP_IN = 'gen_ai_client_inference_operation_input_tokens', OP_OUT = 'gen_ai_client_inference_operation_output_tokens';
const GENAI_NOTE = 'The old histogram covered every operation, one observation per token type; the new instruments cover inference (embeddings get gen_ai.client.embeddings.operation.input_tokens), carry gen_ai_token_modality instead of gen_ai_token_type, and count cache reads, cache writes and reasoning tokens in their own counters.';
const GENAI_MIXED = 'Instrumentations move at different times (opentelemetry-python-genai does not emit the new metrics yet, issue #1176), so while some emitters use each convention a query on either name alone undercounts the fleet: add the two.';
const genai = (from, to, rewrite, variants) => ({ from, to, meaning: 'changed', release: GENAI, source: SOURCES.genai, note: GENAI_NOTE, mixed: GENAI_MIXED, rewrite, variantLabel: 'gen_ai_token_type', variants });
const GENAI_RENAMES = [
  genai('gen_ai_client_token_usage_sum', IN,
    `token totals are now counters, one per token type: sum(rate(${IN}[5m])) for input and sum(rate(${OUT}[5m])) for output; a query over both types (by (gen_ai_token_type), or no matcher) becomes one query per counter, or their sum`,
    { input: { to: IN, rewrite: `use the input-token counter and drop the gen_ai_token_type matcher: ${IN} (rate() and sum() as before)` },
      output: { to: OUT, rewrite: `use the output-token counter and drop the gen_ai_token_type matcher: ${OUT} (rate() and sum() as before)` } }),
  genai('gen_ai_client_token_usage_count', OP_IN + '_count',
    `the old _count had one observation per operation and token type (twice per call when both types were recorded); operations are now counted once, by ${OP_IN}_count (or ${OP_OUT}_count)`,
    { input: { to: OP_IN + '_count', rewrite: `count operations with ${OP_IN}_count and drop the gen_ai_token_type matcher` },
      output: { to: OP_OUT + '_count', rewrite: `count operations with ${OP_OUT}_count and drop the gen_ai_token_type matcher` } }),
  genai('gen_ai_client_token_usage_bucket', OP_IN + '_bucket',
    `tokens per operation are now one histogram per direction: histogram_quantile(0.99, sum by (le) (rate(${OP_IN}_bucket[5m]))) for input, ${OP_OUT}_bucket for output; a quantile over both types mixed them, so pick one`,
    { input: { to: OP_IN + '_bucket', rewrite: `use ${OP_IN}_bucket and drop the gen_ai_token_type matcher` },
      output: { to: OP_OUT + '_bucket', rewrite: `use ${OP_OUT}_bucket and drop the gen_ai_token_type matcher` } }),
];
// the same names with the dots kept: {"gen_ai.client.token.usage_sum"} (Prometheus 3 with UTF-8 names and no escaping)
const BASES = { gen_ai_client_token_usage: 'gen_ai.client.token.usage', gen_ai_client_inference_usage_input_tokens: 'gen_ai.client.inference.usage.input_tokens',
  gen_ai_client_inference_usage_output_tokens: 'gen_ai.client.inference.usage.output_tokens', [OP_IN]: 'gen_ai.client.inference.operation.input_tokens', [OP_OUT]: 'gen_ai.client.inference.operation.output_tokens' };
const dotted = n => { const m = /^(.*?)(_bucket|_sum|_count|_total)?$/.exec(n); return BASES[m[1]] ? BASES[m[1]] + (m[2] || '') : n; };
const quoteDotted = t => t.replace(/gen_ai_client_[a-z_]+/g, n => `{"${dotted(n)}"}`);
const dottedRename = r => ({ ...r, from: dotted(r.from), to: dotted(r.to), rewrite: quoteDotted(r.rewrite),
  variants: Object.fromEntries(Object.entries(r.variants).map(([k, v]) => [k, { to: dotted(v.to), rewrite: quoteDotted(v.rewrite) }])) });
export const GENAI_DOTTED = n => dotted(n);

// metric renames
export const RENAMES = [
  dcgm410('DCGM_FI_PROF_PCIE_TX_BYTES', 'DCGM_FI_PROF_PCIE_TX_BYTES_PER_SECOND'),
  dcgm410('DCGM_FI_PROF_PCIE_RX_BYTES', 'DCGM_FI_PROF_PCIE_RX_BYTES_PER_SECOND'),
  dcgm410('DCGM_FI_PROF_NVLINK_TX_BYTES', 'DCGM_FI_PROF_NVLINK_TX_BYTES_PER_SECOND'),
  dcgm410('DCGM_FI_PROF_NVLINK_RX_BYTES', 'DCGM_FI_PROF_NVLINK_RX_BYTES_PER_SECOND'),
  { from: 'dynamo_frontend_inflight_requests', to: 'dynamo_frontend_active_requests', meaning: 'same', release: DYNAMO, source: SOURCES.dynamo,
    note: 'Same value (a gauge); the old name is kept only for backward compatibility.' },
  { from: 'dynamo_frontend_disconnected_clients', to: 'dynamo_frontend_model_cancellation_total', meaning: 'changed', release: DYNAMO, source: SOURCES.dynamo,
    note: 'The old metric is a gauge with no labels; the replacement is a counter of client disconnects and stream closes, labeled by endpoint and request type.',
    rewrite: 'sum(dynamo_frontend_model_cancellation_total) gives the old value; for cancellations per second use sum(rate(dynamo_frontend_model_cancellation_total[5m]))' },
  { from: 'dynamo_frontend_event_loop_stall_total', to: 'dynamo_frontend_event_loop_delay_seconds', meaning: 'changed', release: DYNAMO, source: SOURCES.dynamo,
    note: 'The old counter counts timer delays over 5 ms; the replacement is a histogram of delays for a 10 ms timer.',
    rewrite: 'derive stalls from the histogram buckets, e.g. histogram_quantile(0.99, sum by (le) (rate(dynamo_frontend_event_loop_delay_seconds_bucket[5m])))' },
  { from: 'dynamo_tokio_worker_busy_ratio', to: 'dynamo_tokio_worker_mean_poll_time_ns', meaning: 'changed', release: DYNAMO, source: SOURCES.dynamo,
    note: 'The old gauge is mean poll time rescaled to 0–1000 (1 ms or more reads 1000) and does not measure busy time; the replacement is mean poll time in nanoseconds.',
    rewrite: 'write thresholds in nanoseconds (1 ms = 1e6 ns; old 1000 = 1 ms or more)' },
  // a histogram's _count series stands in for the old counter: the catalog says the values are the same
  { from: 'trtllm_kv_transfer_success_total', to: 'trtllm_kv_transfer_bytes_count', meaning: 'same', release: DYNAMO, source: SOURCES.dynamo,
    note: 'The replacement is the _count series of the trtllm_kv_transfer_bytes histogram, with the same value as the old counter of successful KV cache transfers; the histogram\'s _sum and _bucket series add bytes moved.' },
  ...GENAI_RENAMES,
  ...GENAI_RENAMES.map(dottedRename),
];

// label renames: a label on every series of the exporter
export const LABEL_RENAMES = [
  { from: 'DCGM_FI_DRIVER_VERSION', to: 'DCGM_FI_SYSTEM_DRIVER_VERSION', meaning: 'same', release: DCGM49, source: SOURCES.dcgm49,
    note: 'It is the driver-version label on every dcgm-exporter series.' },
  { from: 'gen_ai_token_type', to: null, meaning: 'removed', release: GENAI, source: SOURCES.genai,
    replacedBy: [IN, OUT, OP_IN + '_bucket', OP_IN + '_count', OP_OUT + '_bucket', OP_OUT + '_count'],
    note: 'The new token metrics have no token-type label: the type is in the metric name (input_tokens, output_tokens, cache_read, cache_write, reasoning), and gen_ai_token_modality (text, image, audio…) is the new breakdown.' },
];

// unit-bearing fields added next to the old ones. Checked only against a scrape: when the exporter you run has only
// the new field, a query on the old one is blank, and its thresholds need the factor.
export const UNIT_CHANGES = [
  { from: 'DCGM_FI_DEV_GPU_UTIL', to: 'DCGM_FI_DEV_GPU_UTIL_RATIO', fromUnit: 'percent, 0–100', toUnit: 'ratio, 0–1; a per-pod sum can exceed 1.0', factor: 0.01,
    how: 'divide percent thresholds by 100 (80 → 0.8)', release: DCGM49, source: SOURCES.dcgm49 },
  { from: 'DCGM_FI_DEV_FB_USED', to: 'DCGM_FI_DEV_FB_USED_BYTES', fromUnit: 'MiB', toUnit: 'bytes', factor: 1048576,
    how: 'multiply MiB thresholds by 1048576 (40960 MiB → 42949672960)', release: DCGM49, source: SOURCES.dcgm49 },
];

// fields added in the same release with no old counterpart (listed for the docs; not a migration target)
export const ADDED = [
  { name: 'DCGM_FI_DEV_FB_CAPACITY_BYTES', unit: 'bytes', note: 'framebuffer capacity in bytes, collected by default', release: DCGM49, source: SOURCES.dcgm49 },
];

export const RENAME_BY_FROM = Object.fromEntries(RENAMES.map(r => [r.from, r]));
export const LABEL_BY_FROM = Object.fromEntries(LABEL_RENAMES.map(r => [r.from, r]));
export const UNIT_BY_FROM = Object.fromEntries(UNIT_CHANGES.map(r => [r.from, r]));
