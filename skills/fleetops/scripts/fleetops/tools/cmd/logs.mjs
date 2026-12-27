// fleetops CLI: logs (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import path from 'node:path';
import { logView, storyOf } from '../../src/logview.mjs';
import { MemStore } from '../../src/memstore.mjs';
import { importSource } from './data.mjs';
import { J, OUT, say, time, fmt, dur } from './common.mjs';
import { logsPage } from '../../src/logview-page.mjs';

const C = { hard: '\x1b[31m', soft: '\x1b[33m', info: '\x1b[2m', reset: '\x1b[0m' };
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const ident = e => [e.node, e.gpu != null ? `GPU ${e.gpu}` : null, e.uuid ? e.uuid.slice(0, 12) + '…' : null].filter(Boolean).join(' ');

// Raw files of any supported kind, recognized by content, into a throwaway store (nothing is written anywhere).
// Files that don't name their host (nvidia-smi -q, a job log without host prefixes) take the node from their file name
// when it contains a node the other files mention, or the only node they mention; inventory goes first, so PCI
// addresses and UUIDs in the logs resolve to GPU indexes.
export function filesStore(files, o = {}) {
  const scratch = new MemStore(), base = f => path.basename(f).replace(/\.(txt|log|out|json|jsonl)$/i, '');
  for (const f of files) { try { importSource(scratch, 'auto', [f], { ...o, node: undefined }); } catch { /* reported in the real pass */ } }
  const named = new Set(files.map(base));
  const nodes = new Set([...scratch.query('log', {}), ...scratch.query('placement', {}), ...scratch.query('inventory', { where: r => r.source !== 'nvidia-smi' && r.source !== 'amd-smi' })].map(r => r.node).filter(n => n && !named.has(n)));
  const hint = f => { if (o.node && o.node !== true) return o.node; const b = base(f); const hit = [...nodes].filter(n => b.includes(n)).sort((x, y) => y.length - x.length)[0]; return hit || (nodes.size === 1 ? [...nodes][0] : undefined); };
  const st = new MemStore(), order = f => (/nvidia.smi|amd.smi|dra|pods|nodes|inventory/i.test(f) ? 0 : 1);
  for (const f of [...files].sort((a, b) => order(a) - order(b))) {
    let by;
    try { by = importSource(st, 'auto', [f], { ...o, node: hint(f) }); } catch (e) { console.error(`note: ${f}: ${e.message}`); continue; }
    for (const e of by.unrecognized?.errors || []) console.error(`note: ${e}`);
  }
  return st;
}

// The window and --limit flags, checked before anything is read. A value that is not a time, a duration or a count
// used to give a wrong view with exit 0: --from/--to/--since/--window junk widened the window to every event,
// --around junk moved it to 1970 ("nothing in the window"), and --limit -3 dropped the 3 oldest events (the first
// hard event of the story among them) instead of keeping the newest. Now each is a usage error, exit 2.
export function logsFlagError(o) {
  const got = k => (o[k] === true ? 'no value' : `got ${JSON.stringify(String(o[k]))}`);
  for (const k of ['from', 'to', 'around']) if (o[k] !== undefined && (o[k] === true || time(o[k]) == null)) return `--${k} takes a time such as 2026-12-09T03:00:00Z, a date or epoch seconds (${got(k)})`;
  for (const k of ['window', 'since']) if (o[k] !== undefined && (o[k] === true || dur(o[k]) === undefined)) return `--${k} takes a duration such as 90s, 30m, 6h or 2d (${got(k)})`;
  if (o.limit !== undefined && (o.limit === true || !/^\d+$/.test(String(o.limit)) || +o.limit < 1)) return `--limit takes a whole number of events, 1 or more (${got('limit')})`;
  return null;
}

// fleetops logs [TARGET] [--files F…] [--from T --to T | --around T --window 30m | --since 24h] [--severity hard|soft|all] [--source S] [--limit N] [--html FILE]
export function logsCmd(store, args, o) {
  const bad = logsFlagError(o);
  if (bad) { const msg = `fleetops logs: ${bad}`; if (J) console.log(JSON.stringify({ error: msg })); else console.error(msg); process.exitCode = 2; return; }
  let st = store;
  // positionals: files (with --files) and at most one TARGET (anything that is not an existing file), or --target
  const files = o.files ? [...(o.files !== true ? [o.files] : []), ...args.filter(a => fs.existsSync(a))] : [];
  const target = o.target && o.target !== true ? o.target : args.find(a => !files.includes(a));
  if (o.files) {
    if (!files.length) throw new Error('--files needs at least one readable file');
    // raw files of any supported kind, recognized by content, into a throwaway store: nothing written anywhere
    st = filesStore(files, o);
  }
  let from = time(o.from), to = time(o.to);
  if (o.around !== undefined) { const c = time(o.around), w = o.window !== undefined ? dur(o.window) : 1800; from = c - w; to = c + w; }
  if (to == null) to = Math.floor(Date.now() / 1000) + 86400 * 365;
  if (from == null) from = o.since !== undefined ? to - dur(o.since) : -Infinity;
  const sev = o.severity === 'all' ? 'ignore' : o.severity && o.severity !== true ? o.severity : 'soft';
  let ev = logView(st, { from, to, severity: sev, target: target || undefined });
  if (o.source && o.source !== true) { const want = String(o.source).split(','); ev = ev.filter(e => want.some(w => e.source.includes(w) || e.kind === w)); }
  if (o.limit !== undefined) ev = ev.slice(-+o.limit);
  const story = storyOf(ev);
  if (o.html && o.html !== true) { fs.writeFileSync(o.html, logsPage(ev, { target, story })); say(`wrote ${o.html}: ${ev.length} event(s)`); return; }
  if (J) { OUT.logs = { target: target || null, story, events: ev }; return; }
  if (!ev.length) { say(target ? `nothing for ${target} in the window` : 'nothing in the window (import logs first, or pass --files)'); return; }
  if (story) {
    const f = story.first;
    say(`${story.hardCount} hard event(s) from ${story.sources.join(', ')}. First: ${fmt(f.t)} ${f.code} on ${ident(f) || f.target || '?'}${f.who ? ` (held by ${f.who.map(w => w.pod || w.job).join(', ')})` : ''}.`);
    if (story.victims.length) say(`Workloads on the affected GPUs from then: ${story.victims.join(', ')}.`);
    say('');
  }
  for (const e of ev) {
    const s = (e.severity || 'info').padEnd(4), line = `${fmt(e.t)}  ${s}  ${e.source.padEnd(18).slice(0, 18)} ${(ident(e) || e.target || e.job || '').padEnd(34).slice(0, 34)} ${e.code}${e.msg ? `  ${String(e.msg).slice(0, 110)}` : ''}${e.who ? `  [${e.who.map(w => w.pod || w.job).join(', ')}]` : ''}${e.resolvedBy === 'pci' ? '  (GPU from PCI address)' : e.resolvedBy === 'uuid' ? '  (GPU from UUID)' : ''}`;
    console.log(color ? `${C[e.severity] || ''}${line}${C.reset}` : line);
  }
}
