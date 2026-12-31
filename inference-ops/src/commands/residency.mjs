// aiinfra inference residency: can a request for a model group reach a deployment outside its allowed regions,
// counting fallbacks, default fallbacks, aliases and wildcards? Reads a LiteLLM config, or Agent Router (Envoy AI
// Gateway) resources, told apart by their API group.
import { readText, parseYaml, emit, table, need, UsageError } from '../cli.mjs';
import { audit } from '../residency.mjs';
import { readProfiles } from '../bedrock-profiles.mjs';
import { readAgentRouter, auditAgentRouter } from '../agent-router.mjs';

export const meta = {
  name: 'residency',
  what: 'audit gateway routing (LiteLLM, Agent Router / Envoy AI Gateway) for data residency, fallback chains included; a CI gate',
  bool: ['fail', 'strict'],
  multi: ['bedrock-profiles'],
  usage: `
aiinfra inference residency --config litellm.yaml --policy residency.yaml [--fail] [--strict] [--json]
aiinfra inference residency --config agent-router.yaml --policy residency.yaml [--fail] [--strict] [--json]
aiinfra inference residency --config litellm.yaml --policy residency.yaml --bedrock-profiles eu-central-1.json[,us-east-1.json]

  --config   the LiteLLM proxy config (model_list, router_settings / litellm_settings fallbacks, aliases), or Agent
             Router (Envoy AI Gateway) resources: AIGatewayRoutes with their AIServiceBackends,
             BackendSecurityPolicies and Envoy Gateway Backends, as YAML documents or a kubectl List (-o json|yaml);
             recognised by the API group aigateway.envoyproxy.io
  --policy   data classes: which model groups carry them and the regions they may go to; how to tell a deployment's
             region (host patterns, provider defaults); see inference-ops/docs/residency.md
  --bedrock-profiles  repeatable or comma-separated: \`aws bedrock get-inference-profile\` or list-inference-profiles
             output saved as JSON, one file per source Region. A Bedrock model that is a cross-Region inference
             profile (global., eu., jp.… or an inference-profile ARN) is processed in its destination Regions, which
             these files name; without them a global profile is any commercial Region and a geographic or
             application profile is unknown (AWS: the prefix alone does not say where it routes)
  --fail     exit 3 when any path leaves its allowed regions (with --strict, also when a region is unknown)`,
};

const load = f => (/\.json$/i.test(f) ? JSON.parse(readText(f)) : parseYaml(readText(f)));

// --bedrock-profiles: every file, comma-separated or repeated; a file that is not get/list-inference-profiles output is
// a usage error, not an empty list that leaves every profile unknown
function profilesOf(o) {
  const files = [].concat(o['bedrock-profiles'] || []).flatMap(v => (v === true ? [''] : String(v).split(','))).map(f => f.trim());
  if (files.some(f => !f)) throw new UsageError('--bedrock-profiles takes JSON files of aws bedrock get-inference-profile or list-inference-profiles output');
  const docs = files.map(file => {
    try { return { doc: JSON.parse(readText(file)), file }; } catch (e) { throw new UsageError(`--bedrock-profiles ${file}: ${e.code === 'ENOENT' ? 'no such file' : `not JSON (${e.message})`}`); }
  });
  const r = readProfiles(docs);
  if (r.bad.length) throw new UsageError(`--bedrock-profiles ${r.bad.join(', ')}: no inference profile in it (expected get-inference-profile or list-inference-profiles output)`);
  return r.profiles;
}

const where = y => (y.destinations && y.destinations.includes('*') ? 'any (global)' : y.region || '?');

const pct = x => (x == null ? '–' : `${Math.round(100 * x)}%`);

