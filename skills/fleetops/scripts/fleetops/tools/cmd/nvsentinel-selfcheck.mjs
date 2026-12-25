// fleetops CLI: nvsentinel-selfcheck (see ../fleetops.mjs for the entry point and dispatch)
import path from 'node:path';
import { parseExposition, selfcheck, DEFAULTS } from '../../src/nvsentinel-selfcheck.mjs';
import { J, OUT, say, read, time, fmt, dur, usageError } from './common.mjs';

const USAGE = 'fleetops nvsentinel-selfcheck SCRAPE... [--before SCRAPE[,SCRAPE…]] [--at T] [--lag 15m] [--stall 10m] [--fail] [--json]   (Prometheus text from the NVSentinel components\' /metrics)';

const load = f => { let t; try { t = read(f); } catch (e) { throw new Error(`${f}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); } return parseExposition(t, path.basename(f)); };
const seconds = (o, k, def) => {
  if (o[k] === undefined) return def;
  const v = o[k] === true ? undefined : dur(o[k]);
  if (!(v > 0)) throw usageError(`--${k} takes a duration such as 900, 15m or 1h (got ${o[k] === true ? 'nothing' : o[k]})`);
  return v;
};

// fleetops nvsentinel-selfcheck SCRAPE…: whether NVSentinel's own pipeline, from detection to action, loses events
export function nvsentinelSelfcheckCmd(files, o) {
  if (!files.length) throw usageError(USAGE);
  if (o.before === true) throw usageError('--before takes the earlier scrape(s), comma-separated, with the same file names');
  const at = o.at === undefined ? undefined : time(o.at);
  if (o.at !== undefined && !Number.isFinite(at)) throw usageError(`--at takes a time such as 2026-12-24T12:00:00Z or epoch seconds (got ${o.at === true ? 'nothing' : o.at})`);
  const after = files.flatMap(load);
  if (!after.length) throw new Error(`no Prometheus samples in ${files.join(', ')}: ${USAGE}`);
  const before = o.before === undefined ? null : String(o.before).split(',').filter(Boolean).flatMap(load);
  const r = selfcheck({ after, before }, { at, lagS: seconds(o, 'lag', DEFAULTS.lagS), stallS: seconds(o, 'stall', DEFAULTS.stallS) });
  if (o.fail && (r.counts.critical || r.counts.high)) process.exitCode = 3;
  if (J) { OUT.nvsentinelSelfcheck = r; return; }
  say(`NVSentinel self-check at ${fmt(r.at)}: ${r.verdict} (${r.counts.critical} critical, ${r.counts.high} high, ${r.counts.warning} warning, ${r.counts.note} note), counters ${r.window === 'before-after' ? 'over the window between the scrapes' : 'since each process started'}`);
  for (const s of r.stages) say(`  ${s.stage.padEnd(7)} ${s.status.padEnd(12)} ${s.what}${s.findings ? ` (${s.findings} finding${s.findings === 1 ? '' : 's'})` : ''}`);
  if (r.breakerUtilization !== null) say(`  fault-quarantine breaker utilization: ${Math.round(r.breakerUtilization * 1000) / 10}% of GPU nodes cordoned in its window`);
  say(r.findings.length ? '' : '\nno findings');
  for (const x of r.findings) say(`${x.severity.toUpperCase().padEnd(8)} ${x.stage}/${x.id} ${x.component}: ${x.message}\n         → ${x.action}\n         ${x.evidence}`);
  say(`\n${r.scope}`);
}
