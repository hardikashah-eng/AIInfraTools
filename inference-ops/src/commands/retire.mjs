// aiinfra inference retire: which gateway model groups survive their models' retirement, fallbacks included, across
// one or more gateways. Offline: reads LiteLLM configs, the LiteLLM cost map and provider notices.
import path from 'node:path';
import { readText, parseYaml, readRecords, emit, table, num, UsageError } from '../cli.mjs';
import { audit, readCatalog, readNotices, readUsage, today } from '../retire.mjs';

export const meta = {
  name: 'retire',
  what: 'which gateway (LiteLLM) model groups survive their models\' retirement, fallbacks included, across sites; a CI gate',
  multi: ['config', 'retire', 'usage'],
  bool: ['fail'],
  usage: `
aiinfra inference retire --config [SITE=]litellm.yaml [--config …] --catalog model_prices.json [--retire notices.csv]
                         [--usage usage.csv] [--date YYYY-MM-DD] [--days 30] [--fail] [--json]

  --config    a LiteLLM proxy config (model_list, fallbacks, aliases); repeat for several gateways or sites. SITE=
              names it (default: the file name)
  --catalog   LiteLLM's model cost map (model_prices_and_context_window.json, or a saved copy): its
              deprecation_date per model
  --retire    CSV, JSON or JSON lines of model,date[,source,replacement]: provider notices the cost map doesn't carry
              (cloud model lifecycle pages, self-hosted models you plan to drop); model may be a glob. Repeatable
  --usage     rows with model_group (or model_name, model), requests (or count) and optionally spend and site:
              ranks the groups by traffic and marks groups nobody calls as low priority
  --date      the day to judge from (default: today, UTC)
  --days      how far ahead a retirement counts (default 30)
  --fail      exit 3 when a group stops answering (dead, retired-now) or a fallback target retires`,
};

const load = f => (/\.json$/i.test(f) ? JSON.parse(readText(f)) : parseYaml(readText(f)));

function configs(specs) {
  return specs.map(sp => {
    const s = String(sp), eq = s.indexOf('=');
    const [site, file] = eq > 0 && !s.slice(0, eq).includes('/') ? [s.slice(0, eq), s.slice(eq + 1)] : [path.basename(s).replace(/\.(ya?ml|json)$/i, ''), s];
    if (!file) throw new UsageError(`--config ${s}: expected [SITE=]FILE`);
    return { site, config: load(file) };
  });
}

export function run(o) {
  const specs = [].concat(o.config || []).filter(x => x !== true);
  if (!specs.length) throw new UsageError('missing --config');
  if (o.catalog === true) throw new UsageError('--catalog takes a file');
  const notices = [].concat(o.retire || []).filter(x => x !== true).flatMap(f => readNotices(readRecords(f), f));
  if ((o.catalog === undefined) && !notices.length) throw new UsageError('missing --catalog (or --retire notices): nothing says when a model retires');
  if (o.date === true) throw new UsageError('--date takes YYYY-MM-DD');
  const catalog = o.catalog ? readCatalog(JSON.parse(readText(o.catalog)), o.catalog) : new Map();
  const usageFiles = [].concat(o.usage || []).filter(x => x !== true);
  const usage = usageFiles.length ? usageFiles.flatMap(f => readUsage(readRecords(f), f)) : null;
  const r = audit(configs(specs), { catalog, notices, usage, date: o.date || today(), days: num(o, 'days', 30) });
  const aff = r.groups.filter(g => g.status !== 'ok');
  emit(o, r, x => [
    `Model retirements as of ${x.asOf} (next ${x.days} days): ${x.counts.groups} groups on ${x.sites.length} gateway${x.sites.length === 1 ? '' : 's'}; `
      + `${x.counts['retired-now']} fail today, ${x.counts.dead} will stop answering, ${x.counts['fallback-only']} only on fallbacks, ${x.counts.degraded} lose capacity, ${x.counts.deadFallbacks} fallback target${x.counts.deadFallbacks === 1 ? '' : 's'} retiring`,
    '',
    aff.length ? table(aff, [['group', g => g.group], ['site', g => g.site], ['status', g => g.status], ['retires', g => g.date], ['days', g => g.daysLeft, 'r'],
      ['retiring', g => `${g.retiring}/${g.deployments}`, 'r'], ...(usage ? [['requests', g => g.requests, 'r'], ['priority', g => g.priority]] : [])]) : 'No group loses a deployment in this window.',
    '',
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.site}${f.group ? '  ' + f.group : ''}`, `        ${f.message}`, `        → ${f.advice}`]),
    x.unknown.length ? `\nNo retirement date known for ${x.unknown.length} deployment${x.unknown.length === 1 ? '' : 's'} (not counted as safe): ${x.unknown.map(u => `${u.deployment} (${u.why})`).join(', ')}` : '',
    x.unchecked.length ? `Wildcard deployments, not checked: ${x.unchecked.map(u => u.deployment).join(', ')}` : '',
    `Ranked by ${x.ranking}. ${x.scope}`,
  ].filter(l => l !== '').join('\n'));
  return o.fail === true && r.failing ? 3 : 0;
}
