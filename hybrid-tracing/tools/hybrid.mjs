#!/usr/bin/env node
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { diagnosePaths, requestsFromPathOtlp } from '../src/path-diagnose.mjs';
import { analyzeKv } from '../src/path-kv.mjs';
import { analyzeKvCurves } from '../src/path-kv-curves.mjs';
import { analyzeFabric } from '../src/path-fabric.mjs';
import { analyzeFallback } from '../src/path-fallback.mjs';

const usage = 'Usage:\n  aiinfra hybrid diagnose --input FILE [--json]\n\nAnalyze local hybrid inference evidence. No network access or infrastructure changes.\n';

function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === '-h') return process.stdout.write(usage);
  if (command !== 'diagnose') throw new Error(`unknown command: ${command}`);
  const { values } = parseArgs({ args, options: {
    input: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) return process.stdout.write(usage);
  if (!values.input) throw new Error('--input is required');
  const data = JSON.parse(fs.readFileSync(values.input, 'utf8'));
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
