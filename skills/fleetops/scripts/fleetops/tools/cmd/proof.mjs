// fleetops CLI: proof (see ../fleetops.mjs for the entry point and dispatch). ClusterProof evidence bundles; no store.
import fs from 'node:fs';
import { addRecord, verifyBundle } from '../../src/clusterproof/evidence.mjs';
import { J, OUT, say, read, time } from './common.mjs';

const USAGE = 'fleetops proof add DIR --type T --cluster C [--node N] --tool NAME --verdict pass|fail|info [...] | proof verify DIR [--head HASH]';
const list = v => (v == null || v === true ? [] : String(v).split(',').map(x => x.trim()).filter(Boolean));
const opt = v => (v == null || v === true ? undefined : String(v));

// --measure busbw=391.2:GB/s,algbw=210.4:GB/s → { busbw: { value, unit } }
function measures(v) {
  const out = {};
  for (const m of list(v)) {
    const x = m.match(/^([^=]+)=(-?[\d.]+(?:e[-+]?\d+)?):(.+)$/i);
    if (!x) throw new Error(`--measure ${m}: write name=value:unit, e.g. busbw=391.2:GB/s`);
    out[x[1]] = { value: +x[2], unit: x[3] };
  }
  return out;
}

export function proofCmd(cmd, rest, o) {
  const dir = rest[0];
  if (!['add', 'verify'].includes(cmd) || !dir) throw new Error(USAGE);
  if (cmd === 'verify') {
    const r = verifyBundle(dir, { head: opt(o.head) });
    if (!r.ok) process.exitCode = 1;
    if (J) { OUT.proof = r; return; }
    for (const x of r.list) say(`  ${String(x.seq).padStart(4)} ${x.t} ${x.type.padEnd(12)} ${x.verdict.padEnd(4)} ${[x.node, x.device].filter(v => v != null && v !== '').join('/') || x.cluster}  ${[x.vendor, x.sku].filter(Boolean).join(' ')}  ${x.tool || ''}${x.measurements ? '  ' + Object.entries(x.measurements).map(([k, m]) => `${k} ${m.value} ${m.unit}`).join(', ') : ''}${x.artifacts.length ? `  [${x.artifacts.join(', ')}]` : ''}`);
    say(`${r.ok ? 'ok' : 'FAILED'}: ${r.records} record(s), ${r.nodes} node(s), ${r.artifacts} raw file(s)${r.vendors.length ? `, vendors ${r.vendors.join(', ')}` : ''}; head ${r.head || '–'}`);
    if (r.unreferenced) say(`note: ${r.unreferenced} file(s) in raw/ no record cites`);
    for (const p of r.problems) say(`  ✗ ${p.message}`);
    return;
  }
  const base = o.from && o.from !== true ? JSON.parse(read(o.from)) : {};
  const subject = Object.assign({}, base.subject);
  for (const k of ['cluster', 'node', 'device', 'vendor', 'sku']) if (opt(o[k]) !== undefined) subject[k] = opt(o[k]);
  if (o.nodes && o.nodes !== true) subject.nodes = list(o.nodes);
  const tool = Object.assign({}, base.tool);
  if (opt(o.tool) !== undefined) tool.name = opt(o.tool);
  if (opt(o['tool-version']) !== undefined) tool.version = opt(o['tool-version']);
  if (opt(o.command) !== undefined) tool.command = opt(o.command);
  const t = o.t && o.t !== true ? time(o.t) : base.t ? undefined : Date.now() / 1000;
  if (t !== undefined && !Number.isFinite(t)) throw new Error(`--t ${o.t}: an ISO time or epoch seconds`);
  const m = Object.assign({}, base.measurements, measures(o.measure));
  const body = Object.assign({}, base, {
    t: t !== undefined ? new Date(Math.floor(t) * 1000).toISOString().replace('.000Z', 'Z') : base.t,
    type: opt(o.type) ?? base.type, verdict: opt(o.verdict) ?? base.verdict, subject,
    tool: Object.keys(tool).length ? tool : undefined, measurements: Object.keys(m).length ? m : undefined, by: opt(o.by) ?? base.by,
  });
  for (const f of list(o.raw)) if (!fs.existsSync(f)) throw new Error(`--raw ${f}: no such file`);
  const e = addRecord(dir, JSON.parse(JSON.stringify(body)), list(o.raw));
  if (J) { OUT.proof = { kind: 'clusterproof.evidence-add', bundle: dir, seq: e.seq, hash: e.hash, record: e }; return; }
  say(`added record ${e.seq} (${e.type}, ${e.verdict}) to ${dir}; head ${e.hash}`);
}
