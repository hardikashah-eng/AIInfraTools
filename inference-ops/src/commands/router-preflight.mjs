// aiinfra inference router-preflight: the move from the Gateway API Inference Extension's endpoint picker (and its
// inferencepool Helm chart) to llm-d-router v1.0, checked against a fleet's values, manifests, dashboards and rules.
import fs from 'node:fs';
import { emit, need, readText, toYaml, UsageError } from '../cli.mjs';
import { readInputs, preflight, mapValues } from '../router-preflight.mjs';

export const meta = {
  name: 'router-preflight',
  what: 'check endpoint picker values, manifests, dashboards and rules for the move from the GIE EPP to llm-d-router v1.0',
  multi: ['profile'],
  bool: ['fail'],
  usage: `
aiinfra inference router-preflight --profile FILE [--profile FILE…] [--values-out FILE] [--fail] [--json]

  --profile     repeatable; - reads stdin once. Helm values for the GIE inferencepool chart or the llm-d-router
                charts; Kubernetes manifests (EPP Deployments, ConfigMaps or files holding an EndpointPickerConfig,
                InferencePools, InferenceObjectives, InferenceModelRewrites, Roles and ClusterRoles, a kubectl List);
                Grafana dashboards (JSON) and Prometheus rule files or PrometheusRules that query the EPP's metrics.
  --values-out  write the inferencepool chart values rewritten for the llm-d-router charts (router.*) to FILE: a
                proposal to diff against helm template, never applied. Needs exactly one values file with old keys.
  --fail        exit 3 when a known change blocks the move (a render or startup failure, a removed API or image,
                an alert that stops matching)`,
};

export function run(o) {
  need(o, 'profile');
  const files = [].concat(o.profile).filter(f => f !== true);
  if (!files.length) throw new UsageError('missing --profile');
  if (files.filter(f => f === '-').length > 1) throw new UsageError('stdin (-) can be read only once');
  if (o['values-out'] === true) throw new UsageError('--values-out takes a file path');
  const docs = files.flatMap(f => readInputs(readText(f), f));
  const r = preflight(docs);
  if (o['values-out']) {
    const legacy = docs.filter(d => r.legacyValues.includes(d.file) && d.kind === 'values');
    if (legacy.length !== 1) throw new UsageError(`--values-out needs exactly one values file with inferencepool chart keys (found ${legacy.length})`);
    const { values, moves } = mapValues(legacy[0].doc);
    fs.writeFileSync(o['values-out'], `# ${legacy[0].file} rewritten for the llm-d-router charts by aiinfra inference router-preflight.\n# A proposal: diff helm template of the old and new charts before you use it.\n${toYaml(values)}\n`);
    r.valuesOut = { file: o['values-out'], from: legacy[0].file, moves };
  }
  emit(o, r, x => [
    `llm-d-router v1.0 preflight: ${x.verdict} (${x.counts.error} blocking, ${x.counts.warning} warnings) across ${x.documents.length} document${x.documents.length === 1 ? '' : 's'}`,
    '',
    ...x.findings.flatMap(f => [`${f.severity.padEnd(7)} ${f.id}  ${f.file} (${f.document})  ${f.setting}`, `        ${f.message}`, `        → ${f.advice}`, `        ${f.source}`]),
    ...(x.valuesOut ? [`Wrote ${x.valuesOut.file}: ${x.valuesOut.moves.length} key${x.valuesOut.moves.length === 1 ? '' : 's'} moved from ${x.valuesOut.from}.`] : []),
    x.scope,
  ].join('\n'));
  return o.fail === true && r.blocking ? 3 : 0;
}
