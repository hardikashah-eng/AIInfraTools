// fleetops CLI: kernels (see ../fleetops.mjs for the entry point and dispatch)
import { profiles, kernelReport, compareProfiles } from '../../src/kernels.mjs';
import { J, OUT, say, fmt } from './common.mjs';

const ms = v => (Number.isFinite(v) ? `${v.toFixed(1)} ms` : '–');
const pc = v => (Number.isFinite(v) ? `${v.toFixed(0)}%` : '–');
const ctxLine = c => [c.nodes?.length ? `on ${c.gpus?.length ? c.gpus.join(', ') : c.nodes.join(', ')}` : 'node unknown (import with --node, or placements for the job)',
  c.clockMHz ? `clock ${Math.round(c.clockMHz)} MHz${c.fleetClockMHz ? ` (fleet ${Math.round(c.fleetClockMHz)})` : ''}` : null, c.throttled ? 'throttled' : null].filter(Boolean).join(', ');

// --top, checked before anything is read. It went straight into slice(0, top), so a value that is not a count gave a
// wrong list with exit 0: --top -3 dropped the last 3 ops of the list (furthest below roofline first), --top abc and
// --top 0 dropped every one (with no other finding: "every large op is near its roofline"), --top 2.5 kept 2 and a
// bare --top kept 1.
export function kernelsFlagError(o) {
  if (o.top === undefined) return null;
  if (o.top === true || !/^\d+$/.test(String(o.top)) || +o.top < 1) return `--top takes a whole number of ops, 1 or more (${o.top === true ? 'no value' : `got ${JSON.stringify(String(o.top))}`})`;
  return null;
}

// fleetops kernels [PROFILE] [--vs PROFILE] [--top 5]: a TraceLens profile with its fleet context, or two compared
export function kernelsCmd(store, profile, o) {
  const bad = kernelsFlagError(o);
  if (bad) { const msg = `fleetops kernels: ${bad}`; if (J) console.log(JSON.stringify({ error: msg })); else console.error(msg); process.exitCode = 2; return; }
  if (!profile) {
    const ps = profiles(store);
    if (J) { OUT.profiles = ps; return; }
    if (!ps.length) { say('no profiles in the store: fleetops data import tracelens REPORT.xlsx|CSV_DIR --job J [--node N --gpu G]'); return; }
    for (const p of ps) say(`${p.profile.padEnd(28)} ${fmt(p.t)}  ${p.job || '–'}  ${p.node ? `${p.node}${p.gpu != null ? '/' + p.gpu : ''}` : ''}`);
    return;
  }
  if (o.vs && o.vs !== true) {
    const r = compareProfiles(store, profile, o.vs);
    if (J) { OUT.compare = r; return; }
    say(`${profile} → ${o.vs}: ${ms(r.a.total)} → ${ms(r.b.total)} (${r.totalDelta >= 0 ? '+' : ''}${ms(r.totalDelta)})`);
    say(`  ${profile}: ${ctxLine(r.a.context)}\n  ${o.vs}: ${ctxLine(r.b.context)}`);
    say('\nGPU time:');
    for (const [k, d] of Object.entries(r.timeline)) if (k !== 'busy_time') say(`  ${k.padEnd(22)} ${ms(d.a).padStart(10)} → ${ms(d.b).padStart(10)}  ${d.ms >= 0 ? '+' : ''}${d.ms.toFixed(1)}`);
    say('\nBy kind of kernel:');
    for (const c of r.categories.slice(0, 8)) say(`  ${c.name.padEnd(22)} ${ms(c.a).padStart(10)} → ${ms(c.b).padStart(10)}  ${c.ratio ? `×${c.ratio.toFixed(2)}` : ''}`);
    say(r.causes.length ? '\nWhy:' : '\nNo cause stands out: the difference is spread thin.');
    for (const c of r.causes) say(`  ${c.kind.toUpperCase().padEnd(13)} ${ms(c.ms)}  ${c.what}\n                → ${c.do}`);
    return;
  }
  const r = kernelReport(store, profile, { top: o.top !== undefined ? +o.top : undefined });
  if (J) { OUT.kernels = r; return; }
  say(`${profile}: ${r.job || 'job unknown'}, ${fmt(r.t)}, ${ms(r.total)} of GPU time; ${ctxLine(r.context)}`);
  const share = k => r.timeline[k]?.pct;
  if (Object.keys(r.timeline).length) say(`  compute ${pc(share('computation_time'))}, exposed communication ${pc(share('exposed_comm_time'))}, exposed memcpy ${pc(share('exposed_memcpy_time'))}, idle ${pc(share('idle_time'))}`);
  if (r.categories.length) { say('\nWhere the time goes:'); for (const c of r.categories.slice(0, 6)) say(`  ${c.name.padEnd(22)} ${ms(c.timeMs).padStart(10)}  ${pc(c.pct)}`); }
  if (r.collectives.length) { say('\nCollectives:'); for (const c of r.collectives.slice(0, 4)) say(`  ${c.name.padEnd(22)} ${ms(c.timeMs).padStart(10)}  ${c.count ?? '?'}×${c.msgMB != null ? `, ${c.msgMB} MB` : ''}${c.group ? `  group ${c.group}` : ''}`); }
  say(r.findings.length ? '\nWhat to do, largest first:' : '\nNothing stands out: no roofline sheets, or every large op is near its roofline.');
  for (const f of r.findings) say(`  ${f.kind.toUpperCase().padEnd(13)} ${f.what}\n                → ${f.do}`);
}
