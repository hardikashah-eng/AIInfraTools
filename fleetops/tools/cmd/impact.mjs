// fleetops CLI: impact (see ../fleetops.mjs for the entry point and dispatch)
import { impact } from '../../src/impact.mjs';
import { counters } from '../../src/fabric-impact.mjs';
import { J, OUT, say, time, fmt, dur } from './common.mjs';

// --at and --lookback, checked before anything is read. A value that is not a time or a duration used to give a
// wrong verdict with exit 0: --lookback 2days or 48hours (not a duration dur() reads), -2d or a bare --lookback fell
// back to the default 24 h without a word, so a hard Xid 40 h before was left out and the GPU read NO-EVIDENCE where
// --lookback 2d says DRAIN; --lookback 0 gave an empty evidence window (NO-EVIDENCE whatever the store holds); and
// --at junk or a bare --at answered for the newest record in the store instead. Now each is a usage error, exit 2.
export function impactFlagError(o) {
  const got = k => (o[k] === true ? 'no value' : `got ${JSON.stringify(String(o[k]))}`);
  if (o.at !== undefined && (o.at === true || time(o.at) == null)) return `--at takes a time such as 2026-12-09T03:00:00Z, a date or epoch seconds (${got('at')})`;
  if (o.lookback !== undefined && (o.lookback === true || !(dur(o.lookback) > 0))) return `--lookback takes a duration above 0 such as 90s, 30m, 6h or 2d (${got('lookback')})`;
  return null;
}

// fleetops impact TARGET: the blast radius of a GPU (UUID or node/index), node, pod, job or pool, with evidence and one action
export function impactCmd(store, target, o) {
  const bad = impactFlagError(o);
  if (bad) { const msg = `fleetops impact: ${bad}`; if (J) console.log(JSON.stringify({ error: msg })); else console.error(msg); process.exitCode = 2; return; }
  if (!target) throw new Error('fleetops impact GPU-UUID|MIG-UUID|NODE/INDEX|NODE|pod:NAME|job:NAME|pool:NAME [--at T] [--lookback 24h] [--json]');
  const r = impact(store, target, { at: time(o.at), lookbackS: o.lookback !== undefined ? dur(o.lookback) : undefined });
  if (J) { OUT.impact = r; return; }
  say(`${target} at ${fmt(r.at)}: ${r.resolved ? `${r.kind}; ${r.gpus.length} GPU(s) on ${r.nodes.join(', ') || '–'}` : 'not found in the store'}`);
  for (const g of r.gpus.filter(x => x.uuid)) say(`  ${g.key}  ${g.uuid}`);
  if (r.workloads.length) {
    say('\nRuns there:');
    for (const w of r.workloads) say(`  ${w.namespace ? w.namespace + '/' : ''}${w.pod || w.job}  job ${w.job}${w.pool ? `  pool ${w.pool}` : ''}${w.class ? `  ${w.class}` : ''}${w.deviceUnknown ? '  (on the node; which GPUs is not known)' : `  ${w.gpus.join(' ')}`}`);
  }
  for (const p of r.pools) {
    say(`\nPool ${p.pool}: ${p.affected} of ${p.replicas} replica(s) affected, ${p.remaining} left`);
    for (const b of p.bands || []) say(`  priority ${b.priority}: ${b.arrivals} requests in the last window${b.shed ? `, ${b.shed} shed` : ''}${b.tenants ? `; tenants ${b.tenants.join(', ')}` : ''}`);
  }
  if (r.fabric && r.fabric.length) {
    say('\nNetwork links:');
    for (const l of r.fabric) say(`  ${l.node.padEnd(12)} ${l.link.padEnd(18)} ${l.kind}${Object.keys(l.errors).length ? `  ${counters(l.errors)}` : ''}${Object.keys(l.congestion).length ? `  congestion: ${counters(l.congestion)}` : ''}`);
  }
  if (r.evidence.length) {
    say('\nEvidence (newest first):');
    for (const e of r.evidence.slice(0, 12)) say(`  ${fmt(e.t)}  ${e.severity.padEnd(4)}  ${e.node}${e.gpu != null ? '/' + e.gpu : ''}  ${e.what} ${e.code}${e.msg ? `  ${String(e.msg).slice(0, 80)}` : ''}`);
    if (r.evidence.length > 12) say(`  … ${r.evidence.length - 12} more (--json)`);
  }
  say(`\n${r.action.verdict.toUpperCase()}: ${r.action.do}${r.action.why ? `\n  why: ${r.action.why}` : ''}`);
}
