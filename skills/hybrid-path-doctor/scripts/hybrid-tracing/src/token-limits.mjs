// LiteLLM's separate input and output token limits (ITPM / OTPM), replayed on recorded gateway traffic before they
// are turned on.
//
// LiteLLM v1.113.0 (8 Dec 2026) puts input and output tokens-per-minute limits into its v3 rate limiter. On a deployment
// they are `itpm` and `otpm` in litellm_params. They are enforced by reservation: before the call the request's input
// estimate is reserved against itpm and an output reservation against otpm (the request's max_tokens, else the
// deployment's max_tokens when it is below the default, else the smaller of the model's max output and a quarter of
// otpm). After a successful call the reservations are replaced by real usage (input minus cached tokens, completion
// tokens); a failed attempt is refunded. A full counter answers 429 before the upstream is called.
//
// So the limit that matters is not the deployment's real throughput: it is what the reservations add up to inside a
// minute. Clients that send a large max_tokens, or none at all, reserve far more output than they use, and get 429s
// at a fraction of the otpm. This replays recorded requests (gateway rows or LiteLLM spend logs) through that
// reservation model, per deployment and window, and says what a value would reject, how many of those rejections are
// reservations only, and the smallest values that keep rejections under a bound. Reads files; never calls a gateway.

export const KIND = 'aiinfra.hybrid.token-limits';
export const DEFAULTS = { windowS: 60, reserveFraction: 0.25, maxOutput: 4096, maxRejectPct: 0.5, headroomPct: 20, minSamples: 20 };
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.trim().length > 0;
const pick = (o, ...keys) => { for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return undefined; };
const STATUS = { success: 'succeeded', succeeded: 'succeeded', ok: 'succeeded', completed: 'succeeded', 200: 'succeeded', failure: 'failed', failed: 'failed', error: 'failed', fail: 'failed' };

// a token count: null when absent, an error when present but not a whole number ≥ 0
const tokens = (v, where) => {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) throw new Error(`${where}: expected a token count ≥ 0, got ${JSON.stringify(v)}`);
  return Math.round(n);
};

// a time: epoch milliseconds, epoch seconds (below 1e11), or an ISO date; null when absent or unreadable
export function timeMs(v) {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? (v < 1e11 ? v * 1000 : v) : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (/^-?\d+(\.\d+)?$/.test(t)) return timeMs(Number(t));
    const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t + 'Z'); // spend logs write UTC without a zone
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

// startMs / endMs: milliseconds as given (they may be relative to the start of a capture)
const msValue = v => { const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN; return Number.isFinite(n) ? n : timeMs(v); };

