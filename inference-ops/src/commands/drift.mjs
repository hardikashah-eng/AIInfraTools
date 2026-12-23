// aiinfra inference drift: the same model, different engine settings across sites.
import { readText, emit, table, UsageError } from '../cli.mjs';
import { fromFile, siteEntries, compare } from '../drift.mjs';

export const meta = {
  name: 'drift',
  what: 'engine config drift for one model across sites: settings that change answers, tool calls or capacity',
  multi: ['site'],
  bool: ['fail', 'all'],
  usage: `
aiinfra inference drift --site NAME=FILE[,FILE…] --site NAME=FILE… [--model NAME] [--all] [--fail] [--json]

  --site    a site and its files: a vLLM command line (vllm serve …), Kubernetes manifests (.yaml/.json, one or a
            \`kubectl get deploy -o yaml\` list: each vLLM container's args and image), and/or a /metrics scrape
            (.prom: vllm:cache_config_info). Two or more sites; a site may serve several models.
  --model   compare every site as this model (when served names differ), or pick it from multi-model scrapes
  --all     also list settings that change neither behavior nor capacity
  --fail    exit 3 when a setting that changes behavior differs (a CI check on manifests)`,
};

const show = (v, key) => (v !== null ? (typeof v === 'string' ? v : JSON.stringify(v)) : key === 'image' ? '(unknown)' : '(default)');

export async function run(o) {
  const specs = [].concat(o.site || []);
  if (specs.length < 2) throw new UsageError('give at least two --site NAME=FILE');
  const pick = o.model && o.model !== true ? o.model : null;
  const sites = specs.flatMap(sp => {
    const eq = String(sp).indexOf('=');
    if (eq < 1) throw new UsageError(`--site ${sp}: expected NAME=FILE[,FILE…]`);
    const name = sp.slice(0, eq);
    return siteEntries(name, sp.slice(eq + 1).split(',').map(f => {
      const p = fromFile(readText(f), f);
      // a file nothing was read from would drop out of the comparison and leave the gate green: say which one
      const got = p.kind === 'metrics' ? Object.keys(p.perModel).length : (p.list || [p.settings]).some(st => Object.keys(st).length);
      if (!got) throw new UsageError(`--site ${name}: nothing read from ${f} (${p.kind === 'metrics' ? 'a /metrics scrape with no vllm:cache_config_info' : p.kind === 'args' ? 'no vllm serve model and no --flags' : 'a manifest with no container args or image'})`);
      return p;
    }), pick);
  });
  const r = compare(sites, { model: pick, includeOther: !!o.all });
  const bad = r.reduce((a, m) => a + m.behavior, 0);
  emit(o, { models: r, behaviorDiffs: bad }, x => x.models.flatMap(m => [
    `${m.model}: ${m.sites.length} sites (${m.sites.join(', ')}), ${m.compared} settings compared; ${m.behavior} change behavior, ${m.capacity} change capacity` + (m.sites.length < 2 ? ' (only one site serves it under this name: --model to compare across names)' : ''),
    m.diffs.length ? table(m.diffs, [['setting', d => d.key], ['class', d => d.class], ...m.sites.map(n => [n, d => show(d.values[n], d.key)])]) : '  no drift',
    ...m.diffs.filter(d => d.why).map(d => `  ${d.key}: ${d.why}`),
    '',
  ]).join('\n').trimEnd());
  return o.fail && bad ? 3 : 0;
}
