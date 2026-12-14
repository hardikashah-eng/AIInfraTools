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
import { parseRecords, parseYaml } from '../../inference-ops/src/cli.mjs';

const usage = 'Usage:\n  aiinfra hybrid demo [--json]\n  aiinfra hybrid aiperf-receipt --arrivals FILE --input PROFILE_JSONL --slo-ms MS [--run-manifest FILE] [--json]\n  aiinfra hybrid retry-amplification [--json]\n  aiinfra hybrid diagnose --input FILE [--json] [--preset litellm-v2] [--sites FILE] [--service NAME]\n  aiinfra hybrid doctor --input OTLP_JSON [--sites FILE] [--service NAME] [--json]\n  aiinfra hybrid lint --input OTLP_JSON [--rules FILE.json] [--allow-content] [--fail] [--strict] [--json]\n  aiinfra hybrid ttft-timeout --input FILE [--sites FILE] [--service NAME] [--config LITELLM_YAML] [--timeout S | --sweep S,S,…]\n      [--max-cut PCT] [--min-samples N] [--patch-out FILE] [--fail] [--json]\n  aiinfra hybrid token-limits --input FILE [--config LITELLM_YAML] [--itpm N] [--otpm N] [--max-output N] [--reserve-fraction F]\n      [--window S] [--max-reject PCT] [--headroom PCT] [--min-samples N] [--patch-out FILE] [--fail] [--json]\n\nAnalyze local hybrid inference evidence. No network access or infrastructure changes.\n';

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
  const rules = values.rules ? JSON.parse(fs.readFileSync(values.rules, 'utf8')) : {};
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
  const raw = fs.readFileSync(values.input, 'utf8');
  let data = null;
  try { data = JSON.parse(raw); } catch { data = null; }
  const otlp = d => d && typeof d === 'object' && (Array.isArray(d.resourceSpans) || Array.isArray(d.otlp) || (Array.isArray(d) && d.length > 0 && d.every(x => x && Array.isArray(x.resourceSpans))));
  const sites = values.sites ? JSON.parse(fs.readFileSync(values.sites, 'utf8')) : {};
  let requests, source;
  if (otlp(data)) {
    const batches = Array.isArray(data) ? data : Array.isArray(data.otlp) ? data.otlp : [data];
    requests = requestsFromLiteLLM(importLiteLLM(batches, { service: values.service, sites })); source = 'litellm-otlp';
  } else {
    if (values.service) throw new Error('--service applies to a LiteLLM OTLP export');
    const rows = data && !Array.isArray(data) && Array.isArray(data.attempts) ? data.attempts : parseRecords(raw, values.input);
    requests = requestsFromRecords(rows); source = 'records';
  }
  const config = values.config ? readConfig(/\.json$/i.test(values.config) ? JSON.parse(fs.readFileSync(values.config, 'utf8')) : parseYaml(fs.readFileSync(values.config, 'utf8')), { sites }) : null;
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
  const config = values.config ? readLimitsConfig(/\.json$/i.test(values.config) ? JSON.parse(fs.readFileSync(values.config, 'utf8')) : parseYaml(fs.readFileSync(values.config, 'utf8'))) : null;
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

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') return process.stdout.write(usage);
  if (command === 'aiperf-receipt') return aiperfCmd(args);
  if (command === 'retry-amplification') return retryExercise(args);
  if (command === 'demo') return demo(args);
  if (command === 'lint') return lintCmd(args);
  if (command === 'ttft-timeout') return ttftCmd(args);
  if (command === 'token-limits') return tokenLimitsCmd(args);
  if (command !== 'diagnose' && command !== 'doctor') throw new Error(`unknown command: ${command}`);
  const { values } = parseArgs({ args, options: {
    input: { type: 'string' }, preset: { type: 'string' }, sites: { type: 'string' }, service: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return process.stdout.write(usage);
  if (!values.input) throw new Error('--input is required');
  const data = JSON.parse(fs.readFileSync(values.input, 'utf8'));
  if (values.preset && values.preset !== 'litellm-v2') throw new Error('unknown import preset');
  if (command === 'doctor' || values.preset) {
    const options = {service: values.service, sites: values.sites ? JSON.parse(fs.readFileSync(values.sites, 'utf8')) : {}};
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
  process.stderr.write(`hybrid ${['demo', 'lint', 'ttft-timeout', 'token-limits', 'aiperf-receipt', 'retry-amplification'].includes(process.argv[2]) ? process.argv[2] : 'diagnose'}: ${e.message}\n`);
  process.exitCode = 1;
}