// ---- traffic ------------------------------------------------------------------------------------------------------
// rows → requests. Generic rows {t|startMs, endMs|elapsedMs?, deployment|model_id, model|model_group, input, cached?,
// output, maxTokens?, status?}, or LiteLLM spend-log rows (/spend/logs: startTime, endTime, model_group, model_id,
// api_base, prompt_tokens, completion_tokens, status, metadata.usage_object…)
export function requestsFromRows(rows) {
  if (record(rows)) rows = rows.data ?? rows.logs ?? rows.requests ?? rows.rows;
  if (!Array.isArray(rows)) throw new Error('expected a list of requests (rows, or LiteLLM spend logs)');
  return rows.map((r, i) => {
    const at = `row ${i + 1}`;
    if (!record(r)) throw new Error(`${at}: expected an object`);
    const md = record(r.metadata) ? r.metadata : {};
    const usage = record(md.usage_object) ? md.usage_object : {};
    const details = record(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
    const body = record(r.proxy_server_request) ? r.proxy_server_request : {};
    const startMs = pick(r, 'startMs') !== undefined ? msValue(r.startMs) : timeMs(pick(r, 't', 'start', 'startTime', 'start_time', 'timestamp'));
    let endMs = pick(r, 'endMs') !== undefined ? msValue(r.endMs) : timeMs(pick(r, 'end', 'endTime', 'end_time'));
    const elapsed = pick(r, 'elapsedMs', 'elapsed_ms');
    if (endMs === null && startMs !== null && elapsed !== undefined && Number.isFinite(Number(elapsed))) endMs = startMs + Number(elapsed);
    if (endMs !== null && startMs !== null && endMs < startMs) throw new Error(`${at}: ends before it starts`);
    const input = tokens(pick(r, 'input', 'input_tokens', 'prompt_tokens', 'inputTokens'), `${at} input`) ?? tokens(usage.prompt_tokens, `${at} usage_object.prompt_tokens`);
    const output = tokens(pick(r, 'output', 'output_tokens', 'completion_tokens', 'outputTokens'), `${at} output`) ?? tokens(usage.completion_tokens, `${at} usage_object.completion_tokens`);
    const cached = tokens(pick(r, 'cached', 'cached_tokens', 'cache_read_input_tokens', 'cachedTokens'), `${at} cached`) ?? tokens(pick(details, 'cached_tokens'), `${at} cached_tokens`) ?? tokens(pick(usage, 'cache_read_input_tokens'), `${at} cache_read_input_tokens`);
    const maxTokens = tokens(pick(r, 'maxTokens', 'max_tokens', 'max_completion_tokens', 'max_output_tokens'), `${at} max_tokens`) ?? tokens(pick(body, 'max_tokens', 'max_completion_tokens', 'max_output_tokens'), `${at} request max_tokens`);
    const raw = String(pick(r, 'status', 'outcome') ?? '').toLowerCase();
    const outcome = STATUS[raw] ?? (raw === '' || raw === 'unknown' ? 'unknown' : null);
    if (outcome === null) throw new Error(`${at}: status must be success or failure (got ${pick(r, 'status', 'outcome')})`);
    if (input !== null && cached !== null && cached > input) throw new Error(`${at}: more cached tokens than input tokens`);
    const id = pick(r, 'deployment', 'model_id', 'modelId') ?? pick(md, 'model_id') ?? (record(md.model_info) ? md.model_info.id : undefined);
    const group = pick(r, 'model_group', 'modelGroup', 'model');
    return { row: i + 1, startMs, endMs, deployment: id !== undefined ? String(id) : null, group: group !== undefined ? String(group) : null,
      apiBase: text(r.api_base) ? r.api_base : null, input, cached: cached ?? 0, output, maxTokens, outcome };
  });
}

// ---- config -------------------------------------------------------------------------------------------------------
// a limit: a positive number, unset, or an os.environ/ reference this cannot resolve
export function limitValue(v, what) {
  if (v === undefined || v === null || v === '') return { state: 'unset', value: null };
  if (typeof v === 'string' && v.startsWith('os.environ/')) return { state: 'env', value: null, raw: v };
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${what} must be a positive number of tokens (got ${JSON.stringify(v)})`);
  return { state: 'set', value: n };
}

// the LiteLLM proxy config: each deployment's id, group, api_base and limits; whether the pre-call check is on
export function readLimitsConfig(cfg) {
  if (!record(cfg) || !Array.isArray(cfg.model_list)) throw new Error('config: expected a LiteLLM proxy config with model_list');
  const rs = record(cfg.router_settings) ? cfg.router_settings : {};
  const checks = Array.isArray(rs.optional_pre_call_checks) ? rs.optional_pre_call_checks.map(String) : [];
  const deployments = cfg.model_list.map((d, i) => {
    if (!record(d) || !text(d.model_name)) throw new Error(`config: model_list[${i}] has no model_name`);
    const lp = record(d.litellm_params) ? d.litellm_params : {}, mi = record(d.model_info) ? d.model_info : {};
    const lim = k => { try { return limitValue(lp[k], k); } catch (e) { throw new Error(`config: model_list[${i}] (${d.model_name}): ${e.message}`); } };
    const maxTokens = pick(lp, 'max_tokens', 'max_completion_tokens', 'max_output_tokens');
    return { index: i, group: d.model_name, id: text(mi.id) ? mi.id : null, apiBase: text(lp.api_base) ? lp.api_base : null,
      itpm: lim('itpm'), otpm: lim('otpm'), tpm: lim('tpm'), rpm: lim('rpm'),
      maxTokens: maxTokens !== undefined && Number.isFinite(Number(maxTokens)) && Number(maxTokens) > 0 ? Number(maxTokens) : null };
  });
  return { deployments, enforce: checks.includes('enforce_model_rate_limits') };
}

const keyOf = e => e.id ?? (e.apiBase ? `${e.group}@${e.apiBase}` : e.group);

// a request's deployment: its id, else its group and api_base, else the only deployment of its group
function attribute(q, config) {
  if (!config) {
    const k = q.deployment ?? q.group;
    return k ? { key: k } : { reason: 'no deployment or model' };
  }
  const ds = config.deployments;
  if (q.deployment) { const e = ds.find(d => d.id === q.deployment); if (e) return { key: keyOf(e), entry: e }; }
  const inGroup = q.group ? ds.filter(d => d.group === q.group) : [];
  if (q.apiBase) { const e = inGroup.find(d => d.apiBase === q.apiBase); if (e) return { key: keyOf(e), entry: e }; }
  if (inGroup.length === 1) return { key: keyOf(inGroup[0]), entry: inGroup[0] };
  if (inGroup.length > 1) return { reason: `model group ${q.group} has ${inGroup.length} deployments and the row names none of their ids or api_bases` };
  return { reason: q.deployment || q.group ? `no model_list entry for ${q.deployment ?? q.group}` : 'no deployment or model' };
}

// ---- the replay ---------------------------------------------------------------------------------------------------
// the output a request reserves against otpm, and where that number came from
export function outputReservation(q, { otpm, depMax = null, maxOutput = DEFAULTS.maxOutput, reserveFraction = DEFAULTS.reserveFraction }) {
  if (q.maxTokens !== null && q.maxTokens !== undefined) return { tokens: q.maxTokens, basis: 'request' };
  const dflt = Math.min(maxOutput, Number.isFinite(otpm) ? Math.floor(otpm * reserveFraction) : maxOutput);
  if (depMax !== null && depMax < dflt) return { tokens: depMax, basis: 'deployment' };
  return { tokens: dflt, basis: 'default' };
}

const actualIn = q => (q.outcome === 'failed' ? 0 : Math.max(0, (q.input ?? 0) - (q.cached ?? 0)));
const actualOut = q => (q.outcome === 'failed' ? 0 : q.output ?? 0);

// one deployment's requests (start order) through the reservation model with these limits (null = not checked)
export function replay(reqs, { itpm = null, otpm = null, depMax = null, windowS = DEFAULTS.windowS, maxOutput = DEFAULTS.maxOutput, reserveFraction = DEFAULTS.reserveFraction, exact = false } = {}) {
  const W = windowS * 1000;
  const used = new Map(), act = new Map(), pending = [];
  const get = (m, w) => m.get(w) ?? m.set(w, { i: 0, o: 0 }).get(w);
  let rejected = 0, byI = 0, byO = 0, both = 0, reservationOnly = 0;
  const windowsHit = new Set();
  for (const q of reqs) {
    // settle every admitted request that ended by now: its reservation becomes real usage (or is refunded)
    while (pending.length && pending[0].at <= q.startMs) { const p = pending.shift(); const u = get(used, p.w); u.i += p.di; u.o += p.do; }
    const w = Math.floor(q.startMs / W);
    const u = get(used, w), a = get(act, w);
    const resIn = q.input ?? 0;
    const res = exact ? { tokens: actualOut(q) } : outputReservation(q, { otpm: otpm ?? Infinity, depMax, maxOutput, reserveFraction });
    const overI = itpm !== null && u.i + resIn > itpm, overO = otpm !== null && u.o + res.tokens > otpm;
    if (overI || overO) {
      rejected++; windowsHit.add(w);
      if (overI && overO) both++; else if (overI) byI++; else byO++;
      // would counting real usage only (everyone's, this request's too) have let it through?
      const okI = !overI || a.i + actualIn(q) <= itpm, okO = !overO || a.o + actualOut(q) <= otpm;
      if (okI && okO) reservationOnly++;
      continue;
    }
    u.i += resIn; u.o += res.tokens; a.i += actualIn(q); a.o += actualOut(q);
    const di = actualIn(q) - resIn, dO = actualOut(q) - res.tokens;
    if (q.endMs !== null && q.endMs > q.startMs) {
      // keep pending ordered by end time (binary insertion)
      let lo = 0, hi = pending.length;
      while (lo < hi) { const m = (lo + hi) >> 1; if (pending[m].at <= q.endMs) lo = m + 1; else hi = m; }
      pending.splice(lo, 0, { at: q.endMs, w, di, do: dO });
    } else { u.i += di; u.o += dO; }
  }
  const n = reqs.length;
  return { requests: n, rejected, rejectedPct: n ? Math.round(rejected / n * 10000) / 100 : 0, itpm: byI, otpm: byO, both, reservationOnly, windowsHit: windowsHit.size };
}

// the smallest limit (to 1 token) whose replay rejects no more than maxRejectPct of the requests
export function smallestLimit(reqs, side, opts, maxRejectPct, upper) {
  const ok = v => replay(reqs, { ...opts, [side]: v, [side === 'itpm' ? 'otpm' : 'itpm']: null }).rejected <= reqs.length * maxRejectPct / 100;
  let hi = Math.max(1, upper);
  for (let k = 0; k < 40 && !ok(hi); k++) hi *= 2;
  let lo = 0;
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (ok(mid)) hi = mid; else lo = mid; }
  return hi;
}

const roundUp = n => (n >= 10000 ? Math.ceil(n / 1000) * 1000 : n >= 1000 ? Math.ceil(n / 100) * 100 : Math.ceil(n));

export function replayLimits({ requests, config = null }, opts = {}) {
  const o = { ...DEFAULTS, ...Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined && v !== null)) };
  if (!(o.windowS > 0)) throw new Error('--window must be a positive number of seconds');
  if (!(o.reserveFraction >= 0.01 && o.reserveFraction <= 1)) throw new Error('--reserve-fraction must be between 0.01 and 1 (NO_MAX_TOKENS_TPM_RESERVATION_FRACTION)');
  if (!(o.maxOutput >= 1)) throw new Error('--max-output must be a positive number of tokens');
  if (!(o.maxRejectPct >= 0 && o.maxRejectPct < 100)) throw new Error('--max-reject must be a percentage from 0 to below 100');
  if (!(o.headroomPct >= 0)) throw new Error('--headroom must be a percentage ≥ 0');
  if (!(o.minSamples >= 1)) throw new Error('--min-samples must be at least 1');
  for (const k of ['itpm', 'otpm']) if (opts[k] !== undefined && opts[k] !== null && !(opts[k] > 0)) throw new Error(`--${k} must be a positive number of tokens`);
  if (!Array.isArray(requests) || !requests.length) throw new Error('no requests in the input');

  const findings = [];
  const add = (severity, id, deployment, message, advice) => findings.push({ severity, id, deployment, message, advice });
  const noTime = requests.filter(q => q.startMs === null);
  const noTokens = requests.filter(q => q.startMs !== null && q.input === null);
  const unattributed = new Map(), groups = new Map();
  for (const q of requests) {
    if (q.startMs === null || q.input === null) continue;
    const a = attribute(q, config);
    if (!a.key) { const k = a.reason; unattributed.set(k, (unattributed.get(k) || 0) + 1); continue; }
    if (!groups.has(a.key)) groups.set(a.key, { entry: a.entry ?? null, group: a.entry ? a.entry.group : q.group, reqs: [] });
    groups.get(a.key).reqs.push(q);
  }
  // deployments in the config that saw no traffic still get their config checked
  if (config) for (const e of config.deployments) if (!groups.has(keyOf(e))) groups.set(keyOf(e), { entry: e, group: e.group, reqs: [] });

  const deployments = [];
  for (const [key, g] of groups) {
    const e = g.entry;
    g.reqs.sort((x, y) => x.startMs - y.startMs || x.row - y.row);
    const flagI = opts.itpm ?? null, flagO = opts.otpm ?? null;
    const confI = e && e.itpm.state === 'set' ? e.itpm.value : null, confO = e && e.otpm.state === 'set' ? e.otpm.value : null;
    const itpm = flagI ?? confI, otpm = flagO ?? confO;
    const source = flagI !== null || flagO !== null ? 'flag' : confI !== null || confO !== null ? 'config' : null;
    const depMax = e ? e.maxTokens : null;
    const base = { depMax, windowS: o.windowS, maxOutput: o.maxOutput, reserveFraction: o.reserveFraction };
    const W = o.windowS * 1000;
    // peak real usage per window, and the bounds the search starts from
    const win = new Map();
    for (const q of g.reqs) {
      const w = Math.floor(q.startMs / W), x = win.get(w) ?? { i: 0, o: 0, ri: 0, ro: 0 };
      x.i += actualIn(q); x.o += actualOut(q); x.ri += q.input ?? 0;
      x.ro += Math.max(outputReservation(q, { otpm: Infinity, depMax, maxOutput: o.maxOutput, reserveFraction: o.reserveFraction }).tokens, actualOut(q));
      win.set(w, x);
    }
    const peakW = [...win].sort((a, b) => b[1].i + b[1].o - (a[1].i + a[1].o))[0];
    const peak = { inputTokens: Math.max(0, ...[...win.values()].map(x => x.i)), outputTokens: Math.max(0, ...[...win.values()].map(x => x.o)),
      busiestWindowStart: peakW ? new Date(peakW[0] * W).toISOString() : null };
    const basis = { request: 0, deployment: 0, default: 0 };
    let reserved = 0, used = 0;
    for (const q of g.reqs) {
      const r = outputReservation(q, { otpm: otpm ?? Infinity, depMax, maxOutput: o.maxOutput, reserveFraction: o.reserveFraction });
      basis[r.basis]++;
      if (q.outcome !== 'failed') { reserved += r.tokens; used += actualOut(q); }
    }
    const configured = itpm !== null || otpm !== null ? replay(g.reqs, { ...base, itpm, otpm }) : null;
    let needed = null, recommended;
    if (g.reqs.length >= o.minSamples) {
      const upI = Math.max(0, ...[...win.values()].map(x => x.ri)), upO = Math.max(0, ...[...win.values()].map(x => x.ro));
      needed = { itpm: smallestLimit(g.reqs, 'itpm', base, o.maxRejectPct, upI), otpm: smallestLimit(g.reqs, 'otpm', base, o.maxRejectPct, upO),
        otpmIfExact: smallestLimit(g.reqs, 'otpm', { ...base, exact: true }, o.maxRejectPct, upO) };
      const k = 1 + o.headroomPct / 100;
      recommended = { itpm: roundUp(needed.itpm * k), otpm: roundUp(needed.otpm * k), reason: `smallest values rejecting at most ${o.maxRejectPct}% of these requests, plus ${o.headroomPct}% headroom` };
    } else recommended = { itpm: null, otpm: null, reason: g.reqs.length ? `${g.reqs.length} requests, fewer than ${o.minSamples}` : 'no traffic' };
    const after = recommended.itpm !== null ? replay(g.reqs, { ...base, itpm: recommended.itpm, otpm: recommended.otpm }) : null;
    const d = { deployment: key, group: g.group, id: e ? e.id : null, requests: g.reqs.length, failed: g.reqs.filter(q => q.outcome === 'failed').length, windows: win.size,
      peak, reservation: { ...basis, ratio: used > 0 ? Math.round(reserved / used * 100) / 100 : null },
      configured: { itpm, otpm, source, tpm: e && e.tpm.state === 'set' ? e.tpm.value : null }, replay: configured, needed, recommended, after };
    deployments.push(d);

    // findings
    if (e) {
      for (const k of ['itpm', 'otpm']) if (e[k].state === 'env' && opts[k] == null) add('warning', 'env-reference', key, `${k} is ${e[k].raw}: an environment reference this cannot resolve, so it is not replayed.`, `Give the value with --${k} to replay it.`);
      const io = e.itpm.state !== 'unset' || e.otpm.state !== 'unset';
      if (io && e.tpm.state !== 'unset') add('warning', 'combined-ignored', key, `This deployment sets tpm (${e.tpm.raw ?? e.tpm.value}) and itpm/otpm. LiteLLM's docs: with itpm or otpm present the ITPM/OTPM path is used and combined TPM tracking is ignored for the deployment, so the tpm value does nothing.`, 'Keep one mode per deployment: drop tpm, or drop itpm/otpm.');
    }
    // on the counts, as smallestLimit does, not on the two-decimal rejectedPct: rounded first, 1 rejection in 199
    // requests (0.5025 %) read as 0.5 % and passed the default 0.5 % bound, so limits the recommendation raises
    // were not an error and --fail exited 0
    if (configured && configured.rejected > configured.requests * o.maxRejectPct / 100) {
      // advise raising only the side that rejects; a lower recommendation than the configured value is not advice to lower it
      const raise = [['itpm', itpm, configured.itpm + configured.both], ['otpm', otpm, configured.otpm + configured.both]]
        .filter(([k, v, n]) => v !== null && n > 0 && recommended[k] !== null && recommended[k] > v).map(([k, v]) => `${k} ${v} → ${recommended[k]}`);
      add('error', 'rejects-traffic', key, `${source === 'flag' ? 'These' : 'The configured'} limits (itpm ${itpm ?? 'off'}, otpm ${otpm ?? 'off'}) would have answered 429 to ${configured.rejected} of ${configured.requests} recorded requests (${configured.rejectedPct}%: ${configured.itpm} on ITPM, ${configured.otpm} on OTPM, ${configured.both} on both) in ${configured.windowsHit} windows.`,
        raise.length ? `Raise ${raise.join(' and ')} (${recommended.reason}) if the backend can take it, lower the output reservations, or accept the 429s (callers retry, or a fallback takes them).`
          : 'Record more traffic for a recommendation, lower the reservations, or raise the limits if the backend can take it.');
    }
    if (configured && configured.rejected && configured.reservationOnly * 2 >= configured.rejected) {
      add('warning', 'reservation-only', key, `${configured.reservationOnly} of the ${configured.rejected} rejections are reservations only: counting real usage alone, they fit. Output is reserved ${d.reservation.ratio ?? '?'}× what admitted requests used (${basis.request} reservations from the request's max_tokens, ${basis.deployment} from the deployment's, ${basis.default} from the default).`,
        'Lower the output reservation: have callers send a realistic max_tokens, set litellm_params.max_tokens on the deployment, or lower NO_MAX_TOKENS_TPM_RESERVATION_FRACTION' + (needed ? `; with exact reservations this traffic would need otpm ${needed.otpmIfExact} instead of ${needed.otpm}.` : '.'));
    } else if (needed && needed.otpm > needed.otpmIfExact * 1.5 && needed.otpm - needed.otpmIfExact > 1000) {
      add('info', 'over-reservation', key, `Reservations push the otpm this traffic needs to ${needed.otpm}; with reservations equal to real output it would need ${needed.otpmIfExact}.`, 'Send realistic max_tokens or set litellm_params.max_tokens on the deployment, so the otpm can stay close to real output.');
    }
  }
  const io = config ? config.deployments.filter(e => e.itpm.state !== 'unset' || e.otpm.state !== 'unset') : [];
  if (io.length && !config.enforce) add('info', 'pre-call-check', io.map(keyOf).join(', '), 'itpm/otpm are set, and router_settings.optional_pre_call_checks does not list enforce_model_rate_limits, which LiteLLM\'s ITPM/OTPM example enables.', 'Add enforce_model_rate_limits to router_settings.optional_pre_call_checks, and check on the version you run that the limits are enforced.');
  if (noTime.length) add('warning', 'no-time', '(input)', `${noTime.length} rows have no readable start time; they are not replayed.`, 'Give t, startMs or startTime on every row.');
  if (noTokens.length) add('warning', 'no-tokens', '(input)', `${noTokens.length} rows have no input token count; they are not replayed.`, 'Give input or prompt_tokens on every row.');
  for (const [reason, n] of unattributed) add('warning', 'unattributed', '(input)', `${n} rows match no deployment: ${reason}. They are not replayed, so the limits of the deployment they went to are undercounted.`, 'Give each row the deployment id (model_id; model_info.id in the config), or its api_base.');
  const RANK = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.deployment.localeCompare(b.deployment));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  deployments.sort((a, b) => b.requests - a.requests || a.deployment.localeCompare(b.deployment));
  const replayed = deployments.reduce((s, d) => s + d.requests, 0);
  return {
    kind: KIND, version: 1,
    settings: { windowS: o.windowS, reserveFraction: o.reserveFraction, maxOutput: o.maxOutput, maxRejectPct: o.maxRejectPct, headroomPct: o.headroomPct, minSamples: o.minSamples,
      itpm: opts.itpm ?? null, otpm: opts.otpm ?? null },
    input: { rows: requests.length, replayed, deployments: deployments.length, noTime: noTime.length, noTokens: noTokens.length,
      unattributed: [...unattributed.values()].reduce((s, n) => s + n, 0), config: !!config },
    verdict: counts.error ? 'errors' : counts.warning ? 'warnings' : 'ok', counts, deployments, findings,
    unattributed: [...unattributed].map(([reason, rows]) => ({ reason, rows })),
    limitations: [
      'Modeled check: a request is answered 429 when the window\'s reserved and settled tokens plus its own reservation exceed the limit. Windows are fixed and aligned to the clock; a reservation stays in the window it was made in.',
      'The input estimate is the recorded prompt tokens (LiteLLM estimates from the messages before the call); after a successful call input counts prompt minus cached tokens. A row without max_tokens reserves the default, so record max_tokens where you can.',
      'Replicas of the proxy are assumed to share counters (Redis). Retries and fallbacks after a 429 are not replayed: a rejected request is counted once and drops out.',
      'Per-key, per-team and per-project ITPM/OTPM (project model_itpm_limit / model_otpm_limit live in the proxy database) are not replayed; this covers the deployment limits in model_list.',
    ],
  };
}

