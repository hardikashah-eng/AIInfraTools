// Saved queries: the questions people (and agents) ask most, named and parameterized. An agent picks one by name and
// passes typed parameters; the text is parsed once with $placeholders and each value is bound as a literal into the
// tree (src/query/parse.mjs bind), never spliced into text. Each one runs on examples/query/fleet.json in the tests,
// with its result checked.
import { parse, bind, QueryError } from './parse.mjs';

const since = d => ({ type: 'duration', default: d, desc: 'how far back from the query clock' });
const limit = n => ({ type: 'number', default: n, desc: 'rows at most' });

export const SAVED = [
  { name: 'critical_findings', description: 'What needs a person now: critical and high findings from every diagnostic command, newest first (import them with fleetops data import findings).',
    params: { since: since('7d'), limit: limit(50) },
    text: `FROM finding | SINCE $since | WHERE severity IN ("critical", "high")
      | SELECT t, severity, command, entity.type, entity.id, title, action | SORT t DESC | LIMIT $limit` },
  { name: 'hottest_gpus', description: 'The hottest GPUs over a window, with how many samples had a temperature.',
    params: { since: since('1h'), min_c: { type: 'number', default: 0, desc: 'only GPUs at least this hot (°C)' }, limit: limit(20) },
    text: `FROM device | SINCE $since | SUMMARIZE hottest_c = max(tempC), samples = count(tempC) BY node, gpu
      | WHERE hottest_c >= $min_c | SORT hottest_c DESC | LIMIT $limit` },
  { name: 'gpu_faults_by_node', description: 'Hard faults (XID, AER, NVLink, ECC…) per node, with how many distinct codes.',
    params: { since: since('24h') },
    text: `FROM log | SINCE $since | WHERE severity = "hard" | SUMMARIZE faults = count(), codes = count_distinct(code), last = max(t) BY node | SORT faults DESC` },
  { name: 'gpu_blast_radius', description: 'Faults on one GPU, the workload holding it at each fault (at that moment, not now), and every GPU that workload holds.',
    params: { node: { type: 'string', required: true, desc: 'node name' }, gpu: { type: 'string', required: true, desc: 'GPU index on the node' }, since: since('24h') },
    text: `FROM log | SINCE $since | WHERE node = $node AND severity IN ("hard", "soft") | FOLLOW holder AS h | WHERE h.gpu = $gpu
      | FOLLOW gpus AS g | SELECT t, code, severity, h.pod, h.job, h.pool, h.certainty, g.node, g.gpu, g.certainty | SORT t, g.gpu` },
  { name: 'xid_timeline', description: 'Every XID in the window and the pod or job that held the GPU when it happened (observed, inferred or unknown).',
    params: { since: since('24h') },
    text: `FROM log | SINCE $since | WHERE contains(code, "XID") | FOLLOW holder AS h
      | SELECT t, node, code, severity, h.gpu, h.pod, h.job, h.certainty | SORT t, node` },
  { name: 'pools_over_ttft', description: 'Serving pools whose p99 time to first token went over a target, how many windows and how bad.',
    params: { target_s: { type: 'number', default: 1, desc: 'TTFT p99 target in seconds' }, since: since('24h') },
    text: `FROM serving | SINCE $since | WHERE ttftP99 > $target_s
      | SUMMARIZE windows_over = count(), worst_ttft_p99_s = max(ttftP99), first = min(t), last = max(t) BY pool | SORT worst_ttft_p99_s DESC` },
  { name: 'flow_shed_by_band', description: 'Flow control (llm-d, Inference Gateway): what each pool and priority band shed, and its worst queue wait.',
    params: { since: since('24h') },
    text: `FROM flow | SINCE $since | SUMMARIZE arrivals = sum(arrivals), shed = sum(shed), no_endpoints = sum(noEndpoints), worst_wait_p99_s = max(waitP99) BY pool, priority
      | EXTEND shed_share = safe_ratio(shed, arrivals) | SORT shed_share DESC` },
  { name: 'kv_tier_pressure', description: 'KV-cache memory tiers: peak share in use and how many evictions in the window (counter growth).',
    params: { since: since('24h') },
    text: `FROM memtier | SINCE $since | EXTEND used = safe_ratio(usedBytes, capacityBytes)
      | SUMMARIZE peak_used = max(used), ev_hi = max(evictions), ev_lo = min(evictions) BY server, tier
      | EXTEND evictions = ev_hi - ev_lo | SELECT server, tier, peak_used, evictions | SORT peak_used DESC` },
  { name: 'slow_request_stages', description: 'The slowest requests by time to first token, with where the time went (queue, prefill, decode).',
    params: { min_ttft_s: { type: 'number', default: 1, desc: 'only requests slower than this (s)' }, since: since('24h'), limit: limit(20) },
    text: `FROM request | SINCE $since | WHERE ttft > $min_ttft_s
      | SELECT t, traceId, pool, replica, ttft, stages.queue, stages.prefill, stages.decode | SORT ttft DESC | LIMIT $limit` },
  { name: 'gateway_spend_by_model', description: 'Gateway (LiteLLM) spend per model over the window, with the worst failure rate.',
    params: { since: since('7d') },
    text: `FROM gateway | SINCE $since | SUMMARIZE spend_usd = sum(spend), windows = count(), worst_fail_rate = max(failRate) BY gateway, model | SORT spend_usd DESC` },
  { name: 'failed_jobs_by_cause', description: 'Jobs that failed, timed out or were killed, by cause (device, app, infra, unknown), with the GPUs they held.',
    params: { since: since('7d') },
    text: `FROM job | SINCE $since | WHERE status IN ("failed", "timeout", "killed") | SUMMARIZE jobs = count(), gpus = sum(gpus) BY status, cause | SORT jobs DESC, cause` },
  { name: 'noisy_ports', description: 'Fabric ports whose error counters grew in the window (symbol errors, link downs, receive errors); assumes no counter reset in between.',
    params: { since: since('24h') },
    text: `FROM port | SINCE $since
      | SUMMARIZE sym_hi = max(symbolErrors), sym_lo = min(symbolErrors), down_hi = max(linkDowned), down_lo = min(linkDowned), rcv_hi = max(rcvErrors), rcv_lo = min(rcvErrors), samples = count() BY switch, port
      | EXTEND symbol_errors = sym_hi - sym_lo, link_downs = down_hi - down_lo, rcv_errors = rcv_hi - rcv_lo
      | WHERE symbol_errors > 0 OR link_downs > 0 OR rcv_errors > 0
      | SELECT switch, port, symbol_errors, link_downs, rcv_errors, samples | SORT symbol_errors DESC, rcv_errors DESC` },
];

const BY_NAME = new Map(SAVED.map(s => [s.name, s]));
export const savedQuery = name => (typeof name === 'string' && BY_NAME.has(name) ? BY_NAME.get(name) : null);
export const listSaved = () => SAVED.map(s => ({ name: s.name, description: s.description, params: s.params, text: s.text.replace(/\s*\n\s*/g, ' ') }));

// The tree for a saved query with its parameters bound (values may be text from a command line, or typed from JSON).
export function savedTree(name, values = {}) {
  const s = savedQuery(name);
  if (!s) throw new QueryError(`no saved query "${name}": one of ${SAVED.map(x => x.name).join(', ')}`);
  return bind(parse(s.text, { params: true }), values, s.params);
}

// --param k=v … → { k: v }
export function paramsFrom(list) {
  const out = Object.create(null);
  for (const kv of [].concat(list || [])) {
    const s = String(kv), i = s.indexOf('=');
    if (i < 1) throw new QueryError(`--param takes name=value (got ${JSON.stringify(s)})`);
    out[s.slice(0, i)] = s.slice(i + 1);
  }
  return out;
}
