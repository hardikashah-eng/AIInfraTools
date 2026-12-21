// fleetops CLI: tenant-report (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import path from 'node:path';
import { parseTenants, tenantsByNamespace, tenantReport, tenantMarkdown } from '../../src/tenant-report.mjs';
import { defaultTo } from './training.mjs';
import { J, OUT, say, read, time } from './common.mjs';

// fleetops tenant-report [--tenants FILE] [--tenant NAME] [--month YYYY-MM | --from T --to T | --days 30] [--out DIR]
export function tenantReportCmd(store, o) {
  const opt = k => (o[k] != null && o[k] !== true ? String(o[k]) : undefined);
  let from, to;
  if (opt('month')) {
    const m = opt('month').match(/^(\d{4})-(\d{2})$/);
    if (!m || +m[2] < 1 || +m[2] > 12) throw new Error(`--month takes YYYY-MM (got ${opt('month')})`);
    from = Date.UTC(+m[1], +m[2] - 1, 1) / 1000; to = Date.UTC(+m[1], +m[2], 1) / 1000;
  } else {
    to = time(opt('to')) ?? defaultTo(store);
    from = time(opt('from')) ?? to - (opt('days') ? +opt('days') : 30) * 86400;
  }
  if (!(to > from)) throw new Error('the window is empty: --from must be before --to');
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
