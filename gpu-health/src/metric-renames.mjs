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
  amdExporter: 'https://instinct.docs.amd.com/projects/device-metrics-exporter/en/latest/releasenotes.html',
  dcgmExporterNotes: 'https://docs.nvidia.com/datacenter/dcgm/latest/release-notes/dcgm-exporter.html',
  semconv146: 'https://github.com/open-telemetry/semantic-conventions/releases',
  dynamoLedger: 'https://docs.nvidia.com/dynamo/reference/releases/deprecations',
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

// AMD device-metrics-exporter v1.4.0 ("Issues Fixed"): "fixed metric naming discrepancies between config field and
// exported field", with a table of 17 old → new Prometheus names, listed here exactly as the table gives them (no
// other neighbor or counter is inferred from the pattern). The notes do not say whether the old names keep working
// or what the values are; a naming fix is read as the same value under the new name.
const AMD140 = 'AMD device-metrics-exporter v1.4.0';
const AMD140_NOTE = 'The release notes call it a fix to "metric naming discrepancies between config field and exported field": the exported name now follows the config field. They do not say whether the old name is still exported; the value is taken to be unchanged.';
const amd140 = (from, to) => ({ from, to, meaning: 'same', release: AMD140, source: SOURCES.amdExporter, note: AMD140_NOTE });
const AMD_RENAMES = [
  amd140('xgmi_neighbor_0_nop_tx', 'gpu_xgmi_nbr_0_nop_tx'),
  amd140('xgmi_neighbor_1_nop_tx', 'gpu_xgmi_nbr_1_nop_tx'),
  amd140('xgmi_neighbor_0_request_tx', 'gpu_xgmi_nbr_0_req_tx'),
  amd140('xgmi_neighbor_0_response_tx', 'gpu_xgmi_nbr_0_resp_tx'),
  amd140('xgmi_neighbor_1_response_tx', 'gpu_xgmi_nbr_1_resp_tx'),
  amd140('xgmi_neighbor_0_beats_tx', 'gpu_xgmi_nbr_0_beats_tx'),
  amd140('xgmi_neighbor_1_beats_tx', 'gpu_xgmi_nbr_1_beats_tx'),
  amd140('xgmi_neighbor_0_tx_throughput', 'gpu_xgmi_nbr_0_tx_thrput'),
  amd140('xgmi_neighbor_1_tx_throughput', 'gpu_xgmi_nbr_1_tx_thrput'),
  amd140('xgmi_neighbor_2_tx_throughput', 'gpu_xgmi_nbr_2_tx_thrput'),
  amd140('xgmi_neighbor_3_tx_throughput', 'gpu_xgmi_nbr_3_tx_thrput'),
  amd140('xgmi_neighbor_4_tx_throughput', 'gpu_xgmi_nbr_4_tx_thrput'),
  amd140('xgmi_neighbor_5_tx_throughput', 'gpu_xgmi_nbr_5_tx_thrput'),
  amd140('gpu_violation_vr_thermal_tracking_accumulated', 'gpu_violation_vr_thermal_residency_accumulated'),
  { ...amd140('pcie_nac_received_count', 'pcie_nack_received_count'),
    note: `${AMD140_NOTE} This one is also a config field: a config.json that names pcie_nac_received_count has to name pcie_nack_received_count instead (the release notes say so).` },
  amd140('gpu_violation_proc_hot_residency_accumulated', 'gpu_violation_processor_hot_residency_accumulated'),
  amd140('gpu_violation_soc_thermal_residency_accumulated', 'gpu_violation_socket_thermal_residency_accumulated'),
];