// the report for Agent Router: backendRefs, their weight share, the model sent upstream, where the region came from
const agentRouterText = x => {
  const bad = x.rows.filter(y => y.verdict !== 'ok'), notes = x.findings.filter(f => f.kind !== 'dangling-ref'); // dangling refs are rows already
  return [
    `Residency (Agent Router): ${x.counts.ok} paths allowed, ${x.counts.violation} leave their region, ${x.counts.unknown} unverifiable, ${x.counts.missing} to a backend or model nothing serves`,
    '',
    table(x.rows, [['class', y => y.class], ['group', y => y.group], ['path', y => y.path.join(' ⇢ ')], ['backend', y => y.deployment || '–'], ['weight', y => (y.deployment ? pct(y.share) : '–'), 'r'],
      ['override', y => y.modelNameOverride || ''], ['region', where], ['region from', y => y.regionSource || ''], ['verdict', y => y.verdict]]),
    bad.length ? '\nTo fix:' : '',
    ...bad.map(y => `  ${y.verdict === 'violation' ? '✗' : '?'} ${y.class}: ${y.group}${y.path.length > 1 ? ` via ${y.path.slice(1).join(', ')}` : ''}: ${y.deployment ? `${y.deployment}: ` : ''}${y.why}. ${y.fix}`),
    notes.length ? '\nNotes:' : '',
    ...notes.map(f => `  - ${f.message}`),
    x.uncovered.length ? `\nModels no class covers (not checked): ${x.uncovered.join(', ')}` : '',
  ].filter(l => l !== '').join('\n');
};

// a Bedrock inference profile's row: what to change
const profileAdvice = y => (y.verdict === 'violation'
  ? `. Use an in-Region model ID or an inference profile whose destination Regions are all allowed${y.path.length > 1 ? ', or remove that fallback' : ''}.`
  : `. Save \`aws bedrock get-inference-profile --inference-profile-identifier ${y.profile.id}${y.sourceRegion ? ` --region ${y.sourceRegion}` : ''}\` and pass it with --bedrock-profiles, or name its Regions in the policy's regions.bedrockProfiles.`);

export async function run(o) {
  need(o, 'config', 'policy');
  const profiles = profilesOf(o);
  const text = readText(o.config), ar = readAgentRouter(text, o.config);
  if (ar) {
    const r = auditAgentRouter(ar, load(o.policy), { profiles });
    emit(o, r, agentRouterText);
    if (o.fail && (r.counts.violation || r.counts.missing || (o.strict && r.counts.unknown))) return 3;
    return 0;
  }
  const r = audit(/\.json$/i.test(o.config) ? JSON.parse(text) : parseYaml(text), load(o.policy), { profiles });
  const bad = r.rows.filter(x => x.verdict !== 'ok');
  emit(o, r, x => [
    `Residency: ${x.counts.ok} paths allowed, ${x.counts.violation} leave their region, ${x.counts.unknown} unverifiable, ${x.counts.missing} to a group with no deployment`,
    '',
    table(x.rows, [['class', y => y.class], ['group', y => y.group], ['path', y => y.path.join(' → ').replace(/ → ((?:"\*" )?\w*\s?fallback|default_fallbacks|alias|wildcard)/g, ' ⇢ $1')], ['deployment', y => y.deployment || '–'], ['region', where], ['verdict', y => y.verdict]]),
    bad.length ? '\nTo fix:' : '',
    ...bad.map(y => `  ${y.verdict === 'violation' ? '✗' : '?'} ${y.class}: ${y.group}${y.path.length > 1 ? ` via ${y.path.slice(1).join(', ')}` : ''}: ${y.why}${y.profile ? profileAdvice(y) : y.verdict === 'violation' ? (y.path.length > 1 ? '. Remove that fallback or point it at an in-region group.' : '. Move the deployment in region or out of the group.') : y.verdict === 'unknown' ? '. Set model_info.region on the deployment or add a host pattern to the policy.' : '. Add a deployment or remove the fallback.'}`),
    x.uncovered.length ? `\nGroups no class covers (not checked): ${x.uncovered.join(', ')}` : '',
  ].filter(l => l !== '').join('\n'));
  if (o.fail && (r.counts.violation || r.counts.missing || (o.strict && r.counts.unknown))) return 3;
  return 0;
}
