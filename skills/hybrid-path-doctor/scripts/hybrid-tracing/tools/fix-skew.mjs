#!/usr/bin/env node
// Estimates and removes clock skew from exported OTLP/JSON traces (a request, an array, or JSON lines such as the
// collector's file exporter writes). Prints a per-machine offset report.
//
//   node tools/fix-skew.mjs traces.jsonl… [-o fixed.jsonl] [--ref-site onprem] [--site-key site]
//                           [--known offsets.json] [--min-correction-ns 1000] [--dry-run] [--json]
//   node tools/fix-skew.mjs --demo [N]        # synthetic hybrid traces with known offsets
//
// Exit code: 0 corrected (or nothing to do), 1 causality violations remain, 2 usage error.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { readRequests, fix, knownOffsets } from '../src/skew.mjs';
import { generate } from '../src/synth.mjs';
import { readJson } from '../src/read-json.mjs';

const usage = 'Usage: fix-skew.mjs <traces.json|jsonl>… [-o out.jsonl] [--ref-site onprem] [--site-key site] [--known offsets.json]\n' +
  '                   [--min-correction-ns N] [--dry-run] [--json], or --demo [N]\n';
const die = msg => { process.stderr.write(msg.endsWith('\n') ? msg : msg + '\n'); process.exit(2); };
// node:util's parser: `--ref-site=neocloud` and `--ref-site neocloud` both work, an unknown flag is an error, and a
// boolean flag never takes the next argument (`--json a.jsonl b.jsonl` reads both files).
let opt, files;
try {
  ({ values: opt, positionals: files } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: {
    out: { type: 'string', short: 'o' }, 'ref-site': { type: 'string' }, 'site-key': { type: 'string' }, known: { type: 'string' },
    'min-correction-ns': { type: 'string' }, 'dry-run': { type: 'boolean' }, json: { type: 'boolean' }, demo: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  } }));
} catch (e) { die(`${e.message}\n${usage}`); }
if (opt.help) { process.stdout.write(usage); process.exit(0); }
const minCorrectionNs = opt['min-correction-ns'] == null ? 0 : Number(opt['min-correction-ns']);
if (!Number.isFinite(minCorrectionNs) || minCorrectionNs < 0) die(`--min-correction-ns must be a number of nanoseconds, 0 or more (got "${opt['min-correction-ns']}")`);
let requests, truth = null;
if (opt.demo) {
  // `--demo` alone is 400 synthetic requests; `--demo N` (the one positional) sets the count
  if (files.length > 1 || (files.length && !/^[1-9]\d*$/.test(files[0]))) die(`--demo takes no trace files, only an optional request count\n${usage}`);
  const g = generate({ requests: files.length ? +files[0] : 400 }); requests = [g.request]; truth = g.offsets;
} else {
  if (!files.length) die(usage);
  try { requests = files.flatMap(f => readRequests(readFileSync(f, 'utf8'))); } catch (e) { die(e.message); }
}
// An unreadable --known file, or an offset in it that is not a number, is a usage error (exit 2), not exit 1, which
// means violations remain.
let known = {};
if (opt.known) try { known = knownOffsets(readJson(opt.known), opt.known); } catch (e) { die(`--known: ${e.message}`); }
const { report } = fix(requests, {
  refSite: opt['ref-site'] || 'onprem', siteKey: opt['site-key'] || 'site', dryRun: !!opt['dry-run'], minCorrectionNs, known,
});
if (opt.out) writeFileSync(opt.out, requests.map(r => JSON.stringify(r)).join('\n') + '\n');
if (opt.json) { console.log(JSON.stringify(Object.assign({}, report, { edges: undefined }), null, 2)); }
else {
  const us = ns => ns == null ? '–' : (ns / 1000).toFixed(1);
  console.log(`${report.spans} spans, ${report.twoWaySamples} two-way and ${report.oneWaySamples} one-way cross-machine exchanges`);
  console.log(`Ordering violations: ${report.before.startBeforeParent + report.before.endAfterParent} before → ${report.after.startBeforeParent + report.after.endAfterParent} after (of ${report.before.checked} cross-machine pairs)`);
  console.log('');
  console.log(['machine', 'site', 'method', 'offset µs', '± µs', 'exchanges'].concat(truth ? ['true µs'] : []).map((h, i) => i < 3 ? h.padEnd(i === 0 ? 14 : 10) : h.padStart(11)).join(''));
  for (const r of report.rows) {
    console.log([r.domain.padEnd(14), (r.site || '').padEnd(10), r.method.padEnd(10), us(r.offsetNs).padStart(11), us(r.errNs).padStart(11), String(r.samples || 0).padStart(11)].concat(truth ? [us(truth[r.domain]).padStart(11)] : []).join(''));
  }
  if (report.rows.some(r => r.method === 'unanchored' || r.method === 'none')) console.log('\nMachines marked unanchored or none have no exchange that reaches the reference site and were left as recorded.');
  if (opt.out) console.log(`\nCorrected traces written to ${opt.out}.`);
}
process.exit(report.after.startBeforeParent + report.after.endAfterParent > 0 && !opt['dry-run'] ? 1 : 0);
