#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { diagnosePaths, requestsFromPathOtlp } from '../src/path-diagnose.mjs';
import { importLiteLLM } from '../src/path-litellm.mjs';
import { analyzeKv } from '../src/path-kv.mjs';
import { analyzeKvCurves } from '../src/path-kv-curves.mjs';
import { analyzeFabric } from '../src/path-fabric.mjs';
import { analyzeFallback } from '../src/path-fallback.mjs';
import { lintText } from '../src/lint.mjs';

const usage = 'Usage:\n  aiinfra hybrid demo [--json]\n  aiinfra hybrid diagnose --input FILE [--json] [--preset litellm-v2] [--sites FILE] [--service NAME]\n  aiinfra hybrid doctor --input OTLP_JSON [--sites FILE] [--service NAME] [--json]\n  aiinfra hybrid lint --input OTLP_JSON [--rules FILE.json] [--allow-content] [--fail] [--strict] [--json]\n\nAnalyze local hybrid inference evidence. No network access or infrastructure changes.\n';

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

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') return process.stdout.write(usage);
  if (command === 'demo') return demo(args);
  if (command === 'lint') return lintCmd(args);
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
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('input must be an object');
  if (data.requests !== undefined && data.otlp !== undefined) throw new Error('provide requests or otlp, not both');
  if (data.schemaVersion !== undefined && data.schemaVersion !== 1) throw new Error('unsupported input schemaVersion');
  const requests = data.requests ?? (data.otlp === undefined ? [] : requestsFromPathOtlp(data.otlp));
  const result = {
    schemaVersion: 1,
    paths: diagnosePaths(requests, data.pathOptions),
    kv: data.kv ? analyzeKv(data.kv.samples, data.kv.options) : null,
    fabric: data.fabric ? analyzeFabric(data.fabric, data.fabric.options) : null,
    fallback: data.fallback ? analyzeFallback(data.fallback, data.fallback.options) : null,
  };
  if (data.kvCurve !== undefined) result.kvCurve = analyzeKvCurves(data.kvCurve.samples, data.kvCurve.options);
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
try { main(); } catch (e) {
  process.stderr.write(`hybrid ${['demo', 'lint'].includes(process.argv[2]) ? process.argv[2] : 'diagnose'}: ${e.message}\n`);
  process.exitCode = 1;
}
