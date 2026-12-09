// fleetops CLI: evidence (see ../fleetops.mjs for the entry point and dispatch)
import { evidenceGraph, slowestTrace } from '../../src/evidence.mjs';
import { J, OUT, say, time, fmt } from './common.mjs';

const s3 = v => (Number.isFinite(v) ? `${v.toFixed(3)} s` : '–');
const q = s => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// Graphviz DOT of the evidence graph, one shape per layer
export function toDot(g) {
  const shape = { request: 'doubleoctagon', agent: 'box', tool: 'box', llm: 'box', stage: 'box', span: 'box', pool: 'ellipse', replica: 'ellipse', node: 'box3d', gpu: 'component', load: 'note', 'kernel-profile': 'tab', 'hardware-event': 'octagon', change: 'cds' };
  const lines = ['digraph evidence {', '  rankdir=LR; node [fontsize=10];'];
  for (const n of g.nodes) lines.push(`  ${q(n.id)} [label=${q(`${n.type}: ${n.label}${Number.isFinite(n.durS) ? ` (${n.durS.toFixed(3)} s)` : ''}`)}, shape=${shape[n.type] || 'box'}${n.type === 'hardware-event' && n.severity === 'hard' ? ', color=red' : ''}];`);
  for (const e of g.edges) lines.push(`  ${q(e.from)} -> ${q(e.to)} [label=${q(e.rel)}];`);
  return lines.concat('}').join('\n');
}

// fleetops evidence TRACE_ID | --slowest [--service S] [--from T --to T] [--dot]
export function evidenceCmd(store, traceId, o) {
  let id = traceId;
  if (!id && o.slowest) {
    id = slowestTrace(store, { from: time(o.from), to: time(o.to), service: o.service && o.service !== true ? o.service : undefined });
    if (!id) throw new Error('no root spans in the window');
  }
  if (!id) throw new Error('fleetops evidence TRACE_ID | --slowest [--service S] [--from T --to T] [--dot] [--json]');
  const r = evidenceGraph(store, id);
  if (J) { OUT.evidence = r; return; }
  if (o.dot) { console.log(toDot(r.graph)); return; }
  say(`trace ${id}: ${r.name}, ${s3(r.durS)} at ${fmt(r.t)}; ${r.graph.nodes.length} nodes, ${r.graph.edges.length} edges`);
  say(`  self time: ${Object.entries(r.selfByKind).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${s3(v)}`).join(', ')}`);
  say('\nCritical path:');
  for (const p of r.path) say(`  ${p.kind.padEnd(6)} ${p.name.padEnd(32)} ${s3(p.durS).padStart(10)}  self ${s3(p.selfS)}`);
  for (const c of r.calls) {
    say(`\nLLM call ${c.name} (${s3(c.durS)}): ${c.pool ? `pool ${c.pool}, ` : ''}${c.replica ? `replica ${c.replica}, ` : ''}${c.node ? `node ${c.node}` : 'node unknown'}${c.gpus?.length ? ` GPUs ${c.gpus.join(' ')}` : ''}`);
    const st = [['queue', c.queueS], ['prefill', c.prefillS], ['decode', c.decodeS]].filter(([, v]) => v != null);
    if (st.length) say(`  ${st.map(([k, v]) => `${k} ${s3(v)}`).join(', ')}`);
    if (c.load) say(`  pool load: ${[c.load.queued != null ? `${c.load.queued} queued` : null, c.load.kvUsage != null ? `KV ${Math.round(c.load.kvUsage * 100)}%` : null, c.load.ttftP99 != null ? `TTFT p99 ${c.load.ttftP99} s` : null].filter(Boolean).join(', ')}`);
    if (c.hw) say(`  GPUs: ${[c.hw.util != null ? `util ${Math.round(c.hw.util * 100)}%` : null, c.hw.clockMHz ? `clock ${Math.round(c.hw.clockMHz)} MHz${c.hw.fleetClockMHz ? ` (fleet ${Math.round(c.hw.fleetClockMHz)})` : ''}` : null, c.hw.throttled ? 'throttled' : null, c.hw.faults?.length ? `faults ${c.hw.faults.join(',')}` : null].filter(Boolean).join(', ')}`);
    for (const e of c.events || []) say(`  ${fmt(e.t)}  ${e.severity.padEnd(4)}  ${e.what} ${e.code}`);
  }
  say(r.findings.length ? '\nFindings, largest first:' : '\nNothing in the other layers points at this request: the time is in the spans above.');
  for (const f of r.findings) say(`  ${f.kind.toUpperCase().padEnd(9)} ${f.what}\n            → ${f.do}`);
}
