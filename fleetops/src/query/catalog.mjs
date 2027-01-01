// The query catalog: one dataset per record kind in the store (src/schema.mjs KINDS), with what each field means.
//
// This is not a second ontology. The datasets are the store's kinds and the field names are the store's own; this file
// adds what a query needs to be safe and what an agent needs to know before it asks:
//   type        string | number | boolean | time (epoch seconds) | object | array
//   unit        in the store's native units (seconds stay seconds, GB stay GB; nothing is converted)
//   percentile  the value is already a percentile over a window (ttftP99): a percentile or mean of it is not a
//               request percentile, so the engine refuses p99(ttftP99) and avg(ttftP99)
//   counter     a cumulative total as the source counts it (eccDbeTotal): summing totals across samples is meaningless,
//               so the engine refuses sum() of it; compare the first and last value of one series (max - min)
//   key         part of what identifies the record (the KINDS required fields)
// Fields not listed here are still queryable by path (records carry whatever their source gave); the catalog says
// they are uncatalogued, and coverage says whether this store has them at all.
import { KINDS } from '../schema.mjs';

const F = (type, unit, desc, flags = {}) => Object.assign({ type }, unit ? { unit } : {}, { desc }, flags);
const S = (desc, flags) => F('string', null, desc, flags), N = (unit, desc, flags) => F('number', unit, desc, flags);
const P = (unit, desc) => N(unit, desc, { percentile: true }), C = (unit, desc) => N(unit, desc, { counter: true });
const R = desc => N('ratio', desc + ' (0..1)');
const T = desc => F('time', 's', desc);

const COMMON = { t: T('when the record applies (epoch seconds; windows end at t)'), source: S('the adapter or tool that wrote the record') };

