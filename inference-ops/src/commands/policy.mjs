// aiinfra inference policy: check a gateway config and serving manifests against one policy before they ship.
import fs from 'node:fs';
import path from 'node:path';
import { readText, parseYaml, emit, table, need, UsageError } from '../cli.mjs';
import { checkGateway, checkManifests, parseManifests, report, toSarif } from '../policy.mjs';

export const meta = {
  name: 'policy',
  what: 'one policy for gateway configs and serving manifests: residency, approved models, limits, fallbacks, images; SARIF for CI',
  bool: ['fail', 'strict'],
  multi: ['manifests'],
  usage: `
aiinfra inference policy --policy policy.yaml [--config litellm.yaml] [--manifests k8s.yaml ...] [--sarif out.sarif] [--fail] [--strict] [--json]

  --policy      the residency policy (classes, regions) plus optional gateway and workloads sections: approved models,
                rpm/tpm limits, required fallbacks, image registries and digests, forbidden arguments, labels, region
                pinning; see inference-ops/docs/policy.md
  --config      a LiteLLM proxy config to check
  --manifests   Kubernetes YAML (multi-document) or JSON (kubectl get -o json); repeat for more files
  --sarif       also write the findings as SARIF 2.1.0, for GitHub code scanning
  --fail        exit 3 on any error finding (with --strict, on any warning too)`,
};

const load = f => (/\.json$/i.test(f) ? JSON.parse(readText(f)) : parseYaml(readText(f)));

export async function run(o) {
  need(o, 'policy');
  if (!o.config && !o.manifests) throw new UsageError('give --config, --manifests or both');
  const policy = load(o.policy) || {};
  const findings = [], checked = { policy: o.policy, config: o.config || null, manifests: [] };
  if (o.config) findings.push(...checkGateway(load(o.config), policy, { file: o.config, text: readText(o.config) }));
  for (const f of [].concat(o.manifests || [])) {
    findings.push(...checkManifests(parseManifests(readText(f), f), policy, { file: f }));
    checked.manifests.push(f);
  }
  const r = report(findings, checked);
  if (o.sarif && o.sarif !== true) { fs.mkdirSync(path.dirname(path.resolve(o.sarif)), { recursive: true }); fs.writeFileSync(o.sarif, JSON.stringify(toSarif(r), null, 1) + '\n'); }
  emit(o, r, x => [
    `Policy: ${x.counts.error} errors, ${x.counts.warning} warnings in ${[x.checked.config, ...x.checked.manifests].filter(Boolean).join(', ')}`,
    x.findings.length ? '' : null,
    x.findings.length ? table(x.findings, [['level', f => f.level], ['rule', f => f.rule], ['where', f => `${f.file}:${f.line}`], ['object', f => f.object]]) : null,
    x.findings.length ? '\nTo fix:' : null,
    ...x.findings.map(f => `  ${f.level === 'error' ? '✗' : '!'} ${f.message}. ${f.fix}`),
  ].filter(l => l !== null).join('\n'));
  if (o.fail && (r.counts.error || (o.strict && r.counts.warning))) return 3;
  return 0;
}
