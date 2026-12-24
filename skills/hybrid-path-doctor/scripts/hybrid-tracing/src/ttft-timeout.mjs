// LiteLLM stream_ttft_timeout, replayed on recorded gateway traffic before anyone turns it on.
//
// LiteLLM v1.114.0-rc.1 (Dec 2026) adds stream_ttft_timeout: seconds a streamed attempt may wait for its first output
// (text or a reasoning delta) before the gateway gives up on it and goes through its usual retry and fallback path. It
// is set per deployment (litellm_params) or per request; there is no router-wide default; zero, negative and
// non-finite values turn it off; only async streams get the deadline. Set too low, it cuts streams that were about to
// answer and sends their prompt again somewhere else; set too high, it leaves a stalled backend holding the user. The
// right value is a property of each deployment's first-content distribution, which the gateway's traces already hold.
//
// This replays a value (or a sweep of values) against each recorded attempt: an attempt whose first content came
// after T is cut at T. A cut attempt that in fact succeeded is a false cut: the request goes to the next recorded
// attempt, or (estimated) to its fallback group's median first content, and the prompt is sent twice. A cut attempt
// that failed or hung is a saved stall: the client reaches the fallback elapsed − T sooner (observed). Attempts
// without first-content timing are counted as unknown, never as fine. Reads files; never calls a gateway.
import { fallbackEdges } from '../../inference-ops/src/residency.mjs';

export const DEFAULT_SWEEP = [1, 2, 4, 8, 15, 30, 60];
export const KIND = 'aiinfra.hybrid.ttft-timeout';
const OUTCOMES = { succeeded: 'succeeded', success: 'succeeded', ok: 'succeeded', failed: 'failed', failure: 'failed', error: 'failed', unknown: 'unknown' };
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const text = x => typeof x === 'string' && x.trim().length > 0;
const r1 = x => (x === null ? null : Math.round(x * 10) / 10);
const r3 = x => (x === null ? null : Math.round(x * 1000) / 1000);
// --max-cut is checked on the counts, not on the one-decimal falseCutPct shown: rounded first, 1 cut of 96 streams
// (1.04 %) read as 1.0 % and passed a 1 % bound, so that value was recommended and a configured one was not an error
const withinCut = (cuts, ok, maxCutPct) => cuts * 100 <= maxCutPct * ok + 1e-9;

// nearest-rank percentile of finite numbers; null when there are none
export function pct(values, p) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  return v.length ? v[Math.min(v.length - 1, Math.max(0, Math.ceil(p / 100 * v.length) - 1))] : null;
}

// a milliseconds field: null when absent or empty, an error when present but not a finite, non-negative number
const msField = (v, where) => {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0) throw new Error(`${where}: expected milliseconds ≥ 0, got ${JSON.stringify(v)}`);
  return n;
};

// ---- traffic ------------------------------------------------------------------------------------------------------
// rows {request, deployment|site, firstContentMs, elapsedMs, outcome, startMs?}: one per attempt, in order per request
export function requestsFromRecords(rows) {
  if (!Array.isArray(rows)) throw new Error('expected a list of attempts');
  const byId = new Map();
  rows.forEach((r, i) => {
    const at = `attempt ${i + 1}`;
    if (!record(r)) throw new Error(`${at}: expected an object`);
    const id = r.request ?? r.request_id ?? r.requestId;
    if (!(text(id) || Number.isFinite(id))) throw new Error(`${at}: missing request`);
    const deployment = r.deployment ?? r.site;
    if (!text(deployment)) throw new Error(`${at}: missing deployment (or site)`);
    const raw = r.outcome === undefined || r.outcome === null || r.outcome === '' ? 'unknown' : String(r.outcome).toLowerCase();
    if (!Object.hasOwn(OUTCOMES, raw)) throw new Error(`${at}: outcome must be succeeded, failed or unknown (got ${r.outcome})`);
    const a = { deployment: String(deployment), firstContentMs: msField(r.firstContentMs ?? r.first_content_ms, `${at} firstContentMs`), basis: 'gateway',
      elapsedMs: msField(r.elapsedMs ?? r.elapsed_ms, `${at} elapsedMs`), outcome: OUTCOMES[raw], startMs: msField(r.startMs ?? r.start_ms, `${at} startMs`) };
    if (a.firstContentMs !== null && a.elapsedMs !== null && a.firstContentMs > a.elapsedMs) throw new Error(`${at}: firstContentMs is after the attempt ended`);
    const key = String(id);
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(a);
  });
  return [...byId].map(([id, attempts]) => {
    if (attempts.every(a => a.startMs !== null)) attempts.sort((x, y) => x.startMs - y.startMs);
    return { id, clientFirstContentMs: null, attempts: attempts.map(({ startMs, ...a }) => a) };
  });
}