// grain: what one record is. fields: the documented ones (see the header of src/schema.mjs and each adapter).
export const META = {
  device: { grain: 'one accelerator at one moment (a sample)', fields: {
    node: S('node name'), gpu: S('device index on the node'), site: S('site'), vendor: S('nvidia | amd | google | …'), kind: S('gpu | tpu | …'), sku: S('product name'),
    job: S('the pod or job the exporter labels the sample with, when it does'),
    tensor: R('tensor-pipe active'), sm: R('SM/CU active'), dram: R('HBM bandwidth active'), memUsedGB: N('GB', 'device memory used'), memTotalGB: N('GB', 'device memory'),
    clockMHz: N('MHz', 'SM clock'), throttle: R('share of the interval clock-limited'), tempC: N('°C', 'GPU temperature'), memTempC: N('°C', 'HBM temperature'),
    powerW: N('W', 'board power'), powerBrake: R('share of the interval in power-brake slowdown'),
    eccSbeTotal: C('count', 'single-bit ECC errors since the counter began'), eccDbeTotal: C('count', 'double-bit (uncorrectable) ECC errors since the counter began'),
    remapPending: N('count', 'row remaps pending a reset'), remapFailed: N('count', 'row remaps that failed'),
    linkErrTotal: C('count', 'correctable NVLink/XGMI errors'), linkUeTotal: C('count', 'uncorrectable NVLink/XGMI errors'), faultCountTotal: C('count', "a vendor's cumulative fault counter"),
    faults: F('array', null, 'fault codes in this sample (XIDs, …)') } },
  inventory: { grain: 'one node at one moment: what it holds', fields: {
    node: S('node name'), site: S('site'), region: S('cloud region or the region the site is in (e.g. eu-west)'), vendor: S('vendor'), kind: S('gpu | tpu | …'), sku: S('product name'), devices: N('count', 'accelerators'), deviceMemGB: N('GB', 'memory per device'),
    gpus: F('array', null, 'each GPU: { gpu, uuid, pci, mig? }'), versions: F('object', null, '{ driver, cuda, vbios, firmware, kernel, image, … }') } },
  placement: { grain: 'one pod or job on its devices from start until end (end exclusive)', fields: {
    job: S('job or workload name'), pod: S('pod name'), namespace: S('namespace'), class: S('inference | batch | …'), owner: S('team or owner'), pool: S('serving pool'), node: S('node, when known'),
    start: T('start'), end: T('end (absent while running)'), gpuCount: N('count', 'GPUs held'), devices: F('array', null, 'the devices: { node, gpu } or { uuid }; absent for node-level placements'),
    queueS: N('s', 'from the pod\'s creation until a node was chosen (Kubernetes watcher)'), podPhase: S('Succeeded | Failed | Deleted, once ended (Kubernetes watcher)'), exitCode: N(null, 'first non-zero container exit code'),
    endApprox: F('boolean', null, 'the end was worked out after the fact, not seen'), partitions: N('count', 'GPU partitions held (MIG)'), site: S('site') } },
  queue: { grain: 'one accelerator pod that no node could take, from its creation until it was scheduled or deleted', fields: {
    job: S('job or workload name'), pod: S('pod name'), namespace: S('namespace'), class: S('inference | batch | …'), owner: S('team or owner'), gpuCount: N('count', 'GPUs asked for'), partitions: N('count', 'GPU partitions asked for (MIG)'),
    since: T('created'), reason: S('Unschedulable | SchedulingGated | …'), msg: S('the scheduler\'s message when the reason was first seen'), end: T('end of the wait (absent while waiting)'), outcome: S('scheduled | deleted'), site: S('site') } },
  job: { grain: 'one job: how it ended', fields: { job: S('job'), status: S('ok | failed | killed | cancelled | timeout | retried'), cause: S('device | app | infra | unknown'),
    start: T('start'), end: T('end'), gpus: N('count', 'GPUs'), owner: S('owner') } },
  serving: { grain: 'one serving pool over a window (windowS ending at t)', fields: {
    pool: S('serving pool'), serviceType: S('service type from source labels, e.g. chat or embedding'), model: S('model'), gpu: S('GPU type'), site: S('site the pool serves from'), region: S('region the pool serves from (e.g. eu-west)'), windowS: N('s', 'window length'), rate: N('req/s', 'request rate'), islMean: N('tokens', 'mean input length'), oslMean: N('tokens', 'mean output length'),
    ttftP50: P('s', 'time to first token, p50 over the window'), ttftP99: P('s', 'time to first token, p99 over the window'),
    tpotP50: P('s', 'time per output token, p50 over the window'), tpotP99: P('s', 'time per output token, p99 over the window'),
    kvUsage: R('KV cache in use'), running: N('count', 'requests running'), queued: N('count', 'requests queued'), preemptions: N('count', 'preemptions in the window'),
    cachedShare: R('prompt tokens served from the prefix cache') } },
  gateway: { grain: "one gateway model over a window (LiteLLM)", fields: {
    gateway: S('gateway'), model: S('model'), windowS: N('s', 'window length'), rate: N('req/s', 'request rate'), failRate: R('failed requests'), spend: N('USD', 'spend in the window'),
    ttftP50: P('s', 'time to first token, p50'), ttftP99: P('s', 'time to first token, p99'), latencyP50: P('s', 'latency, p50'), latencyP99: P('s', 'latency, p99'), cachedShare: R('prompt tokens served from cache') } },
  flow: { grain: 'one flow-control priority band in a pool over a window (llm-d, Inference Gateway)', fields: {
    pool: S('pool'), priority: S('priority band'), arrivals: N('count', 'requests that arrived'), dispatched: N('count', 'dispatched'), shed: N('count', 'shed'),
    capacityRejected: N('count', 'rejected for capacity'), ttlEvicted: N('count', 'evicted after their queue TTL'), noEndpoints: N('count', 'failed: no ready endpoint'), cancelled: N('count', 'cancelled by the client'),
    waitP50: P('s', 'queue wait of dispatched requests, p50'), waitP99: P('s', 'queue wait, p99'), saturation: N('ratio', 'pool saturation at the scrape (1 = full)'), tenants: F('object', null, 'per fairness ID: { arrivals, dispatched, shed }') } },
  request: { grain: 'one inference request', fields: {
    pool: S('pool'), traceId: S('trace'), replica: S('replica'), node: S('node'), isl: N('tokens', 'input tokens'), osl: N('tokens', 'output tokens'), cached: N('tokens', 'cached input tokens'),
    ttft: N('s', 'time to first token'), e2e: N('s', 'end to end'), stages: F('object', null, 'seconds per stage: { router, queue, prefill, decode }') } },
  change: { grain: 'one change', fields: { kind: S('deploy | driver | firmware | config | scale | model | policy | hardware | tune | other'), target: S('what changed'), summary: S('summary'),
    from: S('before'), to: S('after'), by: S('who') } },
  health: { grain: 'one gpu-health state change of a device', fields: { key: S('node/gpu'), node: S('node'), gpu: S('device index'), from: S('state before'), to: S('state after'), why: S('why'), faultClass: S('fault class') } },
  log: { grain: 'one meaningful log line', fields: { node: S('node'), gpu: S('device index, when the line names one'), pci: S('PCI address, when the line names one'), gpuUuid: S('GPU or MIG UUID, when the line names one (NVSentinel)'),
    job: S('job'), code: S('XID, AER, NCCL… code'), class: S('ecc | bus | link | firmware | pcie | network | storage | host-memory | cpu | node | app | info'),
    severity: S('hard | soft | ignore | info'), msg: S('the line (redacted)') } },
  span: { grain: 'one OpenTelemetry span', fields: { traceId: S('trace'), spanId: S('span'), parentSpanId: S('parent span'), name: S('span name'), durS: N('s', 'duration'), service: S('service'), node: S('node'), attrs: F('object', null, 'span attributes') } },
  port: { grain: 'one switch or NIC port: counter totals at t', fields: { switch: S('switch or node'), port: S('port'),
    symbolErrors: C('count', 'symbol errors'), linkRecovery: C('count', 'link recoveries'), linkDowned: C('count', 'link down events'), rcvErrors: C('count', 'receive errors'),
    xmitDiscards: C('count', 'transmit discards'), fecUncorrected: C('count', 'uncorrected FEC blocks'), xmitWait: C('count', 'transmit wait ticks'), rxBytes: C('bytes', 'received'), txBytes: C('bytes', 'sent') } },
  memtier: { grain: 'one KV-cache memory tier on one server at t (gauges as of t, counters as totals)', fields: {
    server: S('server'), tier: S('dram | cxl | ssd | dfs | remote'), pool: S('pool'), node: S('node'), capacityBytes: N('bytes', 'capacity'), usedBytes: N('bytes', 'in use'), keys: N('count', 'keys held'),
    lookups: C('count', 'lookups'), misses: C('count', 'misses'), requestedTokens: C('tokens', 'tokens looked up'), hitTokens: C('tokens', 'tokens found'),
    evictions: C('count', 'evictions'), evictedBytes: C('bytes', 'evicted'), latencyMs: N('ms', 'latency'), healthy: F('boolean', null, 'healthy') } },
  storage: { grain: 'I/O against one storage target over a window', fields: { target: S('target'), op: S('read | write | meta'), node: S('node'), job: S('job'), ops: N('count', 'operations'), bytes: N('bytes', 'bytes'), latMs: N('ms', 'latency'), windowS: N('s', 'window') } },
  quota: { grain: "how full one file system, or one project's, user's or group's share of it, is at t", fields: { fs: S('mount point'), scope: S('project | user | group | filesystem'), id: S('the project, user or group'), owner: S('whose it is, as in placement.owner'),
    node: S('the node that reported it (df)'), bytesUsed: N('bytes', 'space used'), bytesLimit: N('bytes', 'space limit or size'), filesUsed: N('count', 'files used'), filesLimit: N('count', 'file limit or inodes') } },
  step: { grain: "one rank's training step", fields: { job: S('job'), rank: N(null, 'rank'), node: S('node'), gpu: S('device'), step: N(null, 'step'), durS: N('s', 'step time'), commS: N('s', 'communication'), dataS: N('s', 'data loading'), computeS: N('s', 'compute'), mfu: R('model FLOPs utilization') } },
  finding: { grain: 'one finding from a diagnostic command (fleetops data import findings)', fields: {
    command: S('the command that found it'), severity: S('critical | high | warning | note'), entity: F('object', null, '{ type, id }: what it is about'), title: S('what is wrong'),
    action: S('the one thing to do about it'), evidence: F('array', null, 'what it rests on') } },
  metric: { grain: 'one value of one series of one component (service, pod, container, host) at t, usually per minute', fields: {
    component: S('the service, pod, container or host'), metric: S('the series as its source names it (cpu, mem, a KPI name, span.p95Ms, log.errorLines, …)'),
    family: S('what fault a change shows, when the importer knows: cpu | memory | disk-io | disk-space | jvm-heap | jvm-cpu | network | latency | errors | traffic'),
    value: N(null, 'the value, in the series\' own unit') } },
};

