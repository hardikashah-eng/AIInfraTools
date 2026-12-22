#!/usr/bin/env node
// aiinfra airgap: everything an air-gapped or sovereign cluster needs to run the AIInfraTools chart, read from the
// chart itself. It writes four files to review and carry across: a bundle manifest (every image, its source and its
// mirrored name, the chart), a mirror script (pull and save on the connected side; load, tag and push on the private
// side; then helm install), a values file pointing every image at the private registry with nothing reaching out,
// and a one-page security review sheet (what runs, ports, egress, RBAC, privileges, what is stored). It changes
// nothing: no image is pulled, no cluster is touched; the script it writes is for a person to read and run.
//
//   aiinfra airgap --registry registry.corp.example/aiinfra [--tag 0.7.0] [--out DIR] [--json]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHART = path.join(ROOT, 'deploy', 'helm', 'aiinfratools');
const USAGE = `aiinfra airgap --registry REG [--tag TAG] [--out DIR] [--json]: the chart, ready for an air-gapped cluster

  --registry  the private registry and path the cluster pulls from, e.g. registry.corp.example/aiinfra
  --tag       the AIInfraTools image tag (default: the chart's appVersion)
  --out       write bundle.json, mirror.sh, values-airgap.yaml, Dockerfile.grafana and SECURITY-SHEET.md to DIR
              (a new or empty directory); without it, print the plan
  Nothing is pulled, pushed or installed: mirror.sh is for you to read and run.
`;