// OpenTelemetry semantic conventions v1.46.0 (14 December 2026), Kubernetes attributes. Breaking change (PR #4156):
// k8s.volume.name and k8s.volume.type, which describe an entry of a Pod's spec volumes, become k8s.pod.volume.name and
// k8s.pod.volume.type, and the k8s.pod.volume.* metrics (available, capacity, usage, inode.count, inode.used,
// inode.free) use the new names; the old attributes are deprecated. Deprecation (PR #1755): k8s.hpa.scaletargetref.*
// (kind, name, api_version) becomes k8s.hpa.scale_target_ref.*. Names below are as Prometheus stores OTLP attributes
// promoted to labels by default (dots to underscores). Inference dashboards meet them on model-weight volumes (cache
// fill, PVC capacity) and on the autoscaler of each engine Deployment.
const SEMCONV146 = 'OpenTelemetry semantic conventions v1.46.0';
const SEMCONV146_WHEN = 'the instrumentation or Collector moves to semantic conventions v1.46.0';
const K8S_VOLUME_NOTE = 'Listed as a breaking change (PR #4156): the attributes describe an entry of the Pod\'s spec volumes, so they move under k8s.pod.volume.*, and the k8s.pod.volume.* metrics carry the new names. The old attributes are deprecated, not removed, so emitters may carry either while they move. They are labels only where resource or metric attributes are promoted to labels; a join through target_info uses the same names.';
const K8S_HPA_NOTE = 'Listed as a deprecation (PR #1755): the old attributes are deprecated, not removed, so emitters may carry either while they move. A panel that joins an autoscaler to the engine Deployment it scales matches on these.';
const k8s146 = (from, to, note) => ({ from, to, meaning: 'same', release: SEMCONV146, source: SOURCES.semconv146, upgradeWhen: SEMCONV146_WHEN, note });
const K8S_RENAMES = [
  k8s146('k8s_volume_name', 'k8s_pod_volume_name', K8S_VOLUME_NOTE),
  k8s146('k8s_volume_type', 'k8s_pod_volume_type', `${K8S_VOLUME_NOTE} v1.46.0 also deprecates the local member of k8s.pod.volume.type in favor of k8s.persistentvolume.type.`),
  k8s146('k8s_hpa_scaletargetref_kind', 'k8s_hpa_scale_target_ref_kind', K8S_HPA_NOTE),
  k8s146('k8s_hpa_scaletargetref_name', 'k8s_hpa_scale_target_ref_name', K8S_HPA_NOTE),
  k8s146('k8s_hpa_scaletargetref_api_version', 'k8s_hpa_scale_target_ref_api_version', K8S_HPA_NOTE),
];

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
  ...AMD_RENAMES,
];