// What FOLLOW can traverse (src/query/follow.mjs). Each is evaluated at the row's own t.
export const RELATIONS = {
  holder: { from: 'a row naming a GPU (node + gpu, uuid, or pci + node)', to: 'placement', fanout: false,
    desc: 'the pod or job holding that GPU at the row\'s t (placement end is exclusive); a MIG UUID resolves to its parent GPU, shared' },
  gpus: { from: 'placement, or a row with pod or job', to: 'device', fanout: true, desc: 'the GPUs a placement holds at t: one row per GPU (fans out)' },
  node: { from: 'a row with node (or a GPU it can resolve)', to: 'inventory', fanout: false, desc: 'the node\'s latest inventory at or before t' },
  pool: { from: 'a row with pool (placement, request, flow, memtier, finding entity)', to: 'serving', fanout: false, desc: 'the pool\'s latest serving window at or before t, at most 1 h old' },
};

export const isDataset = name => typeof name === 'string' && Object.hasOwn(KINDS, name);

// One dataset's description: keys, grain, documented fields, relations it can start.
export function dataset(name) {
  if (!isDataset(name)) return null;
  const m = Object.hasOwn(META, name) ? META[name] : { grain: 'one record (see src/schema.mjs)', fields: {} };
  const keys = KINDS[name];
  const fields = Object.assign({}, COMMON, m.fields);
  for (const k of keys) if (!fields[k]) fields[k] = S('(key)');
  for (const k of keys) fields[k] = Object.assign({}, fields[k], { key: true });
  return { name, grain: m.grain, keys, fields, documented: Object.hasOwn(META, name) };
}