// the Path Doctor's LiteLLM import: the deployment is the attempt's site; first content is the gateway's own marker on
// the provider-call span, else the engine's (which starts later, so it is a lower bound and false cuts are too)
export function requestsFromLiteLLM(imported) {
  if (!record(imported) || !Array.isArray(imported.requests)) throw new Error('expected an importLiteLLM result');
  return imported.requests.filter(r => r.ordered).map(r => ({
    id: r.id, clientFirstContentMs: r.clientFirstContentMs ?? null,
    attempts: r.attempts.map(a => ({ deployment: a.site ?? 'unmapped', outcome: a.outcome, elapsedMs: a.elapsedMs,
      firstContentMs: a.gatewayFirstContentMs ?? a.engineFirstContentMs ?? null,
      basis: a.gatewayFirstContentMs != null ? 'gateway' : a.engineFirstContentMs != null ? 'engine' : null })),
  }));
}

// ---- config -------------------------------------------------------------------------------------------------------
// a stream_ttft_timeout value: seconds, or disabled (≤ 0, non-finite), or an os.environ/ reference this cannot resolve
export function ttftValue(v) {
  if (v === undefined || v === null || v === '') return { state: 'unset', seconds: null };
  if (typeof v === 'string' && v.startsWith('os.environ/')) return { state: 'env', seconds: null, raw: v };
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*[-+]?(inf|infinity|nan)\s*$/i.test(v) ? NaN
    : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined;
  if (n === undefined) throw new Error(`stream_ttft_timeout must be a number of seconds (got ${JSON.stringify(v)})`);
  if (!Number.isFinite(n) || n <= 0) return { state: 'disabled', seconds: null, raw: v };
  return { state: 'set', seconds: n };
}

const hostOf = base => {
  if (!text(base) || base.startsWith('os.environ/')) return [];
  try { const u = new URL(base); return [u.port ? `${u.hostname}:${u.port}` : null, u.hostname, `${u.hostname}:${u.protocol === 'http:' ? 80 : 443}`].filter(Boolean); } catch { return [base]; }
};

// the LiteLLM proxy config: each deployment with the names traffic may call it by (model_info.id, its api_base's site
// in the --sites map, its model_name), its timeout and request timeout; the group fallbacks and num_retries
export function readConfig(cfg, { sites = {} } = {}) {
  if (!record(cfg) || !Array.isArray(cfg.model_list)) throw new Error('config: expected a LiteLLM proxy config with model_list');
  const rs = record(cfg.router_settings) ? cfg.router_settings : {}, ls = record(cfg.litellm_settings) ? cfg.litellm_settings : {};
  const deployments = cfg.model_list.map((d, i) => {
    if (!record(d) || !text(d.model_name)) throw new Error(`config: model_list[${i}] has no model_name`);
    const lp = record(d.litellm_params) ? d.litellm_params : {}, mi = record(d.model_info) ? d.model_info : {};
    const site = hostOf(lp.api_base).map(h => sites[h]).find(text) ?? null;
    let ttft;
    try { ttft = ttftValue(lp.stream_ttft_timeout); } catch (e) { throw new Error(`config: model_list[${i}] (${d.model_name}): ${e.message}`); }
    const reqT = [lp.stream_timeout, lp.timeout, rs.timeout, ls.request_timeout].map(v => (typeof v === 'number' && v > 0 ? v : typeof v === 'string' && Number(v) > 0 ? Number(v) : null)).find(v => v !== null) ?? null;
    return { index: i, group: d.model_name, id: text(mi.id) ? mi.id : null, site, names: [mi.id, site, d.model_name].filter(text), ttft, requestTimeoutS: reqT };
  });
  const { edges, dflt } = fallbackEdges(cfg);
  const fallbacks = new Map();
  for (const e of edges.filter(x => x.kind === 'fallbacks' && x.from !== '*')) fallbacks.set(e.from, [...(fallbacks.get(e.from) || []), ...e.to.filter(text)]);
  // a "*" entry is LiteLLM's generic fallback, taken by a group with no entry of its own; the Router appends
  // default_fallbacks as one more "*" entry and the last "*" wins (v1.60.0 router.py and router_utils/
  // fallback_event_handlers.py get_fallback_model_group), so default_fallbacks, when set, comes before any "*" entry
  const star = edges.filter(x => x.kind === 'fallbacks' && x.from === '*').pop();
  const defaultFallbacks = dflt.length ? dflt.filter(text) : star ? star.to.filter(text) : [];
  const nr = rs.num_retries ?? ls.num_retries;
  return { deployments, fallbacks, defaultFallbacks, defaultFrom: dflt.length ? 'default_fallbacks' : star ? '"*"' : null, numRetries: Number.isFinite(Number(nr)) && nr !== null && nr !== '' ? Number(nr) : null };
}

