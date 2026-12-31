#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { aiperfReceipt } from '../src/aiperf-receipt.mjs';
import { diagnosePaths } from '../src/path-diagnose.mjs';
import { importLiteLLM } from '../src/path-litellm.mjs';
import { analyzeKv } from '../src/path-kv.mjs';
import { diagnoseEvidence } from '../src/path-report.mjs';
import { analyzeFabric } from '../src/path-fabric.mjs';
import { analyzeFallback } from '../src/path-fallback.mjs';
import { lintText } from '../src/lint.mjs';
import { requestsFromRecords, requestsFromLiteLLM, readConfig, replayTtft, patchYaml } from '../src/ttft-timeout.mjs';
import { requestsFromRows, readLimitsConfig, replayLimits, patchLimitsYaml } from '../src/token-limits.mjs';
import { requestsFromRows as cacheRows, readCacheConfig, replayScopes } from '../src/cache-scope.mjs';
import { readRequestTrace, joinDynamo, readMetrics } from '../src/dynamo.mjs';
import { readRequests, knownOffsets } from '../src/skew.mjs';
import { parseRecords, parseYaml } from '../../inference-ops/src/cli.mjs';
import { readJson, readText } from '../src/read-json.mjs';
import { fromGetMetricData, fromRows, perModel, analyze as analyzeBedrock, queries as bedrockQueries } from '../src/bedrock-quota.mjs';
import { fromAzureMonitor, fromRows as foundryRows, readDeployments, analyze as analyzeFoundry, DEFAULTS as FOUNDRY_DEFAULTS } from '../src/foundry-ptu.mjs';

const usage = 'Usage:\n  aiinfra hybrid demo [--json]\n  aiinfra hybrid aiperf-receipt --arrivals FILE --input PROFILE_JSONL --slo-ms MS [--run-manifest FILE] [--json]\n  aiinfra hybrid retry-amplification [--json]\n  aiinfra hybrid diagnose --input FILE [--json] [--preset litellm-v2] [--sites FILE] [--service NAME]\n  aiinfra hybrid doctor --input OTLP_JSON [--sites FILE] [--service NAME] [--json]\n  aiinfra hybrid lint --input OTLP_JSON [--rules FILE.json] [--allow-content] [--fail] [--strict] [--json]\n  aiinfra hybrid ttft-timeout --input FILE [--sites FILE] [--service NAME] [--config LITELLM_YAML] [--timeout S | --sweep S,S,…]\n      [--max-cut PCT] [--min-samples N] [--patch-out FILE] [--fail] [--json]\n  aiinfra hybrid token-limits --input FILE [--config LITELLM_YAML] [--itpm N] [--otpm N] [--max-output N] [--reserve-fraction F]\n      [--window S] [--max-reject PCT] [--headroom PCT] [--min-samples N] [--patch-out FILE] [--fail] [--json]\n  aiinfra hybrid cache-scope --input FILE [--config LITELLM_YAML] [--scope key|team] [--max-lost PCT] [--top N] [--fail] [--json]\n  aiinfra hybrid dynamo --dynamo REQUEST_TRACE_JSONL[.gz] [--otlp OTLP_JSON ...] [--metrics [SITE=]FILE ...] [--known OFFSETS_JSON]\n      [--site-key K] [--ref-site S] [--dynamo-site S] [--one-way-bounds] [--no-skew] [--request KEY] [--limit N] [--segments] [--json]\n\nAnalyze local hybrid inference evidence. No network access or infrastructure changes.\n';