// ---- the chart, read as it is -------------------------------------------------------------------------------------
// The scalars of values.yaml as dotted paths ("grafana.image" → "grafana/grafana:11.6.16"). Block mappings only; a
// flow mapping ({ … }) or list is skipped, since none of what is read here is written that way.
export function scalars(text) {
  const out = {}, stack = [];
  for (const raw of text.split('\n')) {
    if (/^\s*(#|$)/.test(raw) || /^\s*-/.test(raw)) continue;
    const m = raw.match(/^(\s*)([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!m) continue;
    const indent = m[1].length;
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop();
    const key = [...stack.map(s => s.key), m[2]].join('.');
    const v = m[3].replace(/\s+#.*$/, '').trim();
    if (v === '') stack.push({ indent, key: m[2] });
    else if (!/^[{[]/.test(v)) out[key] = v.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  }
  return out;
}

// ClusterRole rules, ports and probes, straight from the templates, so the sheet can't drift from the chart
export function rbac(templates) {
  const rules = [];
  for (const [file, text] of Object.entries(templates)) {
    const role = (text.match(/kind: ClusterRole\nmetadata:\n\s+name: [^\n]*?aiinfratools-([a-z-]+)/) || [])[1];
    if (!role) continue;
    for (const r of text.matchAll(/\{\s*apiGroups:\s*\[([^\]]*)\],\s*resources:\s*\[([^\]]*)\],\s*verbs:\s*\[([^\]]*)\]\s*\}/g)) {
      const list = s => s.split(',').map(x => x.trim().replace(/^"(.*)"$/, '$1')).filter((x, i, a) => x || a.length === 1);
      rules.push({ role, file, apiGroups: list(r[1]).map(g => g || 'core'), resources: list(r[2]), verbs: list(r[3]) });
    }
  }
  return rules;
}
export function ports(templates) {
  const out = [];
  for (const [file, text] of Object.entries(templates)) for (const m of text.matchAll(/containerPort:\s*(\d+)/g)) out.push({ component: file.replace(/\.yaml$/, ''), port: +m[1] });
  return out;
}

export function readChart(dir = CHART) {
  const values = scalars(fs.readFileSync(path.join(dir, 'values.yaml'), 'utf8'));
  const chart = scalars(fs.readFileSync(path.join(dir, 'Chart.yaml'), 'utf8'));
  const tdir = path.join(dir, 'templates'), templates = {};
  for (const f of fs.readdirSync(tdir).filter(f => f.endsWith('.yaml')).sort()) templates[f] = fs.readFileSync(path.join(tdir, f), 'utf8');
  return { dir, values, chart, templates };
}

// ---- the plan -----------------------------------------------------------------------------------------------------
const REF = /^[a-z0-9]+([._-][a-z0-9]+)*(:[0-9]+)?(\/[a-z0-9]+([._-][a-z0-9]+)*)*$/;
const TAG = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const split = ref => { const i = ref.lastIndexOf(':'); return i > ref.lastIndexOf('/') ? [ref.slice(0, i), ref.slice(i + 1)] : [ref, 'latest']; };
// the path an image keeps under the private registry: docker.io's implicit library/ and host are dropped
const repoPath = name => name.replace(/^(docker\.io|registry-1\.docker\.io)\//, '').replace(/^library\//, '');

export function plan({ registry, tag } = {}, chart = readChart()) {
  if (!registry || !REF.test(registry)) throw new Error('--registry takes a registry host and path, e.g. registry.corp.example/aiinfra');
  const v = chart.values, appVersion = chart.chart.appVersion;
  tag = tag || v['image.tag'] || appVersion;
  if (!TAG.test(tag)) throw new Error('--tag: letters, digits, . _ - (up to 128)');
  const own = v['image.registry'];
  const [gName, gTag] = split(v['grafana.image']), [pName, pTag] = split(v['collector.image']);
  const plugins = (v['grafana.plugins'] || '').trim();
  const pluginTag = plugins ? `${gTag}-${plugins.replace(/\s+/g, '-').replace(/[^A-Za-z0-9._-]/g, '')}` : gTag;
  const images = [
    { id: 'fleetops', from: `${own}/${v['fleetops.image']}:${tag}`, to: `${registry}/${v['fleetops.image']}:${tag}`, used: 'fleetops (API and store), its retention CronJob and the node agent DaemonSet', value: 'image.registry' },
    { id: 'web', from: `${own}/${v['web.image']}:${tag}`, to: `${registry}/${v['web.image']}:${tag}`, used: 'the landing page, FleetScope and the Inference Sizer (static)', value: 'image.registry' },
    plugins
      ? { id: 'grafana', from: `${gName}:${gTag}`, build: 'Dockerfile.grafana', to: `${registry}/${repoPath(gName)}:${pluginTag}`, used: `Grafana with ${plugins} baked in (the chart downloads it at start otherwise)`, value: 'grafana.image' }
      : { id: 'grafana', from: `${gName}:${gTag}`, to: `${registry}/${repoPath(gName)}:${gTag}`, used: 'Grafana', value: 'grafana.image' },
    { id: 'collector', from: `${pName}:${pTag}`, to: `${registry}/${repoPath(pName)}:${pTag}`, used: 'the metrics collector (Prometheus agent, remote_write to fleetops)', value: 'collector.image' },
  ];
  const valuesFile = [
    '# AIInfraTools on an air-gapped cluster: every image from the private registry, nothing downloaded at start.',
    `# Written by aiinfra airgap for chart ${chart.chart.version} (appVersion ${appVersion}). Use with:`,
    '#   helm install aiinfratools ./aiinfratools-<version>.tgz -n aiinfratools --create-namespace -f values-airgap.yaml',
    'image:',
    `  registry: ${registry}`,
    `  tag: "${tag}"`,
    '  pullPolicy: IfNotPresent',
    '# imagePullSecrets: [{ name: private-registry }]   # when the registry needs credentials (create the Secret yourself)',
    'fleetops:',
    '  egressAllow: "*.svc.cluster.local"   # fleetops calls nothing outside the cluster',
    'grafana:',
    `  image: ${images[2].to}`,
    '  plugins: ""                           # baked into the image above; nothing downloaded at start',
    'collector:',
    `  image: ${images[3].to}`,
    '',
  ].join('\n');
  const dockerfile = plugins ? [
    `# Grafana with ${plugins} baked in, for clusters that can't download plugins. Build on the connected side.`,
    '# The chart mounts a volume at /var/lib/grafana, so the plugin goes elsewhere and GF_PATHS_PLUGINS points there.',
    `FROM ${gName}:${gTag}`,
    'ENV GF_PATHS_PLUGINS=/opt/grafana-plugins',
    'USER root',
    `RUN mkdir -p /opt/grafana-plugins && grafana cli --pluginsDir /opt/grafana-plugins plugins install ${plugins} && chown -R 472:0 /opt/grafana-plugins`,
    'USER 472',
    '',
  ].join('\n') : null;
  return {
    chart: { name: chart.chart.name, version: chart.chart.version, appVersion, package: `aiinfratools-${chart.chart.version}.tgz` },
    chartDir: chart.dir, registry, tag, images, valuesFile, dockerfile,
    egress: egress(v), rbac: rbac(chart.templates), ports: ports(chart.templates),
    optional: [{ id: 'dcgm-exporter', from: 'nvcr.io/nvidia/k8s/dcgm-exporter:4.2.3-4.1.3-ubuntu22.04', why: 'NVIDIA GPU metrics, when the GPU Operator is not already running it (AMD, Gaudi and Neuron exporters come with their vendors\' operators)' }],
  };
}

// what reaches out by default, and what this values file does about it
function egress(v) {
  return [
    { from: 'grafana', to: 'grafana.com (plugin download at start)', default: v['grafana.plugins'] ? 'on' : 'off', airgap: 'off: baked into the image, plugins ""' },
    { from: 'grafana', to: 'grafana.com (usage reporting, update checks)', default: 'off (GF_ANALYTICS_* false in the chart)', airgap: 'off' },
    { from: 'fleetops', to: `hosts matching egressAllow ("${v['fleetops.egressAllow']}")`, default: 'in-cluster only', airgap: 'in-cluster only' },
    { from: 'collector', to: 'the hub\'s /api/v1/write (collector.hub.url)', default: 'the fleetops in this release (hub mode)', airgap: 'in-cluster; a site sends to its hub only when you set hub.url' },
    { from: 'node-agent', to: 'the same hub, every nodeAgent.every seconds', default: 'in-cluster', airgap: 'in-cluster' },
  ];
}

// ---- the files ----------------------------------------------------------------------------------------------------
export function mirrorScript(p) {
  const q = s => `'${s.replace(/'/g, "'\\''")}'`, tar = i => `images/${i.id}.tar`;
  const L = ['#!/usr/bin/env bash', '# AIInfraTools: mirror the chart\'s images into a private registry. Written by aiinfra airgap; read it before running.',
    '# 1. On a machine with internet access:  ./mirror.sh pull      (pulls, builds Grafana with its plugin, saves images/*.tar, packages the chart)',
    '# 2. Carry this directory across.', '# 3. On a machine that reaches the private registry:  ./mirror.sh push   (loads, tags and pushes; docker login first)',
    'set -euo pipefail', 'cd "$(dirname "$0")"', 'mkdir -p images', '', 'case "${1:-}" in', 'pull)'];
  for (const i of p.images) {
    if (i.build) L.push(`  docker build --pull -f ${i.build} -t ${q(i.to)} .`);
    else L.push(`  docker pull ${q(i.from)}`, `  docker tag ${q(i.from)} ${q(i.to)}`);
    L.push(`  docker save -o ${tar(i)} ${q(i.to)}`);
  }
  // the chart this bundle was read from; AIINFRATOOLS_CHART names another copy of the same release
  const chartDir = String(p.chartDir || '../deploy/helm/aiinfratools').replace(/["$`\\]/g, '\\$&');
  L.push('  # the chart this bundle was written from (AIINFRATOOLS_CHART=DIR for another copy of the same release)',
    `  [ -f "${p.chart.package}" ] || helm package "\${AIINFRATOOLS_CHART:-${chartDir}}"`,
    '  sha256sum images/*.tar ' + p.chart.package + ' > SHA256SUMS', '  ;;', 'push)', '  sha256sum -c SHA256SUMS');
  for (const i of p.images) L.push(`  docker load -i ${tar(i)}`, `  docker push ${q(i.to)}`);
  L.push('  echo "next: helm install aiinfratools ./' + p.chart.package + ' -n aiinfratools --create-namespace -f values-airgap.yaml"', '  ;;',
    '*) echo "usage: $0 pull | push" >&2; exit 2;;', 'esac', '');
  return L.join('\n');
}

export function securitySheet(p) {
  const L = [`# AIInfraTools ${p.chart.appVersion}: security review sheet (air-gapped install)`, '',
    `Chart \`${p.chart.name}\` ${p.chart.version}, every image from \`${p.registry}\`. Written by \`aiinfra airgap\` from the chart itself.`, '',
    '## What runs', '', '| Image (mirrored) | From | Runs |', '| --- | --- | --- |',
    ...p.images.map(i => `| \`${i.to}\` | \`${i.from}\`${i.build ? ` + ${i.build}` : ''} | ${i.used} |`), '',
    '## Ports (all ClusterIP by default: reached with kubectl port-forward)', '', '| Component | Container port |', '| --- | --- |',
    ...p.ports.map(x => `| ${x.component} | ${x.port} |`), '',
    'With `nodeAgent.hostNetwork` (default on) the node agent shares the host network to read NIC counters; it listens on nothing.', '',
    '## Egress', '', '| From | To | Chart default | With values-airgap.yaml |', '| --- | --- | --- | --- |',
    ...p.egress.map(e => `| ${e.from} | ${e.to} | ${e.default} | ${e.airgap} |`), '',
    '## Kubernetes permissions (ClusterRoles; nothing is created, changed or deleted)', '', '| Role | API groups | Resources | Verbs |', '| --- | --- | --- | --- |',
    ...p.rbac.map(r => `| ${r.role} | ${r.apiGroups.join(', ')} | ${r.resources.join(', ')} | ${r.verbs.join(', ')} |`), '',
    '`fleetops.watchKubernetes: 0` removes the fleetops role. The node agent has no service account token.', '',
    '## Privileges', '',
    '- Every pod runs as non-root, with a read-only root filesystem, no privilege escalation and every capability dropped, except the node agent.',
    '- The node agent: `nodeAgent.kernelLog` (default on) runs it as root with only `CAP_SYSLOG`, to read the kernel log; `/sys` is mounted read-only. Turn both `kernelLog` and `hostNetwork` off for a namespace whose Pod Security is `baseline` or `restricted`.', '',
    '## What is stored', '',
    '- fleetops\' volume (`fleetops.persistence`): GPU metrics, GPU inventory (UUIDs, serials, PCI addresses, driver), kernel log lines, NIC counters, the names of nodes, pods and events, and any OTLP spans and logs sent to it (request-content attributes are dropped and secrets masked at ingest). Raw samples are kept `fleetops.retention.rawDays` days. No model weights.',
    '- LiteLLM spend, when scraped: per-user, per-key and per-team labels are dropped by the collector before sending.',
    '- Secrets: `fleetops-tokens` (three tokens; fleetops mounts only their SHA-256) and `grafana-admin` (a random password).', '',
    '## Before installing', '', '- Verify `SHA256SUMS` on the private side (`mirror.sh push` does).',
    '- Scan the mirrored images with your registry\'s scanner; the digests are the ones `docker push` prints.',
    '- Review `values-airgap.yaml`; add `imagePullSecrets` if the registry needs credentials.', ''];
  return L.join('\n');
}

export function files(p) {
  const bundle = { chart: p.chart, registry: p.registry, tag: p.tag, images: p.images, optional: p.optional, egress: p.egress, rbac: p.rbac, ports: p.ports };
  return Object.fromEntries([
    ['bundle.json', JSON.stringify(bundle, null, 2) + '\n'],
    ['mirror.sh', mirrorScript(p)],
    ['values-airgap.yaml', p.valuesFile],
    ...(p.dockerfile ? [['Dockerfile.grafana', p.dockerfile]] : []),
    ['SECURITY-SHEET.md', securitySheet(p)],
  ]);
}

export function write(dir, fileMap) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} is not empty: give a new or empty directory`);
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(fileMap)) fs.writeFileSync(path.join(dir, name), body, { mode: name.endsWith('.sh') ? 0o755 : 0o644 });
  return Object.keys(fileMap).map(f => path.join(dir, f));
}

// Every flag airgap reads (the usage above, README, docs/DEPLOY.md, tests; the MCP server reaches it through
// run_command with any args). Before, `--tag=0.9.0` and `--out=DIR` were not found by argv.indexOf, so the plan was for
// the chart's own tag and nothing was written, with exit 0; a misspelt flag, a bare argument and `--out` with no value
// were dropped the same way.
const BOOL = new Set(['json', 'help']), VALUE = new Set(['registry', 'tag', 'out']);
function args(argv) {
  const o = {}, bad = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { o.help = true; continue; }
    if (!a.startsWith('--')) { bad.push(`unexpected argument ${a}`); continue; }
    const eq = a.indexOf('='), k = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (BOOL.has(k)) { if (eq >= 0) bad.push(`--${k} takes no value`); else o[k] = true; continue; }
    if (!VALUE.has(k)) { bad.push(`unknown flag --${k}`); continue; }
    const v = eq >= 0 ? a.slice(eq + 1) : argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : '';
    if (v === '') bad.push(`--${k} needs a value`);
    else if (k in o) bad.push(`--${k} is given twice`);
    else o[k] = v;
  }
  if (bad.length) o.bad = bad;
  return o;
}
export function main(argv, log = s => process.stdout.write(s), err = s => process.stderr.write(s)) {
  const o = args(argv);
  if (o.help) { log(USAGE); return 0; }
  if (o.bad) { err(`aiinfra airgap: ${o.bad.join('; ')}\n\n${USAGE}`); return 2; }
  let p;
  try { p = plan({ registry: o.registry, tag: o.tag }); } catch (e) { err(`aiinfra airgap: ${e.message}\n\n${USAGE}`); return 2; }
  const out = o.out, fm = files(p);
  let written = null;
  if (out) { try { written = write(path.resolve(out), fm); } catch (e) { err(`aiinfra airgap: ${e.message}\n`); return 2; } }
  if (o.json) { log(JSON.stringify({ ...JSON.parse(fm['bundle.json']), written }, null, 2) + '\n'); return 0; }
  const L = [`AIInfraTools ${p.chart.appVersion} for an air-gapped cluster, images from ${p.registry}`, '', 'Images'];
  for (const i of p.images) L.push(`  ${i.id.padEnd(9)} ${i.from}${i.build ? ` + ${i.build}` : ''}  →  ${i.to}`);
  L.push('', 'Egress with values-airgap.yaml');
  for (const e of p.egress) L.push(`  ${e.from.padEnd(10)} ${e.to}: ${e.airgap}`);
  L.push('', `Optional: ${p.optional.map(o => `${o.from} (${o.why})`).join('; ')}`, '');
  if (written) L.push('Written:', ...written.map(f => `  ${f}`), '', 'Next: read mirror.sh and SECURITY-SHEET.md, then ./mirror.sh pull on the connected side');
  else L.push('Add --out DIR to write bundle.json, mirror.sh, values-airgap.yaml, Dockerfile.grafana and SECURITY-SHEET.md');
  log(L.join('\n') + '\n');
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