// ---- the replay ---------------------------------------------------------------------------------------------------
function statsFor(attempts, tMs) {
  const ok = attempts.filter(a => a.outcome === 'succeeded' && a.firstContentMs !== null);
  const falseCuts = ok.filter(a => a.firstContentMs > tMs).length;
  const stalls = attempts.filter(a => a.outcome === 'failed' && a.elapsedMs !== null && a.elapsedMs > tMs && (a.firstContentMs === null || a.firstContentMs > tMs));
  return { falseCuts, falseCutPct: ok.length ? r1(100 * falseCuts / ok.length) : null, stalls: stalls.length,
    savedSeconds: r3(stalls.reduce((s, a) => s + a.elapsedMs - tMs, 0) / 1000) };
}

// one request under a map deployment → timeout (ms or null): when its client sees first content, or null (errored),
// or 'unknown'; with the false cuts, stalls and re-sent prompts it took
function replay(req, timeoutMs, replacement) {
  // replacement(deployment, timeoutMs) → { ms, dup } | undefined
  const out = { falseCuts: 0, stalls: 0, savedMs: 0, duplicated: 0, estimated: false, unresolved: 0 };
  let t = 0;
  for (let i = 0; i < req.attempts.length; i++) {
    const a = req.attempts[i], T = timeoutMs(a.deployment), last = i === req.attempts.length - 1;
    if (a.firstContentMs !== null) {
      if (T === null || a.firstContentMs <= T) return { ...out, at: t + a.firstContentMs };
      if (a.outcome === 'succeeded') { out.falseCuts++; out.duplicated++; } else { out.stalls++; if (a.elapsedMs !== null) out.savedMs += a.elapsedMs - T; }
      t += T; out.estimated = true;
      if (!last) continue;
      const r = replacement(a.deployment, timeoutMs);
      if (r === undefined) { out.unresolved++; return { ...out, at: 'unknown' }; }
      out.duplicated += r.dup;
      return { ...out, at: r.ms === null ? null : t + r.ms };
    }
    if (a.outcome !== 'failed' || a.elapsedMs === null) return { ...out, at: 'unknown' };
    if (T !== null && a.elapsedMs > T) { out.stalls++; out.savedMs += a.elapsedMs - T; t += T; out.estimated = true; } else t += a.elapsedMs;
  }
  return { ...out, at: null };
}
function observed(req) {
  if (req.clientFirstContentMs !== null && req.clientFirstContentMs !== undefined) return req.clientFirstContentMs;
  let t = 0;
  for (const a of req.attempts) {
    if (a.firstContentMs !== null) return t + a.firstContentMs;
    if (a.outcome !== 'failed' || a.elapsedMs === null) return 'unknown';
    t += a.elapsedMs;
  }
  return null;
}

