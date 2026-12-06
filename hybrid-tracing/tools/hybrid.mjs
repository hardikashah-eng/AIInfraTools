#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { diagnosePaths, requestsFromPathOtlp } from '../src/path-diagnose.mjs';
import { importLiteLLM } from '../src/path-litellm.mjs';
import { analyzeKv } from '../src/path-kv.mjs';
import { analyzeKvCurves } from '../src/path-kv-curves.mjs';
import { analyzeFabric } from '../src/path-fabric.mjs';
import { analyzeFallback } from '../src/path-fallback.mjs';

const usage = 'Usage:\n  aiinfra hybrid diagnose --input FILE [--json] [--preset litellm-v2] [--sites FILE] [--service NAME]\n  aiinfra hybrid doctor --input OTLP_JSON [--sites FILE] [--service NAME] [--json]\n\nAnalyze local hybrid inference evidence. No network access or infrastructure changes.\n';

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') return process.stdout.write(usage);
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
  process.stderr.write(`hybrid diagnose: ${e.message}\n`);
  process.exitCode = 1;
}
