// fleetops CLI: tenant-report (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import path from 'node:path';
import { parseTenants, tenantsByNamespace, tenantReport, tenantMarkdown } from '../../src/tenant-report.mjs';
import { defaultTo } from './training.mjs';
import { J, OUT, say, read, time, fmt } from './common.mjs';

// The window flags, checked before anything is read. A value tenant-report could not read used to give a page on
// another window, or a failure that did not name the flag: --to junk, --from junk and a bare --to, --from, --days or
// --month were dropped, so the default 30 days to the newest data was reported with exit 0 (pages a tenant may be
// billed from); --days abc, 0 or -3 stopped on "the window is empty: --from must be before --to" (exit 1). Now each is
// a usage error, exit 2, naming the flag. The flags are checked whichever of them sets the window.
const got = (o, k) => (o[k] === true ? 'no value' : `got ${JSON.stringify(String(o[k]))}`);
const TIME = 'a time such as 2026-12-09T03:00:00Z, a date or epoch seconds';
export function tenantsFlagError(o) {
  if (o.month !== undefined) {
    const m = o.month === true ? null : String(o.month).match(/^(\d{4})-(\d{2})$/);
    if (!m || +m[2] < 1 || +m[2] > 12) return `--month takes YYYY-MM, such as 2026-11 (${got(o, 'month')})`;
  }
  if (o.days !== undefined && (o.days === true || !/^\d+(?:\.\d+)?$/.test(String(o.days)) || !(+o.days > 0))) return `--days takes a number of days above 0, such as 30 (${got(o, 'days')})`;
  for (const k of ['from', 'to']) if (o[k] !== undefined && (o[k] === true || time(o[k]) == null)) return `--${k} takes ${TIME} (${got(o, k)})`;
  return null;
}
const usage = msg => { const m = `fleetops tenant-report: ${msg}`; if (J) console.log(JSON.stringify({ error: m })); else console.error(m); process.exitCode = 2; };

// fleetops tenant-report [--tenants FILE] [--tenant NAME] [--month YYYY-MM | --from T --to T | --days 30] [--out DIR]
export function tenantReportCmd(store, o) {
  const bad = tenantsFlagError(o); if (bad) return usage(bad);
  const opt = k => (o[k] != null && o[k] !== true ? String(o[k]) : undefined);
  let from, to;
  if (opt('month')) {
    const m = opt('month').match(/^(\d{4})-(\d{2})$/);
    from = Date.UTC(+m[1], +m[2] - 1, 1) / 1000; to = Date.UTC(+m[1], +m[2], 1) / 1000;
  } else {
    to = time(opt('to')) ?? defaultTo(store);
    from = time(opt('from')) ?? to - (opt('days') ? +opt('days') : 30) * 86400;
  }
  // --from after --to (or after the newest data when --to is not given) leaves nothing to report on
  if (!(to > from)) return usage(`--from ${fmt(from)} is not before the window's end ${fmt(to)} (give --to, or an earlier --from)`);
  let tenants = opt('tenants') ? parseTenants(read(opt('tenants'))) : tenantsByNamespace(store, { from, to });
  if (opt('tenant')) tenants = tenants.filter(t => t.name === opt('tenant'));
  if (!tenants.length) throw new Error(opt('tenant') ? `no tenant ${opt('tenant')}` : 'no tenants: give --tenants FILE, or import placements that carry a namespace');
  const r = tenantReport(store, { from, to, now: Math.min(to, Math.floor(Date.now() / 1000)), tenants });
  if (opt('out')) {
    fs.mkdirSync(opt('out'), { recursive: true });
    const files = r.tenants.map(t => { const f = path.join(opt('out'), `${t.name.replace(/[^A-Za-z0-9._-]/g, '_')}.md`); fs.writeFileSync(f, tenantMarkdown(t, r.window)); return f; });
    if (J) OUT.wrote = files; else say(`wrote ${files.length} report(s) to ${opt('out')}`);
  }
  if (J) { OUT.tenantReport = r; return; }
  if (!opt('out')) process.stdout.write(r.tenants.map(t => tenantMarkdown(t, r.window)).join('\n---\n\n'));
}