export function replayTtft({ requests, config = null, source = 'records' }, { timeout = null, sweep = null, maxCutPct = 1, minSamples = 20 } = {}) {
  if (!Array.isArray(requests)) throw new Error('expected requests');
  if (!(Number.isFinite(maxCutPct) && maxCutPct >= 0 && maxCutPct <= 100)) throw new Error('--max-cut must be a percentage from 0 to 100');
  if (!(Number.isInteger(minSamples) && minSamples >= 1)) throw new Error('--min-samples must be a whole number ≥ 1');
  if (timeout !== null && sweep !== null) throw new Error('give --timeout or --sweep, not both');
  const values = timeout !== null ? [timeout] : sweep ?? DEFAULT_SWEEP;
  if (!values.length || !values.every(v => Number.isFinite(v) && v > 0)) throw new Error('timeouts must be seconds > 0');
  const tries = [...new Set(values)].sort((a, b) => a - b);
  const attempts = requests.flatMap(r => r.attempts);
  if (!attempts.length) throw new Error('no attempts to replay: check the export (or the --sites map) and that requests carry ordered attempts');

  // deployments: traffic names, matched to config entries
  const names = [...new Set(attempts.map(a => a.deployment))].sort();
  const entryOf = new Map(names.map(n => [n, config ? config.deployments.find(d => d.names.includes(n)) ?? null : null]));
  const groupOf = n => entryOf.get(n)?.group ?? null;
  const per = new Map(names.map(n => [n, attempts.filter(a => a.deployment === n)]));
  const p50 = new Map(names.map(n => [n, pct(per.get(n).filter(a => a.outcome !== 'failed').map(a => a.firstContentMs), 50)]));
  const groupP50 = g => pct(names.filter(n => groupOf(n) === g).flatMap(n => per.get(n).filter(a => a.outcome !== 'failed').map(a => a.firstContentMs)), 50);

  const deployments = names.map(n => {
    const xs = per.get(n), timed = xs.filter(a => a.firstContentMs !== null), ok = timed.filter(a => a.outcome === 'succeeded');
    const unknown = xs.filter(a => a.firstContentMs === null && a.outcome !== 'failed').length;
    const rows = tries.map(s => ({ timeoutS: s, ...statsFor(xs, s * 1000) }));
    let recommended;
    if (ok.length < minSamples) recommended = { timeoutS: null, reason: `${ok.length} timed successful stream${ok.length === 1 ? '' : 's'}, fewer than ${minSamples}: not enough to choose a value` };
    else {
      const row = rows.find(r => withinCut(r.falseCuts, ok.length, maxCutPct));
      recommended = row ? { timeoutS: row.timeoutS, reason: `the smallest tried value that cuts ≤ ${maxCutPct}% of successful streams (${row.falseCutPct}%)${row.stalls ? `; ends ${row.stalls} stall${row.stalls === 1 ? '' : 's'} sooner` : '; no stalls seen, so it is only a guard'}` }
        : { timeoutS: null, reason: `every tried value cuts more than ${maxCutPct}% of successful streams: try larger values` };
    }
    const e = entryOf.get(n);
    return { deployment: n, group: groupOf(n), attempts: xs.length, timed: timed.length, successfulTimed: ok.length, unknown,
      failedNoContent: xs.filter(a => a.firstContentMs === null && a.outcome === 'failed').length,
      engineBasis: timed.filter(a => a.basis === 'engine').length,
      firstContentMs: { p50: r1(pct(timed.map(a => a.firstContentMs), 50)), p95: r1(pct(timed.map(a => a.firstContentMs), 95)), p99: r1(pct(timed.map(a => a.firstContentMs), 99)) },
      configured: e ? { ...e.ttft, requestTimeoutS: e.requestTimeoutS } : null, rows, recommended };
  });
  const dep = new Map(deployments.map(d => [d.deployment, d]));

  // where a cut last attempt goes, under one scenario's deadlines: through its group's fallbacks (or a retry in its own
  // group), each hop costing that group's median first content (estimated), or its deadline when the median is past
  // it; null when nothing is left (the stream errors); undefined when the config (or the timing) cannot say
  const replacement = (n, tm) => {
    if (!config) return undefined;
    const g = groupOf(n);
    if (g === null) return undefined;
    let hops = config.fallbacks.get(g) ?? config.defaultFallbacks;
    if (!hops.length) {
      if (config.numRetries === null) return undefined;
      hops = config.numRetries > 0 ? [g] : [];
    }
    let spent = 0, dup = 0;
    for (const h of hops) {
      const m = groupP50(h);
      if (m === null) return undefined;
      const limits = names.filter(x => groupOf(x) === h).map(tm);
      const T = limits.length && limits.every(v => v !== null) ? Math.max(...limits) : null;
      if (T !== null && m > T) { spent += T; dup++; continue; }
      return { ms: spent + m, dup };
    }
    return { ms: null, dup };
  };
  const scenario = (name, map) => {
    const tm = n => (map.has(n) && map.get(n) !== null ? map.get(n) * 1000 : null);
    let falseCuts = 0, stalls = 0, savedMs = 0, duplicated = 0, estimated = 0, unknown = 0, unresolved = 0, erroredBefore = 0, erroredAfter = 0;
    const before = [], after = [];
    for (const r of requests) {
      const o = observed(r), x = replay(r, tm, replacement);
      falseCuts += x.falseCuts; stalls += x.stalls; savedMs += x.savedMs; duplicated += x.duplicated; unresolved += x.unresolved;
      if (o === 'unknown' || x.at === 'unknown') { unknown++; continue; }
      if (x.estimated) estimated++;
      if (o === null) erroredBefore++;
      if (x.at === null) erroredAfter++;
      // percentiles over the requests that got content both ways, so a request the deadline turns into an error
      // cannot improve them; errors are counted on their own
      if (o !== null && x.at !== null) { before.push(o); after.push(x.at); }
    }
    return { name, timeoutsS: Object.fromEntries([...map].filter(([, v]) => v !== null)), requests: requests.length, compared: requests.length - unknown, unknown,
      clientFirstContentMs: { before: { p50: r1(pct(before, 50)), p95: r1(pct(before, 95)), p99: r1(pct(before, 99)) }, after: { p50: r1(pct(after, 50)), p95: r1(pct(after, 95)), p99: r1(pct(after, 99)) }, basis: 'estimated' },
      erroredBefore, erroredAfter, falseCuts, falseCutsUnresolved: unresolved, stalls, savedSeconds: r3(savedMs / 1000), duplicatedPrompts: duplicated, estimatedRequests: estimated };
  };
  const scenarios = tries.map(s => scenario(`every deployment at ${s} s`, new Map(names.map(n => [n, s]))));
  if (deployments.some(d => d.recommended.timeoutS !== null)) scenarios.push(scenario('recommended', new Map(deployments.map(d => [d.deployment, d.recommended.timeoutS]))));
  if (config) scenarios.push(scenario('configured', new Map(names.map(n => [n, entryOf.get(n)?.ttft.seconds ?? null]))));

  // findings on the configured values
  const findings = [];
  const add = (severity, id, deployment, message, advice) => findings.push({ severity, id, deployment, message, advice });
  if (config) {
    for (const e of config.deployments) {
      const traffic = names.filter(n => entryOf.get(n) === e), label = e.id ?? e.site ?? `${e.group} (model_list[${e.index}])`;
      if (e.ttft.state === 'disabled') add('info', 'disabled', label, `stream_ttft_timeout ${JSON.stringify(e.ttft.raw)} turns the deadline off (zero, negative and non-finite values disable it).`, 'Remove it, or set seconds > 0.');
      if (e.ttft.state === 'env') add('info', 'env-reference', label, `stream_ttft_timeout comes from ${e.ttft.raw}; its value is not in the file, so it is not replayed.`, 'Pass the value with --timeout to replay it.');
      if (e.ttft.state !== 'set') continue;
      const T = e.ttft.seconds;
      if (!traffic.length) { add('info', 'no-traffic', label, `stream_ttft_timeout ${T} s is set, but no recorded attempt matches this deployment.`, 'Map its api_base in --sites, or give it model_info.id as the traffic names it.'); continue; }
      for (const n of traffic) {
        const d = dep.get(n), s = statsFor(per.get(n), T * 1000);
        if (!d.successfulTimed) add('warning', 'no-timing', n, `stream_ttft_timeout ${T} s is set, but none of its ${d.attempts} attempts has first-content timing: its effect is unknown.`, 'Capture first-content timing on the gateway\'s provider-call spans (the aiinfra.first_content event).');
        else if (d.firstContentMs.p99 !== null && T * 1000 < d.firstContentMs.p99) {
          const bad = !withinCut(s.falseCuts, d.successfulTimed, maxCutPct);
          add(bad ? 'error' : 'warning', 'below-p99', n, `stream_ttft_timeout ${T} s is below this deployment's observed p99 first content (${d.firstContentMs.p99} ms): it would have cut ${s.falseCuts} of ${d.successfulTimed} successful streams (${s.falseCutPct}%) and sent each prompt again.`,
            d.recommended.timeoutS !== null ? `Use ${d.recommended.timeoutS} s (${d.recommended.reason}).` : `Raise it above ${Math.ceil(d.firstContentMs.p99 / 1000)} s, or measure more traffic.`);
        }
      }
      const fb = config.fallbacks.get(e.group) ?? config.defaultFallbacks;
      if (!fb.length && config.numRetries === 0) add('warning', 'no-fallback', label, `stream_ttft_timeout ${T} s is set on group ${e.group}, which has no fallback and num_retries 0: an expired deadline only ends the stream with an error.`, `Add a fallback for ${e.group}, allow a retry, or leave the deadline off.`);
      // the worst case: this deadline, then every fallback group's largest deadline, against the request timeout
      if (fb.length && e.requestTimeoutS !== null) {
        const hops = fb.map(h => config.deployments.filter(o => o.group === h).map(o => o.ttft.seconds));
        if (hops.every(h => h.length && h.every(v => v !== null))) {
          const worst = T + hops.reduce((s, h) => s + Math.max(...h), 0);
          if (worst > e.requestTimeoutS) add('warning', 'chain-exceeds-timeout', label, `Worst case before first content through ${[e.group, ...fb].join(' → ')} is ${worst} s of deadlines, past the ${e.requestTimeoutS} s request timeout: the last fallback never gets its full deadline.`, 'Lower the deadlines along the chain, shorten the chain, or raise the stream timeout.');
        }
      }
    }
    // a fallback target that misses its own deadline at the median: requests that fall back are cut again
    for (const [g, targets] of [...config.fallbacks, ...config.defaultFallbacks.length ? [[`(${config.defaultFrom ?? 'default_fallbacks'})`, config.defaultFallbacks]] : []]) {
      for (const h of targets) for (const n of names.filter(x => groupOf(x) === h)) {
        const T = entryOf.get(n).ttft.seconds, m = p50.get(n);
        if (T !== null && m !== null && m > T * 1000) add('error', 'fallback-cut-too', n, `Fallback target of ${g}: its median first content (${r1(m)} ms) is past its own stream_ttft_timeout (${T} s), so most requests that fall back here are cut again.`, `Raise this deployment's deadline above its p95 (${dep.get(n).firstContentMs.p95} ms), or fall back elsewhere.`);
      }
    }
  }
  for (const d of deployments) if (d.unknown) add('warning', 'unknown-timing', d.deployment, `${d.unknown} of ${d.attempts} attempts have no first-content timing and did not fail: the replay cannot say whether a deadline would cut them.`, 'Capture first-content timing for every attempt; these are counted as unknown, not as fine.');
  const RANK = { error: 0, warning: 1, info: 2 };
  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.deployment.localeCompare(b.deployment));
  const counts = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  const engine = deployments.reduce((s, d) => s + d.engineBasis, 0);
  return {
    kind: KIND, version: 1, source, maxCutPct, minSamples, timeoutsS: tries,
    input: { requests: requests.length, attempts: attempts.length, deployments: names.length, timedAttempts: deployments.reduce((s, d) => s + d.timed, 0), engineBasisAttempts: engine, config: !!config },
    verdict: counts.error ? 'errors' : counts.warning ? 'warnings' : 'ok', counts, deployments, scenarios, findings,
    limitations: [
      'Observed: each attempt\'s first content, elapsed time and outcome. Estimated: what the client would have seen after a cut, assuming the attempts after it keep their recorded timing and a re-sent request gets its target\'s median first content.',
      'A false cut re-sends the prompt: its prefill runs twice. Cooldowns and allowed_fails are not modelled (a deadline the caller sets never cools down a deployment; one set on the deployment may).',
      ...(engine ? [`${engine} attempts are timed by the engine span, which starts after the gateway's call: their first content is a lower bound, so false cuts may be undercounted.`] : []),
      'stream_ttft_timeout applies to async streams only and shipped in a release candidate (LiteLLM v1.114.0-rc.1); check its behaviour on the version you run.',
    ],
  };
}

// a model_list fragment with the recommended deadlines, to merge into the proxy config after review
export function patchYaml(report, config = null) {
  const rows = report.deployments.filter(d => d.recommended.timeoutS !== null);
  const lines = [`# stream_ttft_timeout per deployment, from aiinfra hybrid ttft-timeout replayed on ${report.input.requests} requests`,
    `# (at most ${report.maxCutPct}% of successful streams cut). Merge into model_list by hand and review before use.`, 'model_list:'];
  const q = s => (/^[\w./-]+$/.test(s) ? s : JSON.stringify(s));
  for (const d of rows) {
    const e = config ? config.deployments.find(x => x.names.includes(d.deployment)) : null;
    lines.push(`  # deployment: ${d.deployment}; observed first content p99 ${d.firstContentMs.p99} ms`);
    lines.push(`  - model_name: ${q(e?.group ?? d.group ?? d.deployment)}`, '    litellm_params:', `      stream_ttft_timeout: ${d.recommended.timeoutS}`);
    if (e?.id) lines.push('    model_info:', `      id: ${q(e.id)}`);
  }
  if (!rows.length) lines[2] = 'model_list: []  # no deployment had a recommendation';
  return lines.join('\n') + '\n';
}