// a model_list fragment with the recommended limits, to merge into the proxy config after review
export function patchLimitsYaml(report, config = null) {
  const rows = report.deployments.filter(d => d.recommended.itpm !== null);
  const q = s => (/^[\w./-]+$/.test(s) ? s : JSON.stringify(s));
  const lines = [`# itpm/otpm per deployment, from aiinfra hybrid token-limits replayed on ${report.input.replayed} requests`,
    `# (at most ${report.settings.maxRejectPct}% rejected, ${report.settings.headroomPct}% headroom). Merge into model_list by hand and review before use.`,
    '# A configured value above the recommendation is kept. Drop tpm on these deployments (ITPM/OTPM replaces combined TPM).', 'model_list:'];
  for (const d of rows) {
    const e = config ? config.deployments.find(x => keyOf(x) === d.deployment) : null;
    lines.push(`  # deployment: ${d.deployment}; peak window real usage ${d.peak.inputTokens} input, ${d.peak.outputTokens} output tokens`);
    lines.push(`  - model_name: ${q(d.group ?? d.deployment)}`, '    litellm_params:');
    if (e?.apiBase) lines.push(`      api_base: ${q(e.apiBase)}`);
    // never below a configured value: the recommendation fits the traffic, the configured value may protect the backend
    const v = k => (d.configured[k] !== null && d.configured.source === 'config' ? Math.max(d.configured[k], d.recommended[k]) : d.recommended[k]);
    lines.push(`      itpm: ${v('itpm')}`, `      otpm: ${v('otpm')}`);
    if (e?.id) lines.push('    model_info:', `      id: ${q(e.id)}`);
  }
  if (!rows.length) lines[3] = 'model_list: []  # no deployment had a recommendation';
  else lines.push('router_settings:', '  optional_pre_call_checks:', '    - enforce_model_rate_limits');
  return lines.join('\n') + '\n';
}