function aiperfCmd(args) {
  const { values } = parseArgs({ args, options: {
    arrivals: { type: 'string' }, input: { type: 'string' }, 'slo-ms': { type: 'string' }, 'run-manifest': { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return process.stdout.write(usage);
  if (!values.arrivals || !values.input) throw new Error('--arrivals and --input are required');
  const r = aiperfReceipt(fs.readFileSync(values.arrivals), fs.readFileSync(values.input), Number(values['slo-ms']),
    values['run-manifest'] === undefined ? undefined : fs.readFileSync(values['run-manifest']));
  return process.stdout.write((values.json ? JSON.stringify(r, null, 2) : [
    `AIPerf receipt | ${r.metric}`,
    r.confirmedAttainment === null ? 'No confirmed attainment: the two files are an unverified pairing.'
      : `${r.counts.qualifying}/${r.offered} offered turns met the ${r.sloMs} ms target (${(100 * r.confirmedAttainment).toFixed(1)}% confirmed).`,
    `Evidence: ${r.coverage}; ${r.counts.error} errors, ${r.counts.absent} absent, ${r.counts.unknown} unknown, ${r.counts.ambiguous} ambiguous, ${r.unmatched} unmatched.`,
    `Placement: withheld (${r.placement.reason}).`,
  ].join('\n')) + '\n');
}

function retryExercise(args) {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) return process.stdout.write(usage);
  const fixture = JSON.parse(fs.readFileSync(new URL('../examples/retry-amplification.json', import.meta.url), 'utf8'));
  const paths = diagnosePaths(fixture.requests, fixture.pathOptions);
  const r = {
    schemaVersion: 1, evidenceClass: 'synthetic', logicalOutcomes: paths.length,
    attempts: paths.reduce((count, path) => count + path.attempts.length, 0), wanCause: 'unknown', paths,
  };
  return process.stdout.write((values.json ? JSON.stringify(r, null, 2) : [
    'Retry amplification | synthetic exercise (not production evidence)',
    `${r.logicalOutcomes} logical outcome; ${r.attempts} attempts. WAN cause: unknown.`,
    ...paths.map(path => `${path.slo}; ${path.failedAttemptMs} ms in failed attempts; ${path.diagnosis}.`),
  ].join('\n')) + '\n');
}

function demo(args) {
  const { values } = parseArgs({ args, options: {json: {type: 'boolean'}, help: {type: 'boolean', short: 'h'}} });
  if (values.help) return process.stdout.write(usage);
  const input = JSON.parse(fs.readFileSync(new URL('../examples/path-evidence.json', import.meta.url), 'utf8'));
  // The teaching fixture has a single KV pair. Use the real default sample floor
  // here so the flagship entry point does not present it as a placement verdict.
  delete input.kv.options.minPairs;
  const report = {
    schemaVersion: 1,
    evidenceClass: 'synthetic',
    paths: diagnosePaths(input.requests, input.pathOptions),
    kv: analyzeKv(input.kv.samples, input.kv.options),
    fabric: analyzeFabric(input.fabric),
    fallback: analyzeFallback(input.fallback),
  };
  if (values.json) return process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  const path = report.paths[0];
  const fallback = report.fallback.requests[0];
  const kv = report.kv.cohorts[0];
  const fabric = report.fabric.incidents[0];
  const quota = report.fallback.proxyWindows[0];
  return process.stdout.write([
    'Hybrid Path Doctor | synthetic example (not field evidence)',
    '',
    `1. Request: ${path.clientFirstContentMs} ms to first content vs ${input.pathOptions.sloMs} ms target; ${path.slo}.`,
    `   ${path.attempts.map(a => `${a.site} [${a.outcome}]`).join(' -> ')}. Failed attempts: ${path.failedAttemptMs} ms (${path.diagnosis}).`,
    `2. Dispatch policy: ${fallback.residency.verdict} at ${fallback.residency.routes.find(r => r.verdict === 'violation').site}.`,
    `   Admission: ${quota.primaryAdmitted} requests across ${quota.proxyCount} proxies vs a combined limit of ${quota.limitRpm}.`,
    `3. Placement decision: withheld. Only ${kv.matchedPairs} of ${report.kv.minPairs} required KV pairs are present.`,
    `4. Fabric: ${fabric.attribution}; NIC ${fabric.nic.coverage}, switch port ${fabric.switchPort.coverage}.`,
    '',
    'Next: replay matched, policy-eligible routes to measure SLO attainment and cost per SLO-meeting request.',
    'Use hybrid doctor with your own payload-free LiteLLM trace export to check evidence coverage.',
  ].join('\n') + '\n');
}

function lintCmd(args) {
  const { values } = parseArgs({ args, options: { input: { type: 'string' }, rules: { type: 'string' }, 'allow-content': { type: 'boolean' }, fail: { type: 'boolean' }, strict: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) return process.stdout.write(usage + '\nlint: trace conformance (resource, GenAI semantic conventions, schemaUrl, clocks) and privacy (content capture, PII,\ncredentials) of an OTLP/JSON export. --rules sets site_keys, allow_content, pii, secrets, ignore_keys. See docs/LINT.md.\n');
  if (!values.input) throw new Error('--input is required');
  const rules = values.rules ? readJson(values.rules) : {};
  if (values['allow-content']) rules.allow_content = true;
  const r = lintText(fs.readFileSync(values.input, 'utf8'), rules);
  if (values.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else {
    const mark = l => (l === 'error' ? '✗' : l === 'warning' ? '!' : '·');
    process.stdout.write([
      `Trace lint: ${r.spans} spans (${r.genaiSpans} GenAI) in ${r.traces} traces from ${r.services.join(', ') || 'no services'}; ${r.counts.error} errors, ${r.counts.warning} warnings, ${r.counts.note} notes`,
      r.clock.checked ? `Clocks: ${r.clock.startBeforeParent} of ${r.clock.checked} cross-machine children start before their parent` : 'Clocks: no cross-machine parent/child pairs to check',
      '',
      ...r.findings.map(f => `  ${mark(f.level)} ${f.rule}${f.count > 1 ? ` ×${f.count}` : ''}: ${f.message}${f.examples.length ? ` [e.g. ${f.examples.join(', ')}]` : ''}\n      ${f.fix}`),
      r.findings.some(f => f.rule.startsWith('privacy/')) ? '\nFlagged values are masked; the export itself still holds them.' : '',
    ].filter(l => l !== '').join('\n') + '\n');
  }
  if (values.fail && (r.counts.error || (values.strict && r.counts.warning))) process.exitCode = 3;
}

function ttftCmd(args) {
  const { values } = parseArgs({ args, options: { input: { type: 'string' }, sites: { type: 'string' }, service: { type: 'string' }, config: { type: 'string' },
    timeout: { type: 'string' }, sweep: { type: 'string' }, 'max-cut': { type: 'string' }, 'min-samples': { type: 'string' }, 'patch-out': { type: 'string' },
    fail: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) return process.stdout.write(usage + '\nttft-timeout: replay LiteLLM\'s stream_ttft_timeout on recorded traffic (a LiteLLM OTLP/JSON export with --sites, or attempts\nas JSON, JSON lines or CSV: request, deployment, firstContentMs, elapsedMs, outcome) and recommend a value per deployment.\nWith --config, replay the configured values and check them. --fail exits 3 on an error finding. See docs/TTFT-TIMEOUT.md.\n');
  if (!values.input) throw new Error('--input is required');
  const number = (k, def) => { if (values[k] === undefined) return def; const n = Number(values[k]); if (values[k].trim() === '' || !Number.isFinite(n)) throw new Error(`--${k} takes a number (got ${values[k]})`); return n; };
  const raw = readText(values.input);
  let data = null;
  try { data = JSON.parse(raw); } catch { data = null; }
  const otlp = d => d && typeof d === 'object' && (Array.isArray(d.resourceSpans) || Array.isArray(d.otlp) || (Array.isArray(d) && d.length > 0 && d.every(x => x && Array.isArray(x.resourceSpans))));
  const sites = values.sites ? readJson(values.sites) : {};
  let requests, source;
  if (otlp(data)) {
    const batches = Array.isArray(data) ? data : Array.isArray(data.otlp) ? data.otlp : [data];
    requests = requestsFromLiteLLM(importLiteLLM(batches, { service: values.service, sites })); source = 'litellm-otlp';
  } else {
    if (values.service) throw new Error('--service applies to a LiteLLM OTLP export');
    const rows = data && !Array.isArray(data) && Array.isArray(data.attempts) ? data.attempts : parseRecords(raw, values.input);
    requests = requestsFromRecords(rows); source = 'records';
  }
  const config = values.config ? readConfig(/\.json$/i.test(values.config) ? readJson(values.config) : parseYaml(fs.readFileSync(values.config, 'utf8')), { sites }) : null;
  const sweep = values.sweep === undefined ? null : values.sweep.split(',').map(x => { const n = Number(x); if (x.trim() === '' || !Number.isFinite(n)) throw new Error(`--sweep takes seconds separated by commas (got ${values.sweep})`); return n; });
  const r = replayTtft({ requests, config, source }, { timeout: number('timeout', null), sweep, maxCutPct: number('max-cut', 1), minSamples: number('min-samples', 20) });
  if (values['patch-out']) { fs.writeFileSync(values['patch-out'], patchYaml(r, config)); r.patch = values['patch-out']; }
  if (values.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else {
    const pad = (v, n) => String(v ?? '–').padEnd(n);
    process.stdout.write([
      `stream_ttft_timeout replay: ${r.input.requests} requests, ${r.input.attempts} attempts on ${r.input.deployments} deployments (${r.input.timedAttempts} with first-content timing); at most ${r.maxCutPct}% of successful streams cut`,
      '',
      `${pad('deployment', 22)}${pad('attempts', 9)}${pad('p50 ms', 9)}${pad('p99 ms', 9)}${pad('unknown', 8)}recommended`,
      ...r.deployments.map(d => `${pad(d.deployment, 22)}${pad(d.attempts, 9)}${pad(d.firstContentMs.p50, 9)}${pad(d.firstContentMs.p99, 9)}${pad(d.unknown, 8)}${d.recommended.timeoutS === null ? 'none' : d.recommended.timeoutS + ' s'}  (${d.recommended.reason})`),
      '',
      ...r.scenarios.map(s => `${pad(s.name, 26)} client first content p95 ${s.clientFirstContentMs.before.p95 ?? '–'} → ${s.clientFirstContentMs.after.p95 ?? '–'} ms, p99 ${s.clientFirstContentMs.before.p99 ?? '–'} → ${s.clientFirstContentMs.after.p99 ?? '–'} ms (estimated); ${s.falseCuts} false cuts, ${s.stalls} stalls ended ${s.savedSeconds} s sooner, errors ${s.erroredBefore} → ${s.erroredAfter}${s.unknown ? `, ${s.unknown} unknown` : ''}`),
      ...(r.findings.length ? ['', ...r.findings.map(f => `${f.severity.padEnd(8)}${f.id}  ${f.deployment}: ${f.message}\n        → ${f.advice}`)] : []),
      ...(r.patch ? ['', `Wrote the recommended values to ${r.patch} (merge by hand).`] : []),
    ].join('\n') + '\n');
  }
  if (values.fail && r.counts.error) process.exitCode = 3;
}

function tokenLimitsCmd(args) {
  const { values } = parseArgs({ args, options: { input: { type: 'string' }, config: { type: 'string' }, itpm: { type: 'string' }, otpm: { type: 'string' },
    'max-output': { type: 'string' }, 'reserve-fraction': { type: 'string' }, window: { type: 'string' }, 'max-reject': { type: 'string' }, headroom: { type: 'string' },
    'min-samples': { type: 'string' }, 'patch-out': { type: 'string' }, fail: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) return process.stdout.write(usage + '\ntoken-limits: replay LiteLLM\'s itpm/otpm deployment limits (v1.113) on recorded requests (rows as CSV, JSON lines or JSON:\nt, deployment, model, input, cached, output, maxTokens, status; or LiteLLM spend logs) with its reservation model, and\nrecommend values per deployment. With --config, replay and check the configured values. --fail exits 3 on an error\nfinding. See docs/TOKEN-LIMITS.md.\n');
  if (!values.input) throw new Error('--input is required');
  const number = k => { if (values[k] === undefined) return undefined; const n = Number(values[k]); if (values[k].trim() === '' || !Number.isFinite(n)) throw new Error(`--${k} takes a number (got ${values[k]})`); return n; };
  const raw = fs.readFileSync(values.input, 'utf8');
  const requests = requestsFromRows(parseRecords(raw, values.input));
  const config = values.config ? readLimitsConfig(/\.json$/i.test(values.config) ? readJson(values.config) : parseYaml(fs.readFileSync(values.config, 'utf8'))) : null;
  const r = replayLimits({ requests, config }, { itpm: number('itpm'), otpm: number('otpm'), maxOutput: number('max-output'), reserveFraction: number('reserve-fraction'),
    windowS: number('window'), maxRejectPct: number('max-reject'), headroomPct: number('headroom'), minSamples: number('min-samples') });
  if (values['patch-out']) { fs.writeFileSync(values['patch-out'], patchLimitsYaml(r, config)); r.patch = values['patch-out']; }
  if (values.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else {
    const pad = (v, n) => String(v ?? '–').padEnd(n);
    const lim = d => `${d.configured.itpm ?? 'off'}/${d.configured.otpm ?? 'off'}`;
    process.stdout.write([
      `ITPM/OTPM replay: ${r.input.replayed} of ${r.input.rows} requests on ${r.input.deployments} deployments, ${r.settings.windowS} s windows; at most ${r.settings.maxRejectPct}% rejected, ${r.settings.headroomPct}% headroom`,
      '',
      `${pad('deployment', 18)}${pad('requests', 9)}${pad('peak in/out', 16)}${pad('itpm/otpm', 16)}${pad('429s', 14)}${pad('res. only', 10)}${pad('reserve×', 9)}recommended itpm/otpm`,
      ...r.deployments.map(d => `${pad(d.deployment, 18)}${pad(d.requests, 9)}${pad(`${d.peak.inputTokens}/${d.peak.outputTokens}`, 16)}${pad(lim(d), 16)}${pad(d.replay ? `${d.replay.rejected} (${d.replay.rejectedPct}%)` : '–', 14)}${pad(d.replay ? d.replay.reservationOnly : '–', 10)}${pad(d.reservation.ratio, 9)}${d.recommended.itpm === null ? `none (${d.recommended.reason})` : `${d.recommended.itpm}/${d.recommended.otpm}`}`),
      ...(r.findings.length ? ['', ...r.findings.map(f => `${f.severity.padEnd(8)}${f.id}  ${f.deployment}: ${f.message}\n        → ${f.advice}`)] : []),
      ...(r.patch ? ['', `Wrote the recommended limits to ${r.patch} (merge by hand).`] : []),
    ].join('\n') + '\n');
  }
  if (values.fail && r.counts.error) process.exitCode = 3;
}

function cacheScopeCmd(args) {
  const { values } = parseArgs({ args, options: { input: { type: 'string' }, config: { type: 'string' }, scope: { type: 'string' }, 'max-lost': { type: 'string' },
    top: { type: 'string' }, fail: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) return process.stdout.write(usage + '\ncache-scope: replay recorded LiteLLM requests (StandardLoggingPayload JSON lines, spend logs, or rows: t, key, team, cacheKey,\ncacheHit, cost, group) under the per-key exact response cache of v1.114.0 (and v1.108.32, v1.112.8, v1.113.6) and\nexact_cache_scope: team, and say which cache hits become provider calls and what they cost. --fail exits 3 when more than\n--max-lost percent (default 5) of the requests would become provider calls. See docs/CACHE-SCOPE.md.\n');
  if (!values.input) throw new Error('--input is required');
  const number = k => { if (values[k] === undefined) return undefined; const n = Number(values[k]); if (values[k].trim() === '' || !Number.isFinite(n)) throw new Error(`--${k} takes a number (got ${values[k]})`); return n; };
  const requests = cacheRows(parseRecords(fs.readFileSync(values.input, 'utf8'), values.input));
  const config = values.config ? readCacheConfig(/\.json$/i.test(values.config) ? readJson(values.config) : parseYaml(fs.readFileSync(values.config, 'utf8'))) : null;
  const r = replayScopes({ requests, config }, { scope: values.scope, maxLostPct: number('max-lost'), top: number('top') });
  if (values.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else {
    const pad = (v, n) => String(v ?? '–').padEnd(n);
    const money = v => (v ? `$${v}` : '–');
    process.stdout.write([
      `Exact cache scope replay: ${r.input.replayed} of ${r.input.rows} requests with a cache key, ${r.input.hits} cache hits, ${r.input.callers} callers in ${r.input.teams} teams${r.input.from ? `, ${r.input.from} to ${r.input.to}` : ''}`,
      `${r.config ? `config: cache ${r.config.cache ? 'on' : 'off'}, type ${r.config.type ?? '(default)'} (${r.config.kind}), exact_cache_scope ${r.config.scope ?? '(unset: key)'}` : 'config: not given (exact cache, default scope key)'}`,
      '',
      ...r.scopes.map(s => `${pad(`scope ${s.scope}`, 12)} hits kept ${pad(`${s.kept}/${s.hits}`, 11)} lost ${pad(`${s.lost} (${s.lostPctOfHits}%)`, 14)} +${s.extraCalls} provider calls (${s.lostPctOfRequests}% of requests), ${money(s.extraCost)}${s.unpriced ? ` + ${s.unpriced} unpriced` : ''}`),
      `recommended: exact_cache_scope ${r.recommendation.scope} (${r.recommendation.reason})`,
      '',
      `${pad('model group', 24)}${pad('requests', 10)}${pad('hits', 7)}${pad('lost key', 10)}${pad('lost team', 11)}extra cost (key)`,
      ...r.groups.map(g => `${pad(g.group, 24)}${pad(g.requests, 10)}${pad(g.hits, 7)}${pad(g.key.lost, 10)}${pad(g.team.lost, 11)}${money(g.key.extraCost)}`),
      ...(r.callers.some(c => c.lostKey) ? ['', `${pad('caller', 20)}${pad('team', 14)}${pad('hits', 7)}${pad('lost key', 10)}lost team`,
        ...r.callers.filter(c => c.lostKey).map(c => `${pad(c.caller.slice(0, 18), 20)}${pad(c.team, 14)}${pad(c.hits, 7)}${pad(c.lostKey, 10)}${c.lostTeam}`)] : []),
      ...(r.findings.length ? ['', ...r.findings.map(f => `${f.severity.padEnd(8)}${f.id}: ${f.message}\n        → ${f.advice}`)] : []),
    ].join('\n') + '\n');
  }
  if (values.fail && r.counts.error) process.exitCode = 3;
}

function dynamoCmd(args) {
  const { values } = parseArgs({ args, options: { dynamo: { type: 'string', multiple: true }, otlp: { type: 'string', multiple: true }, metrics: { type: 'string', multiple: true },
    known: { type: 'string' }, 'site-key': { type: 'string' }, 'ref-site': { type: 'string' }, 'dynamo-site': { type: 'string' }, 'one-way-bounds': { type: 'boolean' },
    'no-skew': { type: 'boolean' }, request: { type: 'string' }, limit: { type: 'string' }, segments: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) return process.stdout.write(usage + '\ndynamo: follow requests across an NVIDIA Dynamo site and other sites on one clock. Reads Dynamo request trace files\n(DYN_REQUEST_TRACE, dynamo.request.trace.v1 JSON lines, .gz segments too) and OTLP/JSON traces from every site, joins them on\nthe x-request-id, corrects clock skew, and reports each request\'s queue, prefill, KV transfer and decode by site. --metrics adds\nDynamo and vLLM aggregates (OTLP/JSON or Prometheus text). See docs/DYNAMO.md.\n');
  if (!values.dynamo && !values.otlp) throw new Error('--dynamo or --otlp is required');
  const siteKey = values['site-key'] || 'site', limit = values.limit === undefined ? 10 : Number(values.limit);
  if (!Number.isInteger(limit) || limit < 0) throw new Error(`--limit takes a whole number (got ${values.limit})`);
  const files = (values.dynamo || []).map(f => ({ file: f, ...readRequestTrace(fs.readFileSync(f)) }));
  const metricFiles = (values.metrics || []).map(m => { const x = m.match(/^([^=/\\]+)=(.+)$/); return readMetrics(fs.readFileSync(x ? x[2] : m, 'utf8'), { siteKey, site: x ? x[1] : 'unlabelled' }); });
  const metrics = metricFiles.length ? { families: metricFiles.flatMap(m => m.families), otherDynamoFamilies: metricFiles.reduce((n, m) => n + m.otherDynamoFamilies, 0) } : null;
  const r = joinDynamo({ rows: files.flatMap(f => f.rows), requests: (values.otlp || []).flatMap(f => readRequests(fs.readFileSync(f, 'utf8'))), metrics }, {
    siteKey, refSite: values['ref-site'], dynamoSite: values['dynamo-site'], oneWayBounds: values['one-way-bounds'], noSkew: values['no-skew'],
    known: values.known ? knownOffsets(readJson(values.known), `--known ${values.known}`) : undefined });
  r.input = files.map(({ file, counts }) => ({ file, ...counts }));
  if (values.request !== undefined) { r.requests = r.requests.filter(q => q.key === values.request); if (!r.requests.length) throw new Error(`no request with key ${values.request}`); }
  if (values.json) return process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  const ms = v => (v === null || v === undefined ? '–' : `${Math.round(v * 10) / 10} ms`);
  const skipped = r.input.reduce((n, f) => n + Object.values(f.otherEvents).reduce((a, b) => a + b, 0) + f.badLines + f.otherSchema, 0);
  const c = r.checks, sk = r.skew, shown = r.requests.slice(0, values.request !== undefined ? 1 : limit);
  process.stdout.write([
    `Dynamo on the hybrid timeline${r.evidenceClass === 'synthetic' ? ' | synthetic example (not field evidence)' : ''}`,
    `${c.rows} request_end rows${skipped ? ` (${skipped} other ${skipped === 1 ? 'row' : 'rows'} skipped)` : ''}, ${c.spans} spans in ${c.traces} traces -> ${c.requests} requests: ${c.crossSite} cross-site, ${c.dynamoAndOtherEngine} on Dynamo and another engine`,
    sk ? `Clocks: ${sk.before.startBeforeParent + sk.before.endAfterParent} -> ${sk.after.startBeforeParent + sk.after.endAfterParent} ordering violations${sk.corrected ? '' : ' (not corrected: --no-skew)'}; ` +
      sk.domains.map(d => `${d.domain} ${d.offsetNs === null ? `as recorded (${d.leftAsRecorded || d.method})` : `${d.method} ${ms(d.offsetNs / 1e6)}`}`).join(', ') : 'Clocks: no OTLP traces, so nothing to correct',
    ...shown.flatMap(q => {
      const d = q.dynamo;
      return ['', `${q.key}  ${q.model ?? ''}  ${ms(q.totalMs)}  ${q.sites.map(x => `${x.site}/${x.stack}`).join(' + ')}`,
        `  where the time went: ${q.byPhase.map(p => `${p.phase} ${ms(p.ms)} (${p.pct}%)`).join(' · ')}`,
        `  by site: ${q.bySite.map(x => `${x.site} ${ms(x.ms)}`).join(' · ')}${q.crossSiteHandoffMs ? `; cross-site handoff ${ms(q.crossSiteHandoffMs)}` : ''}`,
        ...(d ? [`  Dynamo: TTFT ${ms(d.ttftMs)}, queue ${ms(d.queueMs)}, prefill ${ms(d.prefillMs)}, KV transfer ${ms(d.kvTransferMs)} (estimate), queue depth ${d.queueDepth ?? '–'}, KV hit ${d.kvHitRate ?? '–'}${d.outcome ? `, outcome ${d.outcome}` : ''}; ${d.clock.join('; ')}`] : []),
        ...(values.segments || values.request !== undefined ? q.segments.map(x => `    ${String(x.start).padStart(9)} ${String(x.end).padStart(9)}  ${x.site.padEnd(12)} ${x.stack.padEnd(9)} ${x.phase.padEnd(12)} ${x.name}${x.estimated ? ` (${x.estimated})` : ''}${x.derived ? ' (derived)' : ''}`) : [])];
    }),
    ...(r.requests.length > shown.length ? ['', `… ${r.requests.length - shown.length} more (--limit, --request KEY or --json)`] : []),
    ...(r.metrics ? ['', 'Metrics (since each process started; aggregates, not per request):',
      ...r.metrics.families.map(m => `  ${m.site.padEnd(12)} ${m.name}${m.labels ? `{${m.labels}}` : ''}  ${m.kind === 'histogram' ? `mean ${ms(m.meanMs)} over ${m.count}` : `= ${m.value}`}`),
      ...(r.metrics.otherDynamoFamilies ? [`  ${r.metrics.otherDynamoFamilies} other dynamo_* families present, not read here`] : [])] : []),
    ...(r.next.length ? ['', ...r.next.map(n => `Next: ${n}`)] : []),
  ].join('\n') + '\n');
}

const BEDROCK_USAGE = '  aiinfra hybrid bedrock-quota --metrics FILE [--metrics FILE …] [--queries QUERIES_JSON] [--quota [MODEL=]TPM …] [--max-tokens [MODEL=]N …]\n      [--tpd TOKENS] [--burndown [MODEL=]RATE …] [--near PCT] [--fail] [--json]\n  aiinfra hybrid bedrock-quota --emit-queries FILE --models ID[,ID…] [--period S]\n';
const FOUNDRY_USAGE = '  aiinfra hybrid foundry-ptu --metrics FILE [--metrics FILE …] [--deployments FILE] [--near PCT] [--idle PCT] [--fail] [--json]\n';
const bedrockHelp = () => usage.replace('\n\nAnalyze local', `\n${BEDROCK_USAGE.replace(/\n$/, '')}\n${FOUNDRY_USAGE.replace(/\n$/, '')}\n\nAnalyze local`);

// errors are reported here, named for this command, so main's catch-all keeps its list
function bedrockQuotaCmd(args) {
  try { return bedrockQuota(args); } catch (e) { process.stderr.write(`hybrid bedrock-quota: ${e.message}\n`); process.exitCode = 1; }
}

function bedrockQuota(args) {
  const { values } = parseArgs({ args, options: { metrics: { type: 'string', multiple: true }, queries: { type: 'string' }, quota: { type: 'string', multiple: true },
    'max-tokens': { type: 'string', multiple: true }, near: { type: 'string' }, tpd: { type: 'string' }, burndown: { type: 'string', multiple: true }, 'emit-queries': { type: 'string' }, models: { type: 'string' }, period: { type: 'string' },
    fail: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) return process.stdout.write(bedrockHelp() + '\nbedrock-quota: Amazon Bedrock tokens-per-minute quota headroom from CloudWatch (AWS/Bedrock: EstimatedTPMQuotaUsage, token counts,\nthrottles, TimeToFirstToken per ModelId). Reads `aws cloudwatch get-metric-data` results (with the --queries that made them, or\nlabelled "<metric> <ModelId>" as --emit-queries writes them) or rows (t, model, metric, value). Per model: peak and p95 use\nagainst --quota, the implied output burndown, throttles below the estimated quota, and with --max-tokens the reservation at\nthe peak and the max_tokens that fits. Every model\'s use by UTC day and the worst rolling 24 hours, and with --tpd the\naccount\'s Cross-Model Max Tokens Per Day quota for the Region: which day ran out, when, and which models used it. --burndown\ngives a model card\'s output rate for a model with no EstimatedTPMQuotaUsage. --fail exits 3 on an error finding. See\ndocs/BEDROCK-QUOTA.md.\n');
  if (values['emit-queries']) {
    const models = String(values.models || '').split(',').map(x => x.trim()).filter(Boolean);
    const period = values.period === undefined ? 60 : Number(values.period);
    fs.writeFileSync(values['emit-queries'], JSON.stringify(bedrockQueries(models, { period }), null, 2) + '\n');
    process.stdout.write(`Wrote ${models.length * 10} GetMetricData queries for ${models.join(', ')} to ${values['emit-queries']}. Then:\n  aws cloudwatch get-metric-data --metric-data-queries file://${values['emit-queries']} --start-time START --end-time END --output json > bedrock.json\n  aiinfra hybrid bedrock-quota --metrics bedrock.json --quota MODEL=TPM\n`);
    return;
  }
  if (!values.metrics || !values.metrics.length) throw new Error('--metrics is required (or --emit-queries FILE --models ID,… to write the queries)');
  const qs = values.queries ? readJson(values.queries) : [];
  const points = [], skipped = [];
  for (const f of values.metrics) {
    const text = readText(f), t = text.trim();
    let r;
    if (t[0] === '{' || t[0] === '[') {
      let doc = null;
      try { doc = JSON.parse(t); } catch { /* JSON lines: rows */ }
      const pages = doc === null ? [] : Array.isArray(doc) ? doc : [doc];
      r = pages.length && pages.every(p => p && Array.isArray(p.MetricDataResults)) ? fromGetMetricData(pages, qs) : fromRows(doc === null ? parseRecords(text, f) : Array.isArray(doc) ? doc : [doc]);
    } else r = fromRows(parseRecords(text, f));
    points.push(...r.points); skipped.push(...r.skipped.map(x => `${f}: ${x}`));
  }
  const near = values.near === undefined ? undefined : Number(values.near);
  if (values.near !== undefined && (values.near.trim() === '' || !Number.isFinite(near))) throw new Error(`--near takes a percent (got ${values.near})`);
  const tpd = values.tpd === undefined ? null : Number(values.tpd);
  if (values.tpd !== undefined && (values.tpd.trim() === '' || !Number.isFinite(tpd) || tpd <= 0)) throw new Error(`--tpd takes the tokens-per-day quota, a positive number (got ${values.tpd})`);
  const r = analyzeBedrock(points, { quota: perModel(values.quota, '--quota'), maxTokens: perModel(values['max-tokens'], '--max-tokens'), nearPct: near, tpd, burndown: perModel(values.burndown, '--burndown') });
  r.skipped = skipped;
  if (values.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else {
    const pad = (v, n) => String(v ?? '–').padEnd(n);
    const p = v => (v === null || v === undefined ? '–' : `${Math.round(v * 100)}%`);
    process.stdout.write([
      `Bedrock quota headroom: ${r.verdict} (${r.counts.error} error, ${r.counts.warning} warning, ${r.counts.info} info) across ${r.models.length} model${r.models.length === 1 ? '' : 's'}`,
      '',
      `${pad('model', 40)}${pad('minutes', 8)}${pad('peak/min', 10)}${pad('quota', 10)}${pad('peak', 6)}${pad('p95', 6)}${pad('out burn', 9)}${pad('throttled', 11)}ttft p95`,
      ...r.models.map(m => `${pad(m.model, 40)}${pad(m.minutes, 8)}${pad(m.quotaUse.peakPerMinute, 10)}${pad(m.quota, 10)}${pad(p(m.peakUtilization), 6)}${pad(p(m.p95Utilization), 6)}${pad(m.impliedOutputBurndown === null ? '–' : `${m.impliedOutputBurndown}x`, 9)}${pad(m.throttles ? `${m.throttles} (${Math.round(m.throttleShare * 1000) / 10}%)` : 0, 11)}${m.ttftMs ? `${m.ttftMs.p95} ms` : '–'}`),
      '', `Tokens per day, all ${r.daily.models} model${r.daily.models === 1 ? '' : 's'} (quota use, UTC)${r.daily.quota ? ` against ${r.daily.quota.toLocaleString('en-US')} a day` : ''}:`,
      ...r.daily.days.map(d => `  ${d.day}  ${pad(d.total.toLocaleString('en-US'), 16)}${pad(p(d.utilization), 6)}${d.partial ? `partial (${d.from.slice(11, 16)}–${d.to.slice(11, 16) === '00:00' ? '24:00' : d.to.slice(11, 16)})  ` : ''}${d.ranOutAt ? `ran out ${d.ranOutAt.slice(11, 16)}  ` : ''}${d.byModel.slice(0, 2).map(x => `${x.model} ${p(x.share)}`).join(', ')}`),
      `  worst 24 h: ${r.daily.rolling24h.total.toLocaleString('en-US')}${r.daily.rolling24h.utilization !== null ? ` (${p(r.daily.rolling24h.utilization)})` : ''}${r.daily.rolling24h.from ? ` from ${r.daily.rolling24h.from}` : ''}${r.daily.rolling24h.covered ? '' : ' (the data covers less than a day)'}`,
      ...(r.findings.length ? ['', ...r.findings.map(f => `${f.severity.padEnd(8)}${f.id}  ${f.model}: ${f.message}\n        → ${f.advice}`)] : []),
      ...(skipped.length ? ['', `Skipped ${skipped.length} series or rows: ${skipped.slice(0, 3).join('; ')}${skipped.length > 3 ? '; …' : ''}`] : []),
      '', r.scope,
    ].join('\n') + '\n');
  }
  if (values.fail && r.counts.error) process.exitCode = 3;
}

function foundryPtuCmd(args) {
  try { return foundryPtu(args); } catch (e) { process.stderr.write(`hybrid foundry-ptu: ${e.message}\n`); process.exitCode = 1; }
}

const percentFlag = (v, flag) => { const n = Number(v); if (v === undefined) return undefined; if (v.trim() === '' || !Number.isFinite(n)) throw new Error(`${flag} takes a percent (got ${v})`); return n; };

function foundryPtu(args) {
  const { values } = parseArgs({ args, options: { metrics: { type: 'string', multiple: true }, deployments: { type: 'string' }, near: { type: 'string' }, idle: { type: 'string' },
    fail: { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) return process.stdout.write(bedrockHelp() + `\nfoundry-ptu: Azure OpenAI (Microsoft Foundry) provisioned deployments from Azure Monitor metrics: AzureOpenAIProvisionedManagedUtilizationV2\n(peak, p95, minutes at 100%) and AzureOpenAIRequests by StatusCode and IsSpillover, per ModelDeploymentName. Reads\n\`az monitor metrics list -o json\` responses (or rows: t, deployment, metric, value, statusCode, isSpillover) and, with --deployments,\n\`az cognitiveservices account deployment list -o json\` for SKU, PTUs, model and spilloverDeploymentName. Finds 429s with no spillover,\noverflow that shows up only on the standard deployment (IsSpillover = True), spillover targets that are missing, not standard or\nanother model, and idle PTUs (p95 under --idle, default ${FOUNDRY_DEFAULTS.idlePct}%). --near (default ${FOUNDRY_DEFAULTS.nearPct}%) flags utilization close to 100%.\n--fail exits 3 on an error finding. See docs/FOUNDRY-PTU.md.\n`);
  if (!values.metrics || !values.metrics.length) throw new Error('--metrics is required: Azure Monitor metric responses (az monitor metrics list -o json) or rows');
  const input = { points: [], skipped: [], legacy: [], seriesCount: {} };
  for (const f of values.metrics) {
    const text = readText(f), t = text.trim();
    let doc = null;
    if (t[0] === '{' || t[0] === '[') { try { doc = JSON.parse(t); } catch { /* JSON lines: rows */ } }
    const pages = doc === null ? [] : Array.isArray(doc) ? doc : [doc];
    const r = pages.length && pages.every(p => p && Array.isArray(p.value)) ? fromAzureMonitor(pages) : foundryRows(doc === null ? parseRecords(text, f) : pages);
    input.points.push(...r.points); input.skipped.push(...r.skipped.map(x => `${f}: ${x}`)); input.legacy.push(...r.legacy.filter(x => !input.legacy.includes(x)));
    for (const [k, n] of Object.entries(r.seriesCount)) input.seriesCount[k] = Math.max(input.seriesCount[k] || 0, n);
  }
  const deployments = values.deployments ? readDeployments(readJson(values.deployments)) : null;
  const r = analyzeFoundry(input, { deployments, nearPct: percentFlag(values.near, '--near'), idlePct: percentFlag(values.idle, '--idle') });
  r.skipped = input.skipped;
  if (values.json) process.stdout.write(JSON.stringify(r, null, 2) + '\n');
  else {
    const pad = (v, n) => String(v ?? '–').padEnd(n);
    const u = v => (v === null || v === undefined ? '–' : `${v}%`);
    process.stdout.write([
      `Foundry provisioned throughput: ${r.verdict} (${r.counts.error} error, ${r.counts.warning} warning, ${r.counts.info} info) across ${r.deployments.length} deployment${r.deployments.length === 1 ? '' : 's'}; ${r.totals.throttled} 429s on provisioned deployments, ${r.totals.spilled} spilled requests`,
      '',
      `${pad('deployment', 28)}${pad('sku', 28)}${pad('PTUs', 6)}${pad('peak', 7)}${pad('p95', 7)}${pad('min@100', 9)}${pad('requests', 10)}${pad('429', 8)}${pad('spilled in', 11)}spills to`,
      ...r.deployments.map(d => `${pad(d.deployment, 28)}${pad(d.sku, 28)}${pad(d.ptus, 6)}${pad(u(d.utilization && d.utilization.peak), 7)}${pad(u(d.utilization && d.utilization.p95), 7)}${pad(d.utilization ? d.utilization.minutesAt100 : null, 9)}${pad(d.requests ? d.requests.total : null, 10)}${pad(d.requests ? d.requests.throttled : null, 8)}${pad(d.requests ? d.requests.spilledIn : null, 11)}${d.spilloverTo ?? '–'}`),
      ...(r.findings.length ? ['', ...r.findings.map(f => `${f.severity.padEnd(8)}${f.id}  ${f.deployment}: ${f.message}\n        → ${f.advice}`)] : []),
      ...(r.skipped.length ? ['', `Skipped ${r.skipped.length} series or rows: ${r.skipped.slice(0, 3).join('; ')}${r.skipped.length > 3 ? '; …' : ''}`] : []),
      '', r.scope,
    ].join('\n') + '\n');
  }
  if (values.fail && r.counts.error) process.exitCode = 3;
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') return process.stdout.write(bedrockHelp());
  if (command === 'aiperf-receipt') return aiperfCmd(args);
  if (command === 'retry-amplification') return retryExercise(args);
  if (command === 'bedrock-quota') return bedrockQuotaCmd(args);
  if (command === 'foundry-ptu') return foundryPtuCmd(args);
  if (command === 'demo') return demo(args);
  if (command === 'lint') return lintCmd(args);
  if (command === 'ttft-timeout') return ttftCmd(args);
  if (command === 'token-limits') return tokenLimitsCmd(args);
  if (command === 'cache-scope') return cacheScopeCmd(args);
  if (command === 'dynamo') return dynamoCmd(args);
  if (command !== 'diagnose' && command !== 'doctor') throw new Error(`unknown command: ${command}`);
  const { values } = parseArgs({ args, options: {
    input: { type: 'string' }, preset: { type: 'string' }, sites: { type: 'string' }, service: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return process.stdout.write(usage);
  if (!values.input) throw new Error('--input is required');
  const data = readJson(values.input);
  if (values.preset && values.preset !== 'litellm-v2') throw new Error('unknown import preset');
  if (command === 'doctor' || values.preset) {
    const options = {service: values.service, sites: values.sites ? readJson(values.sites) : {}};
    const batches = Array.isArray(data) ? data : Array.isArray(data?.otlp) ? data.otlp : [data];
    const {requests, checks, next} = importLiteLLM(batches, options);
    const paths = diagnosePaths(requests, data?.pathOptions);
    if (command === 'diagnose' || values.json) {
      process.stdout.write(JSON.stringify({schemaVersion: 1, paths, kv: null, fabric: null, fallback: null, preflight: {checks, next}}, null, 2) + '\n');
    } else {
      process.stdout.write(['Hybrid Path Doctor · LiteLLM v2', ...Object.entries(checks).map(([k,v]) => `${k}: ${v}`),
        ...paths.slice(0,10).map(r=>`${r.id}: ${r.attempts.map(a=>`${a.site ?? 'unmapped'} [${a.outcome}]`).join(' → ')}; diagnosis: ${r.diagnosis}`),
        ...next.map(item=>`Next: ${item}`)].join('\n') + '\n');
    }
    return;
  }
  if (values.sites || values.service) throw new Error('--sites and --service require LiteLLM import');
  const result = diagnoseEvidence(data);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
try { main(); } catch (e) {
  process.stderr.write(`hybrid ${['demo', 'lint', 'ttft-timeout', 'token-limits', 'cache-scope', 'dynamo', 'aiperf-receipt', 'retry-amplification'].includes(process.argv[2]) ? process.argv[2] : 'diagnose'}: ${e.message}\n`);
  process.exitCode = 1;
}
