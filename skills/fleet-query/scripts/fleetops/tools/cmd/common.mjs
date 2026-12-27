// fleetops CLI: common (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import { toEpoch } from '../../src/adapters/time.mjs';
import { createRequire } from 'node:module';

export const FSIN = createRequire(import.meta.url)('../../../fleetscope/src/ingest.js');

export function args(argv) {
  const o = { _: [], where: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // --question takes the next argument whatever it starts with: a question is text, never a flag
    if (a === '--question' && argv[i + 1] !== undefined) { o.question = argv[++i]; continue; }
    if (a.startsWith('--')) { const k = a.slice(2), nx = argv[i + 1], v = nx === undefined || nx.startsWith('--') ? true : (i++, nx); if (k === 'where') o.where.push(v); else if (k === 'param' || k === 'cors-origin' || k === 'header') (o[k] = o[k] || []).push(v); else o[k] = v; }
    else o._.push(a);
  }
  return o;
}
export let J = false; export const OUT = {};
export function setJson(v) { J = v; }
export const say = (...a) => { if (!J) console.log(...a); };
export const read = f => fs.readFileSync(f, 'utf8');
export const time = v => (v == null || v === true ? undefined : toEpoch(/^\d{4}-\d{2}-\d{2}$/.test(v) ? v + 'T00:00:00Z' : v));
export const fmt = t => (Number.isFinite(t) ? new Date(t * 1000).toISOString().replace('.000', '') : '–');

export const pc = v => (v == null || !Number.isFinite(v) ? '–' : (v > 0 ? '+' : '') + Math.round(v * 100) + '%');
export const errs = rows => (rows || []).map(r => `${r.metric} ${pc(r.err)}`).join(', ');

// --header 'Name: value' (repeatable) for --prom/--loki. The name is an HTTP token (RFC 9110 §5.6.2); the value is
// everything after the first colon, trimmed, so 'Authorization: Bearer a:b' keeps its colons. Anything else is a
// usage error (exit 2) rather than a header sent under a wrong name.
export const usageError = msg => Object.assign(new Error(msg), { exitCode: 2 });
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
export const hdrs = o => Object.fromEntries([].concat(o.header || []).map(h => {
  if (h === true) throw usageError("--header needs a value: --header 'Name: value'");
  const s = String(h), i = s.indexOf(':'), name = i < 0 ? '' : s.slice(0, i).trim(), value = i < 0 ? '' : s.slice(i + 1).trim();
  if (i < 0) throw usageError(`--header ${JSON.stringify(s)} has no colon: write --header 'Name: value'`);
  if (!TOKEN.test(name)) throw usageError(`--header ${JSON.stringify(s)}: ${name ? `"${name}" is not a valid header name` : 'no header name before the colon'}`);
  if (/[\r\n\0]/.test(value)) throw usageError(`--header ${JSON.stringify(name)}: the value may not contain a line break or NUL`);
  return [name, value];
}));
export const lokiQueries = o => [].concat(o['loki-query'] || ['{job=~".*kernel.*|.*syslog.*"}', '{container=~".+"} |~ "NCCL WARN|Watchdog caught|CUDA error|OutOfMemoryError"']).filter(q => q !== true);
export const dur = v => { const m = String(v || '').match(/^(\d+(?:\.\d+)?)([smhd]?)$/); return m ? +m[1] * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] : undefined; };

export const money = v => '$' + Math.round(v).toLocaleString('en-US');
export const pctS = x => (x == null || !Number.isFinite(x) ? '–' : `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`);