export function catalog() {
  return { datasets: Object.keys(KINDS).map(dataset), relations: RELATIONS };
}

// The field's metadata in a dataset, or null (uncatalogued). `path` may be nested (stages.queue → stages).
export function fieldMeta(ds, path) {
  const d = dataset(ds);
  if (!d || typeof path !== 'string') return null;
  return Object.hasOwn(d.fields, path) ? d.fields[path] : null;
}

// ---- coverage: what THIS store holds -----------------------------------------------------------------------------

function* recentRecords(store, kind, last, n) {
  // walk back a day at a time from the latest record until n records are seen
  let to = last, seen = 0;
  for (let i = 0, empty = 0; i < 400 && seen < n && empty < 30; i++) {
    const from = to - 86400;
    const batch = store.query(kind, { from, to });
    for (let j = batch.length - 1; j >= 0 && seen < n; j--, seen++) yield batch[j];
    empty = batch.length ? 0 : empty + 1;
    to = from;
  }
}

const paths = (r, prefix = '', depth = 0, out = new Set()) => {
  for (const k of Object.keys(r)) {
    const v = r[k], p = prefix + k;
    out.add(p);
    if (depth < 1 && v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= 12) paths(v, p + '.', depth + 1, out);
  }
  return out;
};

// Per dataset: records, days, first and last t, sources, and field fill rates from the most recent records (at most
// `sample`). Datasets with nothing stored are listed under `absent`: not answerable here, not zero.
export function coverage(store, { dataset: only, sample = 2000 } = {}) {
  const sum = store.summary(), present = {}, absent = [];
  for (const name of Object.keys(KINDS)) {
    if (only && name !== only) continue;
    const s = sum[name];
    if (!s || !s.records) { absent.push(name); continue; }
    const fill = new Map();
    let n = 0;
    for (const r of recentRecords(store, name, s.to, sample)) { n++; for (const p of paths(r)) fill.set(p, (fill.get(p) || 0) + 1); }
    const d = dataset(name);
    const fields = Object.fromEntries([...fill].sort((a, b) => a[0].localeCompare(b[0])).map(([k, c]) => [k, { fill: +(c / Math.max(1, n)).toFixed(3), catalogued: Object.hasOwn(d.fields, k) }]));
    present[name] = { records: s.records, days: s.days, from: s.from, to: s.to, sources: s.sources, sampled: n, fields };
  }
  return { store: store.dir, datasets: present, absent };
}

// `fleetops query schema --json`: the catalog joined with this store's coverage (the same object over the read API)
export function schemaOf(store, { dataset: only } = {}) {
  const cat = catalog();
  if (only !== undefined && !isDataset(only)) throw new Error(`no dataset "${only}": one of ${cat.datasets.map(d => d.name).join(', ')}`);
  const cov = coverage(store, { dataset: only });
  const datasets = cat.datasets.filter(d => !only || d.name === only).map(d => Object.assign({}, d, { coverage: cov.datasets[d.name] || null }));
  return { store: store.dir, datasets, relations: cat.relations, absent: cov.absent };
}

// The latest t of a dataset in the store (the default query clock for an offline store), or null when empty.
export function latestT(store, kind) {
  const days = typeof store.days === 'function' ? store.days(kind) : [];
  if (days.length) {
    const d0 = Date.parse(days[days.length - 1] + 'T00:00:00Z') / 1000;
    let m = -Infinity;
    for (const r of store.scan(kind, { from: d0 - 1 })) if (r.t > m) m = r.t;
    if (Number.isFinite(m)) return m;
  }
  const s = store.summary()[kind];
  return s && Number.isFinite(s.to) ? s.to : null;
}
