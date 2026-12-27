// aiinfra inference residency: can a request for a model group reach a deployment outside its allowed regions,
// counting fallbacks, default fallbacks, aliases and wildcards? Reads a LiteLLM config, or Agent Router (Envoy AI
// Gateway) resources, told apart by their API group.
import { readText, parseYaml, emit, table, need } from '../cli.mjs';
import { audit } from '../residency.mjs';
import { readAgentRouter, auditAgentRouter } from '../agent-router.mjs';

export const meta = {
  name: 'residency',
  what: 'audit gateway routing (LiteLLM, Agent Router / Envoy AI Gateway) for data residency, fallback chains included; a CI gate',
  bool: ['fail', 'strict'],
  usage: `
aiinfra inference residency --config litellm.yaml --policy residency.yaml [--fail] [--strict] [--json]
aiinfra inference residency --config agent-router.yaml --policy residency.yaml [--fail] [--strict] [--json]

  --config   the LiteLLM proxy config (model_list, router_settings / litellm_settings fallbacks, aliases), or Agent
             Router (Envoy AI Gateway) resources: AIGatewayRoutes with their AIServiceBackends,
             BackendSecurityPolicies and Envoy Gateway Backends, as YAML documents or a kubectl List (-o json|yaml);
             recognised by the API group aigateway.envoyproxy.io
  --policy   data classes: which model groups carry them and the regions they may go to; how to tell a deployment's
             region (host patterns, provider defaults); see inference-ops/docs/residency.md
  --fail     exit 3 when any path leaves its allowed regions (with --strict, also when a region is unknown)`,
};

const load = f => (/\.json$/i.test(f) ? JSON.parse(readText(f)) : parseYaml(readText(f)));

const pct = x => (x == null ? '–' : `${Math.round(100 * x)}%`);

// the report for Agent Router: backendRefs, their weight share, the model sent upstream, where the region came from
const agentRouterText = x => {
  const bad = x.rows.filter(y => y.verdict !== 'ok'), notes = x.findings.filter(f => f.kind !== 'dangling-ref'); // dangling refs are rows already
  return [
    `Residency (Agent Router): ${x.counts.ok} paths allowed, ${x.counts.violation} leave their region, ${x.counts.unknown} unverifiable, ${x.counts.missing} to a backend or model nothing serves`,
    '',
    table(x.rows, [['class', y => y.class], ['group', y => y.group], ['path', y => y.path.join(' ⇢ ')], ['backend', y => y.deployment || '–'], ['weight', y => (y.deployment ? pct(y.share) : '–'), 'r'],
      ['override', y => y.modelNameOverride || ''], ['region', y => y.region || '?'], ['region from', y => y.regionSource || ''], ['verdict', y => y.verdict]]),
    bad.length ? '\nTo fix:' : '',
    ...bad.map(y => `  ${y.verdict === 'violation' ? '✗' : '?'} ${y.class}: ${y.group}${y.path.length > 1 ? ` via ${y.path.slice(1).join(', ')}` : ''}: ${y.deployment ? `${y.deployment}: ` : ''}${y.why}. ${y.fix}`),
    notes.length ? '\nNotes:' : '',
    ...notes.map(f => `  - ${f.message}`),
    x.uncovered.length ? `\nModels no class covers (not checked): ${x.uncovered.join(', ')}` : '',
  ].filter(l => l !== '').join('\n');
};

export async function run(o) {
  need(o, 'config', 'policy');
  const text = readText(o.config), ar = readAgentRouter(text, o.config);
  if (ar) {
    const r = auditAgentRouter(ar, load(o.policy));
    emit(o, r, agentRouterText);
    if (o.fail && (r.counts.violation || r.counts.missing || (o.strict && r.counts.unknown))) return 3;
    return 0;
  }
  const r = audit(/\.json$/i.test(o.config) ? JSON.parse(text) : parseYaml(text), load(o.policy));
  const bad = r.rows.filter(x => x.verdict !== 'ok');
  emit(o, r, x => [
    `Residency: ${x.counts.ok} paths allowed, ${x.counts.violation} leave their region, ${x.counts.unknown} unverifiable, ${x.counts.missing} to a group with no deployment`,
    '',
    table(x.rows, [['class', y => y.class], ['group', y => y.group], ['path', y => y.path.join(' → ').replace(/ → ((?:"\*" )?\w*\s?fallback|default_fallbacks|alias|wildcard)/g, ' ⇢ $1')], ['deployment', y => y.deployment || '–'], ['region', y => y.region || '?'], ['verdict', y => y.verdict]]),
    bad.length ? '\nTo fix:' : '',
    ...bad.map(y => `  ${y.verdict === 'violation' ? '✗' : '?'} ${y.class}: ${y.group}${y.path.length > 1 ? ` via ${y.path.slice(1).join(', ')}` : ''}: ${y.why}${y.verdict === 'violation' ? (y.path.length > 1 ? '. Remove that fallback or point it at an in-region group.' : '. Move the deployment in region or out of the group.') : y.verdict === 'unknown' ? '. Set model_info.region on the deployment or add a host pattern to the policy.' : '. Add a deployment or remove the fallback.'}`),
    x.uncovered.length ? `\nGroups no class covers (not checked): ${x.uncovered.join(', ')}` : '',
  ].filter(l => l !== '').join('\n'));
  if (o.fail && (r.counts.violation || r.counts.missing || (o.strict && r.counts.unknown))) return 3;
  return 0;
}
