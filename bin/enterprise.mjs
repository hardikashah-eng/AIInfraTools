#!/usr/bin/env node
// Read-only enterprise reports. Existing ledger and GPU health tools remain authoritative.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { economics, compareEconomics } from '../gpu-ledger/src/enterprise-economics.mjs';
import { maintenance } from '../gpu-health/src/maintenance.mjs';
import { flakinessFromState, flakinessDigest } from '../gpu-health/src/flakiness.mjs';
import { loadConfig } from '../gpu-health/src/config.mjs';
import { samplesFromExporter, parsePrometheus } from '../gpu-health/src/ingest.mjs';

const help = 'aiinfra enterprise finops --input manifest.json [--baseline manifest.json --matched-cohort --slo-passed]\n' +
  'aiinfra enterprise maintenance --samples samples.jsonl [--nccl events.jsonl] --now EPOCH [--config config.json] [--state gpu-health-state]\n' +
  'aiinfra enterprise maintenance --snapshots manifest.json --now EPOCH [--nccl events.jsonl]\n' +
  'Both commands output JSON; --out FILE writes the report. No actions or cloud requests.';
const json = f => JSON.parse(fs.readFileSync(f, 'utf8'));
// --now is the report's end, in epoch seconds. parseArgs hands it over as a string, and Number() reads a string of
// only white space as 0 and also takes hex, binary, exponent and signed forms (ECMA-262, StringToNumber:
// tc39.es/ecma262/#sec-stringtonumber), so `--now ' '` gave a 1970 report (from -86400, to 0) with exit 0 and every
// sample left out. Only plain decimal seconds are taken now; anything else is an error before any file is read.
function epochSeconds(v) {
  if (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v)) return Number(v);
  throw new Error(`--now takes epoch seconds as plain digits, such as 1700086400; got ${JSON.stringify(v)}`);
}
const lines = f => fs.readFileSync(f, 'utf8').split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
function manifest(f) {
  const m = json(f), dir = path.dirname(path.resolve(f));
  for (const s of m.scopes || []) {
    for (const [field, ref] of [['gpu', 'gpuReport'], ['api', 'apiReport']]) {
      if (s[ref]) {
        if (s[field]) throw new Error('specify inline report or report file, not both');
        s[field] = json(path.resolve(dir, s[ref]));
      }
    }
  }
  return m;
}
function main() {
  const { values: o, positionals: p } = parseArgs({ allowPositionals: true, options: {
    help: { type: 'boolean' }, input: { type: 'string' }, baseline: { type: 'string' },
    'matched-cohort': { type: 'boolean' }, 'slo-passed': { type: 'boolean' },
    samples: { type: 'string' }, snapshots: { type: 'string' }, nccl: { type: 'string' },
    now: { type: 'string' }, state: { type: 'string' }, 'health-config': { type: 'string' }, config: { type: 'string' }, out: { type: 'string' }
  } });
  if (o.help || !p.length) { console.log(help); return; }
  if (p.length !== 1) throw new Error(help);
  let report;
  if (p[0] === 'finops') {
    if (!o.input) throw new Error('--input required');
    report = economics(manifest(o.input));
    if (o.baseline) report.comparison = compareEconomics(economics(manifest(o.baseline)), report,
      { matchedCohort: o['matched-cohort'] === true, sloPassed: o['slo-passed'] === true });
  } else if (p[0] === 'maintenance') {
    if (!!o.samples === !!o.snapshots || !o.now) throw new Error('one of --samples or --snapshots and explicit --now required');
    const now = epochSeconds(o.now);
    let samples;
    if (o.samples) samples = lines(o.samples);
    else {
      const dir = path.dirname(path.resolve(o.snapshots)), m = json(o.snapshots);
      samples = m.flatMap(x => {
        if (!Number.isFinite(x.t) || !x.file || !x.site || !x.node) throw new Error('snapshot requires t, file, site, node');
        const raw = fs.readFileSync(path.resolve(dir, x.file), 'utf8');
        const series = parsePrometheus(raw);
        if (series.some(s => s.labels.GPU_I_ID != null || s.labels.GPU_I_PROFILE != null)) throw new Error('MIG exporter snapshots require normalized physical-device samples');
        const records = samplesFromExporter(raw, x);
        const bySlot = new Map();
        for (const s of series) {
          if (!s.name.startsWith('DCGM_FI_')) continue;
          const l = s.labels, slot = l.gpu ?? l.device;
          if (slot == null) continue;
          const node = String(l.Hostname || l.hostname || l.instance || x.node).replace(/:\d+$/, '');
          const k = JSON.stringify([node, String(slot)]);
          if (!bySlot.has(k)) bySlot.set(k, { uuids: new Set(), free: new Set() });
          const entry = bySlot.get(k);
          if (l.UUID || l.uuid) entry.uuids.add(l.UUID || l.uuid);
          if (s.name === 'DCGM_FI_DEV_FB_FREE' && Number.isFinite(s.value) && s.value >= 0 && s.value <= 1e8) entry.free.add(s.value / 1024);
        }
        for (const r of records) {
          const e = bySlot.get(JSON.stringify([r.node, r.gpu]));
          if (!e) continue;
          if (e.uuids.size > 1) throw new Error('ambiguous UUID for GPU slot in snapshot');
          if (e.uuids.size === 1) r.uuid = [...e.uuids][0];
          if (r.memTotalGB == null && e.free.size === 1 && Number.isFinite(r.memUsedGB)) r.memTotalGB = r.memUsedGB + [...e.free][0];
        }
        return records;
      });
    }
    report = maintenance(samples, o.nccl ? lines(o.nccl) : [], { ...(o.config ? json(o.config) : {}), now });
    if (o.state) {
      if (!fs.existsSync(path.join(o.state, 'analysis.json')) && !fs.existsSync(path.join(o.state, 'events.jsonl'))) throw new Error('GPU Health state has no analysis or event history');
      report.lifecycleFlakiness = flakinessDigest(flakinessFromState(o.state,
        loadConfig(o['health-config'] ? json(o['health-config']) : {}), { now }));
      report.lifecycleNote = 'Separate lifecycle evidence uses existing GPU Health node/slot identity; do not automatically join replacement hardware or duplicate site names.';
    }
  } else throw new Error(help);
  const out = JSON.stringify(report, null, 2) + '\n';
  if (o.out) fs.writeFileSync(o.out, out, { mode: 0o600, flag: 'wx' });
  else process.stdout.write(out);
}
try { main(); } catch (e) { console.error('enterprise: ' + e.message); process.exitCode = 1; }
