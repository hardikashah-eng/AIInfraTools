// Upstream metric and label renames that break dashboards and alert rules without an error, for `gpu-health
// metrics-lint`. Only renames checked against the upstream release notes or docs linked here are listed: a wrong
// entry would tell people to rewrite a query that works. Add an entry only with its source.
//
// release   who changed it, as the messages say it ("dcgm-exporter 4.10.0")
// meaning   'same'     the replacement carries the same value: swap the name
//           'changed'  the replacement measures something different: rewrite the query (see `rewrite`)

export const SOURCES = {
  dcgm410: 'https://newreleases.io/project/github/NVIDIA/dcgm-exporter/release/4.10.0',
  dcgm49: 'https://newreleases.io/project/github/NVIDIA/dcgm-exporter/release/4.9.0',
  dynamo: 'https://docs.nvidia.com/dynamo/dev/reference/observability/metrics-catalog',
};

const DCGM410 = 'dcgm-exporter 4.10.0', DCGM49 = 'dcgm-exporter 4.9.0', DYNAMO = 'NVIDIA Dynamo\'s metrics catalog (old name deprecated)';
const dcgm410 = (from, to) => ({ from, to, meaning: 'same', release: DCGM410, source: SOURCES.dcgm410,
  note: 'Same unit (bytes per second); the name now says so. The collectors shipped with 4.10.0 use the new name; a custom collector CSV can still export the old one.' });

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
];

// label renames: a label on every series of the exporter
export const LABEL_RENAMES = [
  { from: 'DCGM_FI_DRIVER_VERSION', to: 'DCGM_FI_SYSTEM_DRIVER_VERSION', meaning: 'same', release: DCGM49, source: SOURCES.dcgm49,
    note: 'It is the driver-version label on every dcgm-exporter series.' },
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