// label renames: a label on every series of the exporter
export const LABEL_RENAMES = [
  { from: 'DCGM_FI_DRIVER_VERSION', to: 'DCGM_FI_SYSTEM_DRIVER_VERSION', meaning: 'same', release: DCGM49, source: SOURCES.dcgm49,
    note: 'It is the driver-version label on every dcgm-exporter series.' },
  { from: 'gen_ai_token_type', to: null, meaning: 'removed', release: GENAI, source: SOURCES.genai,
    replacedBy: [IN, OUT, OP_IN + '_bucket', OP_IN + '_count', OP_OUT + '_bucket', OP_OUT + '_count'],
    note: 'The new token metrics have no token-type label: the type is in the metric name (input_tokens, output_tokens, cache_read, cache_write, reasoning), and gen_ai_token_modality (text, image, audio…) is the new breakdown.' },
  { from: 'Hostname', to: 'hostname', meaning: 'same', release: 'dcgm-exporter 4.6.0-4.8.3', source: SOURCES.dcgmExporterNotes,
    note: 'The release notes list "Rename the Hostname label to hostname" (PR #655) and do not say the old spelling is kept. PromQL label names are case-sensitive. A scrape config that sets Hostname itself (from the node name, as this repo\'s Helm collector does) still carries it: only the exporter\'s own label moves, so check a real scrape before rewriting.' },
  ...K8S_RENAMES,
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

// Series and labels that go blank, or read wrong, only in some configurations: the name is not renamed, so the query
// is right, but it reports nothing (or something unreliable) where the condition holds. Checked when a query reads
// them; how sure the finding is depends on the scrape (see metrics-lint.mjs).
//
// metric|label   the Prometheus name. AMD's release notes name fields by their config spelling (GPU_AFID_ERRORS,
//                KFD_PROCESS_ID); the exporter writes them in lower case, as the notes' own gpu_afid_errors and
//                gpu-health's AMD profile (gpu_ecc_correct_total, gpu_id) show. Both spellings of the label are listed.
// effect         'blank'      not exported while the condition holds
//                'unreliable' exported, with a known issue upstream does not describe further
//                'deprecated' deprecated where the condition holds; replacements, if any, in `replacements`
// noScrape       the severity without a scrape: 'info' when the condition is a setting most fleets leave off, 'warning'
//                when an ordinary upgrade brings it
// fix            what to do about it
const AMD154 = 'AMD device-metrics-exporter v1.5.4';
const HIGH_RES = 'high-resolution mode (CommonConfig.HighResolution) is on';
const HIGH_RES_NOTE = 'High-resolution mode samples between scrapes and serves the latest sample from /metrics; the v1.5.4 known issues list what it turns off.';
const highRes = x => ({ release: AMD154, when: HIGH_RES, source: SOURCES.amdExporter, noScrape: 'info', ...x });
const AMD_DEPRECATED_NOTE = 'The v1.4.0 release notes list these three as deprecated from the 6.14.14 driver onwards and name GPU_VCN_BUSY_INSTANTANEOUS and GPU_JPEG_BUSY_INSTANTANEOUS as the fields that replace them, without pairing old and new; nothing is named for MMA activity.';
const amdDeprecated = metric => ({ metric, effect: 'deprecated', release: AMD140, when: 'the GPU driver is 6.14.14 or later', source: SOURCES.amdExporter, noScrape: 'warning',
  replacements: ['gpu_vcn_busy_instantaneous', 'gpu_jpeg_busy_instantaneous'], note: AMD_DEPRECATED_NOTE,
  fix: metric === 'gpu_mma_activity' ? 'no replacement is named for MMA activity: plan the panel or alert around gpu_gfx_activity, or drop it, before the driver moves to 6.14.14'
    : `on drivers from 6.14.14, query gpu_vcn_busy_instantaneous or gpu_jpeg_busy_instantaneous instead (check on one node which one carries what ${metric} did: the notes don't pair them)` });
export const CONDITIONAL = [
  highRes({ metric: 'gpu_afid_errors', effect: 'blank', note: `${HIGH_RES_NOTE} gpu_afid_errors is one of them.`,
    fix: 'keep high-resolution mode off on the nodes this panel or alert watches, or read AFID errors another way there' }),
  highRes({ label: 'KFD_PROCESS_ID', effect: 'blank', note: `${HIGH_RES_NOTE} The KFD_PROCESS_ID label is one of them, so per-process breakdowns go empty.`,
    fix: 'keep high-resolution mode off where per-process breakdowns are needed, or group by pod instead' }),
  highRes({ label: 'kfd_process_id', effect: 'blank', note: `${HIGH_RES_NOTE} The KFD_PROCESS_ID label is one of them, so per-process breakdowns go empty.`,
    fix: 'keep high-resolution mode off where per-process breakdowns are needed, or group by pod instead' }),
  highRes({ metric: 'gpu_ecc_correct_total', effect: 'unreliable', note: 'The v1.5.4 known issues say total ECC counters (correctable, uncorrectable and deferred) have a known issue in high-resolution mode, without saying what it is. Basic ECC-based health is still reported.',
    fix: 'where high-resolution mode is on, don\'t page on this total alone: confirm with the exporter\'s ECC health or amd-smi on the node' }),
  highRes({ metric: 'gpu_ecc_uncorrect_total', effect: 'unreliable', note: 'The v1.5.4 known issues say total ECC counters (correctable, uncorrectable and deferred) have a known issue in high-resolution mode, without saying what it is. Basic ECC-based health is still reported.',
    fix: 'where high-resolution mode is on, don\'t page on this total alone: confirm with the exporter\'s ECC health or amd-smi on the node' }),
  amdDeprecated('gpu_mma_activity'),
  amdDeprecated('gpu_jpeg_activity'),
  amdDeprecated('gpu_vcn_activity'),
];

// Label VALUES an upstream release rewrites: the label keeps its name, so a renamed-label check passes, but a matcher
// on the old value selects nothing.
//   labels     the labels whose values change
//   matches    (op, value) → true when this matcher selects the old form and not the new one
//   rewrite    (value) → the matcher value in the new form, or null when it can't be derived
//   old, now   (value seen in a scrape) → true when it is in the old or the new form
//   upcoming   the release is announced, not shipped
const decimalOnly = v => /^\d+$/.test(v) && Number(v) >= 10; // 0–9 read the same in hex
const digitRegex = v => /^(\^?\(?(\[0-9\]|\\d)(\+|\*|\{\d+(,\d*)?\})\)?\$?|\d+(\|\d+)*)$/.test(v); // [0-9]+, \d+, ^[0-9]{2,}$, 12|34
export const LABEL_VALUE_CHANGES = [
  { id: 'dynamo-pool-relay', labels: ['service'], release: 'NVIDIA Dynamo v1.7.0', source: `${SOURCES.dynamoLedger} https://github.com/ai-dynamo/dynamo/pull/17215`,
    matches: (op, v) => (op === '=' || op === '!=') && v === 'kv_dc_relay' || (op === '=~' || op === '!~') && /(^|[|(^])kv_dc_relay($|[|)$])/.test(v) && !/pool_relay/.test(v),
    rewrite: v => v.replace(/kv_dc_relay/g, 'pool_relay'), old: v => v === 'kv_dc_relay', now: v => v === 'pool_relay',
    what: 'renames the KV DC Relay to Pool Relay with no aliases, so its series carry service="pool_relay", not service="kv_dc_relay"' },
  { id: 'dynamo-hex-ids', labels: ['worker_id', 'router_worker_id', 'router_id'], release: 'NVIDIA Dynamo v1.9.0 (upcoming in the ledger)', upcoming: true, source: `${SOURCES.dynamoLedger} https://github.com/ai-dynamo/dynamo/pull/19460`,
    matches: (op, v) => ((op === '=' || op === '!=') && decimalOnly(v)) || ((op === '=~' || op === '!~') && digitRegex(v) && (!/^\d+(\|\d+)*$/.test(v) || v.split('|').some(decimalOnly))),
    rewrite: v => (/^\d+(\|\d+)*$/.test(v) ? v.split('|').map(x => Number(x).toString(16)).join('|') : /\[0-9\]|\\d/.test(v) ? v.replace(/\[0-9\]|\\d/g, '[0-9a-f]') : null),
    old: v => /^\d+$/.test(v) && Number(v) >= 10, now: v => /^[0-9a-f]+$/.test(v) && /[a-f]/.test(v),
    what: 'writes the discovery instance IDs in the worker_id, router_worker_id and router_id labels as lowercase hex (worker 123 becomes worker_id="7b")' },
];
export const VALUE_CHANGE_BY_LABEL = Object.fromEntries(LABEL_VALUE_CHANGES.flatMap(c => c.labels.map(l => [l, c])));

export const RENAME_BY_FROM = Object.fromEntries(RENAMES.map(r => [r.from, r]));
export const LABEL_BY_FROM = Object.fromEntries(LABEL_RENAMES.map(r => [r.from, r]));
export const UNIT_BY_FROM = Object.fromEntries(UNIT_CHANGES.map(r => [r.from, r]));
export const CONDITIONAL_BY_METRIC = Object.fromEntries(CONDITIONAL.filter(c => c.metric).map(c => [c.metric, c]));
export const CONDITIONAL_BY_LABEL = Object.fromEntries(CONDITIONAL.filter(c => c.label).map(c => [c.label, c]));
