// aiinfra inference residency: can a request for a model group reach a deployment outside its allowed regions,
// counting fallbacks, default fallbacks, aliases and wildcards?
import { readText, parseYaml, emit, table, need } from '../cli.mjs';
import { audit } from '../residency.mjs';

export const meta = {
  name: 'residency',
  what: 'audit gateway routing (LiteLLM) for data residency, fallback chains included; a CI gate',
  bool: ['fail', 'strict'],
  usage: `
aiinfra inference residency --config litellm.yaml --policy residency.yaml [--fail] [--strict] [--json]

  --config   the LiteLLM proxy config (model_list, router_settings / litellm_settings fallbacks, aliases)
  --policy   data classes: which model groups carry them and the regions they may go to; how to tell a deployment's
             region (host patterns, provider defaults); see inference-ops/docs/residency.md
  --fail     exit 3 when any path leaves its allowed regions (with --strict, also when a region is unknown)`,
};

const load = f => (/\.json$/i.test(f) ? JSON.parse(readText(f)) : parseYaml(readText(f)));

export async function run(o) {
  need(o, 'config', 'policy');
  const r = audit(load(o.config), load(o.policy));
  const bad = r.rows.filter(x => x.verdict !== 'ok');
  emit(o, r, x => [
    `Residency: ${x.counts.ok} paths allowed, ${x.counts.violation} leave their region, ${x.counts.unknown} unverifiable, ${x.counts.missing} to a group with no deployment`,
    '',
    table(x.rows, [['class', y => y.class], ['group', y => y.group], ['path', y => y.path.join(' → ').replace(/ → (\w*\s?fallback|default_fallbacks|alias|wildcard)/g, ' ⇢ $1')], ['deployment', y => y.deployment || '–'], ['region', y => y.region || '?'], ['verdict', y => y.verdict]]),
    bad.length ? '\nTo fix:' : '',
    ...bad.map(y => `  ${y.verdict === 'violation' ? '✗' : '?'} ${y.class}: ${y.group}${y.path.length > 1 ? ` via ${y.path.slice(1).join(', ')}` : ''}: ${y.why}${y.verdict === 'violation' ? (y.path.length > 1 ? '. Remove that fallback or point it at an in-region group.' : '. Move the deployment in region or out of the group.') : y.verdict === 'unknown' ? '. Set model_info.region on the deployment or add a host pattern to the policy.' : '. Add a deployment or remove the fallback.'}`),
    x.uncovered.length ? `\nGroups no class covers (not checked): ${x.uncovered.join(', ')}` : '',
  ].filter(l => l !== '').join('\n'));
  if (o.fail && (r.counts.violation || r.counts.missing || (o.strict && r.counts.unknown))) return 3;
  return 0;
}
