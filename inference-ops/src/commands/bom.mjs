// aiinfra inference bom: what each site serves, where sites differ, what is unpinned or affected by an advisory.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readText, parseYaml, emit, table, UsageError } from '../cli.mjs';
import { inventory, gatewayRoutes, advisoriesOf, report, cyclonedx } from '../bom.mjs';

export const meta = {
  name: 'bom',
  what: 'AI bill of materials across sites: model revisions, engines, images, adapters; skew, unpinned parts, advisories; CycloneDX 1.6',
  multi: ['site', 'advisories', 'engine-version'],
  bool: ['fail', 'strict'],
  usage: `
aiinfra inference bom --site NAME=FILE[,FILE…] [--site …] [--gateway litellm.yaml [--policy residency.yaml]] [--advisories osv.json …]
                      [--engine-version SITE=VERSION …] [--cyclonedx bom.cdx.json] [--at ISO] [--fail] [--strict] [--json]

  --site            a site and its files, as for drift: vLLM command lines, Kubernetes manifests (image and args), /metrics
  --gateway         a LiteLLM config: every deployment it can route to (hosted APIs and self-hosted endpoints) joins the BOM
  --policy          a residency policy, to put a region on each gateway route
  --advisories      security advisories in OSV format (an OSV query response, a list, or one advisory), e.g.
                    curl -s -d '{"package":{"name":"vllm","ecosystem":"PyPI"}}' https://api.osv.dev/v1/query > vllm-osv.json
  --engine-version  the engine version at a site whose image is pinned by digest only (SITE=0.11.2 or SITE=vllm@0.11.2)
  --cyclonedx       also write the BOM as CycloneDX 1.6 JSON (machine-learning-model, framework and container components)
  --at              the BOM's timestamp (default: now)
  --fail            exit 3 on an error finding: model skew across sites or an advisory (with --strict, on a warning too)
  See inference-ops/docs/bom.md.`,
};

const load = f => (/\.json$/i.test(f) ? JSON.parse(readText(f)) : parseYaml(readText(f)));
const pair = (s, flag) => { const i = String(s).indexOf('='); if (i < 1) throw new UsageError(`${flag} ${s}: expected NAME=VALUE`); return [s.slice(0, i), s.slice(i + 1)]; };
const VERSION = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8')).version;

export async function run(o) {
  const specs = [].concat(o.site || []);
  if (!specs.length) throw new UsageError('give at least one --site NAME=FILE[,FILE…]');
  const sites = {};
  for (const sp of specs) { const [name, files] = pair(sp, '--site'); sites[name] = files.split(',').filter(Boolean).map(f => ({ name: f, text: readText(f) })); }
  const versions = Object.fromEntries([].concat(o['engine-version'] || []).map(s => pair(s, '--engine-version')));
  const at = o.at ? new Date(o.at) : new Date();
  if (Number.isNaN(at.getTime())) throw new UsageError(`--at: not a time: ${o.at}`);
  const rows = inventory(sites, { versions });
  const routes = o.gateway ? gatewayRoutes(load(o.gateway), o.policy ? load(o.policy) : {}) : [];
  const advisories = [].concat(o.advisories || []).flatMap(f => advisoriesOf(load(f)));
  const r = report(rows, { routes, advisories });
  if (o.cyclonedx && o.cyclonedx !== true) {
    fs.mkdirSync(path.dirname(path.resolve(o.cyclonedx)), { recursive: true });
    fs.writeFileSync(o.cyclonedx, JSON.stringify(cyclonedx(r, { at: at.toISOString(), toolVersion: VERSION }), null, 1) + '\n');
  }
  const skewed = new Set(r.findings.filter(f => /skew/.test(f.rule)).map(f => f.served));
  emit(o, r, x => [
    `BOM: ${x.counts.components} served models at ${x.sites.length} sites${x.routes.length ? `, ${x.routes.length} gateway routes` : ''}; ${x.counts.skew} skewed across sites, ${x.counts.advisories} advisories matched${advisories.length ? ` (of ${advisories.length})` : ''}`,
    '',
    table(x.rows.slice().sort((a, b) => a.served.localeCompare(b.served) || a.site.localeCompare(b.site)), [
      ['served', y => `${skewed.has(y.served) ? '≠ ' : '  '}${y.served}`], ['site', y => y.site], ['model', y => y.model || '?'], ['revision', y => (y.revision ? String(y.revision).slice(0, 12) : 'unpinned')],
      ['engine', y => `${y.engine} ${y.engineVersion || '?'}`], ['image', y => (y.image ? (y.digest ? `${y.image.split('@')[0]}@…${y.digest.slice(0, 8)}` : y.image) : '–')],
      ['precision', y => [y.quantization, y.dtype, y.kvCacheDtype ? `kv ${y.kvCacheDtype}` : null].filter(Boolean).join(', ') || 'default'], ['adapters', y => y.loras.map(l => l.name).join(', ')]]),
    x.routes.length ? '\nGateway routes:' : '',
    x.routes.length ? table(x.routes, [['group', y => y.group], ['provider', y => y.provider], ['model', y => y.model], ['where', y => y.host || (y.selfHosted ? '?' : 'hosted API')], ['region', y => y.region || '?']]) : '',
    x.findings.length ? '\nTo fix:' : '',
    ...x.findings.map(f => `  ${f.level === 'error' ? '✗' : f.level === 'warning' ? '!' : '·'} ${f.message}. ${f.fix}`),
    o.cyclonedx && o.cyclonedx !== true ? `\nCycloneDX 1.6 BOM written to ${o.cyclonedx}` : '',
  ].filter(l => l !== '').join('\n'));
  if (o.fail && (r.counts.error || (o.strict && r.counts.warning))) return 3;
  return 0;
}
