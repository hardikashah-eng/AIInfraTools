#!/usr/bin/env node
// aiinfra plan (and `aiinfra up --plan`): what `aiinfra up` would do here, written down before it does anything. The
// installer's review step: the target and why, every step in order and whether it changes anything, the workloads and
// what they request, the volume, the Kubernetes permissions, the ports and egress, what is billed, how to undo it,
// and a fingerprint of the chart and values files. `aiinfra up --from-plan FILE` then runs exactly that command, and
// refuses if the chart, a values file, the kubectl context or the tool's version changed since the plan was read.
//
// Read-only: it reads the chart and the values files, and asks kubectl and Docker which target this machine has
// (`kubectl config current-context`, `kubectl version`, `docker info`), as `aiinfra up --detect` does. It creates no
// cluster, installs nothing, and never writes a token into the plan.
//
//   aiinfra plan [TARGET] [up.sh options…] [--out FILE] [--json]
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readChart, rbac, ports } from './airgap.mjs';
import { detect, probe as upProbe, TARGETS } from './up.mjs';
import { qty } from './preflight.mjs';
import { parseYaml } from '../inference-ops/src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHART = path.join(ROOT, 'deploy', 'helm', 'aiinfratools');
export const KIND = 'aiinfra.up.plan';
export const MAX_AGE_DAYS = 7;
const USAGE = `aiinfra plan [TARGET] [options] [--out FILE] [--json]: what aiinfra up would do here, before it does it

  TARGET and options are aiinfra up's (k8s, vm, gcp, aws, azure; --namespace, --site, --hub, --expose, --values, --demo …).
  Without a target it picks one the way aiinfra up does (kubectl's cluster, else Docker).
  --out FILE  write the plan as JSON (review it, then: aiinfra up --from-plan FILE)
  --json      print the plan as JSON
  It reads the chart and your values files and asks kubectl/Docker which target fits; it creates and installs nothing.
  A hub token is never written into the plan: aiinfra up --from-plan reads it from AIINFRATOOLS_HUB_TOKEN.
`;

// ---- the options deploy/cloud/up.sh takes (tests/plan.test.mjs checks this list against up.sh) ---------------------
export const OPTIONS = {
  '--cluster': 'value', '--namespace': 'value', '--site': 'value', '--hub': 'value', '--hub-token': 'secret', '--expose': 'value',
  '--use-existing': 'flag', '--image-tag': 'value', '--values': 'file', '--project': 'value', '--region': 'value', '--location': 'value',
  '--resource-group': 'value', '--port': 'value', '--vllm': 'value', '--litellm': 'value', '--no-node-agent': 'flag', '--demo': 'flag', '--dry-run': 'flag',
};
const DNS = /^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$/, HUB = /^https?:\/\/[A-Za-z0-9.:-]+(\/.*)?$/, TAG = /^[A-Za-z0-9._-]+$/;
const siteName = s => String(s).toLowerCase().replace(/[^a-z0-9._-]/g, '-').replace(/^[^a-z0-9]*/, '').slice(0, 63);

// argv → { target, o (option values), values: [files], hubToken: bool, argv (for up.sh, without the token) }
export function parseArgs(argv) {
  const a = argv.slice(), o = {}, values = [], clean = [];
  let target = TARGETS.includes(a[0]) ? a.shift() : null, hubToken = false;
  while (a.length) {
    const k = a.shift(), kind = OPTIONS[k];
    if (!kind) throw new Error(`unknown option ${k} (aiinfra up's options: ${Object.keys(OPTIONS).join(' ')})`);
    if (kind === 'flag') { o[k] = true; clean.push(k); continue; }
    const v = a.shift();
    if (v === undefined || v.startsWith('--')) throw new Error(`${k} needs a value`);
    if (kind === 'secret') { hubToken = true; continue; } // never kept: up --from-plan reads AIINFRATOOLS_HUB_TOKEN
    if (kind === 'file') values.push(v); else o[k] = v;
    clean.push(k, v);
  }
  // the checks up.sh makes, so a plan never records a command up.sh would refuse
  for (const k of ['--cluster', '--namespace']) if (o[k] != null && !DNS.test(o[k])) throw new Error(`${k} must be lowercase letters, digits and - (up to 40)`);
  if (o['--expose'] != null && !['private', 'internal', 'public'].includes(o['--expose'])) throw new Error('--expose private, internal or public');
  if (o['--hub'] != null && !HUB.test(o['--hub'])) throw new Error('--hub is the hub\'s fleetops URL, e.g. https://fleetops.example.com');
  if (o['--image-tag'] != null && !TAG.test(o['--image-tag'])) throw new Error('--image-tag has unexpected characters');
  if (o['--port'] != null && !/^\d+$/.test(o['--port'])) throw new Error('--port is a port number');
  if (o['--demo'] && o['--hub'] != null) throw new Error('--demo fills a new hub with synthetic data; a site (--hub) has no store');
  return { target, o, values, hubToken, argv: clean };
}

// ---- what the chart runs and asks for ------------------------------------------------------------------------------
// requests from values.yaml's flow mappings ("resources: { requests: { cpu: 500m, memory: 2Gi } … }") per section
export function requests(valuesText) {
  const out = {};
  let section = null;
  for (const line of valuesText.split('\n')) {
    const top = line.match(/^([A-Za-z][\w]*):/);
    if (top) section = top[1];
    const r = line.match(/^ {2}resources:\s*\{\s*requests:\s*\{([^}]*)\}/);
    if (section && r) {
      const cpu = (r[1].match(/cpu:\s*([\w.]+)/) || [])[1], memory = (r[1].match(/memory:\s*([\w.]+)/) || [])[1];
      out[section] = { cpu, memory };
    }
  }
  return out;
}
const cores = c => (c == null ? 0 : /m$/.test(c) ? parseFloat(c) / 1000 : parseFloat(c));
// a Kubernetes quantity in GiB: binary (Mi, Gi, Ti) and decimal (M, G, T) suffixes alike, as the API server reads them
const gib = m => (m == null ? 0 : qty(m) / 2 ** 30);

// your --values files over the chart's values, as helm merges them: later files win, a map merges key by key. The plan
// reads the chart as dotted scalars (readChart) and the requests per section (requests()); both take your overrides,
// so the volume, its class, the requests and the images in the plan are the ones that would be installed.
const flatten = (o, pre = '', out = {}) => {
  for (const [k, x] of Object.entries(o || {})) {
    if (x && typeof x === 'object' && !Array.isArray(x)) flatten(x, `${pre}${k}.`, out);
    else if (!Array.isArray(x)) out[`${pre}${k}`] = x == null ? '' : String(x);
  }
  return out;
};
// files: [[name, text]], in the order given on the command line
export function withValues(values, req, files) {
  const v = { ...values }, r = Object.fromEntries(Object.entries(req).map(([k, x]) => [k, { ...x }]));
  for (const [name, text] of files) {
    const doc = parseYaml(String(text));
    if (doc == null) continue;
    if (typeof doc !== 'object' || Array.isArray(doc)) throw new Error(`values file ${name} is not a YAML mapping`);
    const f = flatten(doc);
    Object.assign(v, f);
    for (const [k, x] of Object.entries(f)) {
      const m = k.match(/^([A-Za-z]\w*)\.resources\.requests\.(cpu|memory)$/);
      if (m) (r[m[1]] = r[m[1]] || {})[m[2]] = x;
    }
  }
  return { values: v, requests: r };
}
const round = (x, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

// sha256 of every file under the chart, in a fixed order, and of each values file: what --from-plan compares
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
export function chartDigest(dir = CHART) {
  const files = [];
  const walk = d => { for (const f of fs.readdirSync(d, { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else files.push(p); } };
  walk(dir);
  const h = crypto.createHash('sha256');
  for (const f of files) h.update(path.relative(dir, f)).update('\0').update(fs.readFileSync(f)).update('\0');
  return h.digest('hex');
}

const DEMO_STEP = { id: 'demo', what: 'load the demo into the empty store: synthetic records (source "demo"), a small fleet\'s last day with one GPU fault, and a week of training jobs', changes: true };
const KUBE_STEPS = {
  gcp: (o, c) => [
    o['--use-existing'] ? { id: 'cluster', what: `use GKE cluster ${c.cluster} in ${c.region}; stop if it does not exist`, changes: false }
      : { id: 'cluster', what: `create GKE Autopilot cluster ${c.cluster} in ${c.region} (project ${c.project}) if it does not exist, after enabling container.googleapis.com`, changes: true, minutes: 10 },
    { id: 'credentials', what: `gcloud container clusters get-credentials ${c.cluster}: adds a context to your kubeconfig`, changes: true },
  ],
  aws: (o, c) => [
    o['--use-existing'] ? { id: 'cluster', what: `use EKS cluster ${c.cluster} in ${c.region}; stop if it does not exist`, changes: false }
      : { id: 'cluster', what: `create EKS Auto Mode cluster ${c.cluster} in ${c.region} with eksctl if it does not exist (eksctl and helm are installed to ~/.local/bin when missing, checksums verified)`, changes: true, minutes: 15 },
    { id: 'credentials', what: `aws eks update-kubeconfig --name ${c.cluster}: adds a context to your kubeconfig`, changes: true },
  ],
  azure: (o, c) => [
    o['--use-existing'] ? { id: 'cluster', what: `use AKS cluster ${c.cluster} in resource group ${c.rg}; stop if it does not exist`, changes: false }
      : { id: 'cluster', what: `create resource group ${c.rg} in ${c.location} if missing, and AKS cluster ${c.cluster} (free tier, one Standard_D4s_v5 node) if it does not exist`, changes: true, minutes: 10 },
    { id: 'credentials', what: `az aks get-credentials -n ${c.cluster}: adds a context to your kubeconfig`, changes: true },
  ],
  k8s: (o, c) => [{ id: 'cluster', what: `use the cluster of kubectl's current context${c.context ? ` "${c.context}"` : ''}; nothing is created outside it`, changes: false }],
};
// what the cloud bills for what up.sh creates; prices vary by region and contract, so no figure is guessed here
const NEW_CLUSTER = {
  gcp: 'a new GKE Autopilot cluster bills the pods\' requests per second plus the cluster management fee',
  aws: 'a new EKS cluster bills its control plane per hour, and Auto Mode adds its management fee to the EC2 instances it starts',
  azure: 'a new AKS cluster (free tier: no control-plane fee) bills its one Standard_D4s_v5 VM',
};
const DISK = { gcp: 'a persistent disk', aws: 'a gp3 volume', azure: 'a managed disk', k8s: 'a volume of the cluster\'s default class' };
function billing(target, o, hub, size, storageClass) {
  if (target === 'vm') return 'nothing new: containers on this machine';
  const parts = [o['--use-existing'] || target === 'k8s' ? 'nothing new for the cluster: the pods run on its nodes' : NEW_CLUSTER[target]];
  // a storageClass in your values replaces the default (and, on eks, the gp3 class the chart would make)
  if (hub) parts.push(storageClass ? `a ${size} volume of class ${storageClass} for the store` : `${DISK[target]} of ${size} for the store`);
  return parts.join('; ');
}

// down.sh with the options that name what up.sh made
const DOWN = ['--cluster', '--namespace', '--project', '--region', '--location', '--resource-group'];
function undo(target, o, kube) {
  const args = DOWN.filter(k => o[k] != null).flatMap(k => [k, o[k]]);
  const keep = !kube ? '' : target === 'k8s' ? ' (add --keep-data to keep the store\'s volume)' : ' (add --keep-data to keep the store\'s volume, --keep-cluster to keep the cluster)';
  return `aiinfra down ${[target, ...args].join(' ')}${keep}`;
}

// the images up.sh takes from a clone when no --image-tag is given (clone_image_tag in deploy/cloud/lib.sh): '' for the
// npm package and a release's own checkout
export function cloneImageTag(root = ROOT) {
  const r = spawnSync('bash', ['-c', '. "$1" && clone_image_tag', 'bash', path.join(root, 'deploy', 'cloud', 'lib.sh')], { encoding: 'utf8' });
  return r.status === 0 && TAG.test(r.stdout) ? r.stdout : '';
}

// cloneTag: cloneImageTag()'s answer. The plan's command then names it, so --from-plan runs the images reviewed.
export function makePlan(argv, { cloneTag = '', probe, chart = readChart(), chartDir = CHART, version, now = new Date(), readFile = f => fs.readFileSync(f) } = {}) {
  const p = parseArgs(argv);
  let target = p.target, why = 'given on the command line';
  if (!target) {
    const d = detect(probe);
    if (!d.target) { const e = new Error(`${d.why}. Pick a target: ${d.next.join('; ')}`); e.code = 2; throw e; }
    target = d.target; why = d.why;
  }
  const o = p.o, kube = target !== 'vm', siteMode = !!o['--hub'];
  const context = target === 'k8s' && probe && probe.context ? probe.context() : null;
  const c = {
    cluster: o['--cluster'] || 'aiinfratools', namespace: o['--namespace'] || 'aiinfratools', context,
    region: o['--region'] || (target === 'gcp' ? 'us-central1' : 'the AWS CLI\'s region, else us-east-1'),
    project: o['--project'] || 'from gcloud config', location: o['--location'] || 'eastus', rg: o['--resource-group'] || 'aiinfratools-rg',
  };
  // the site name up.sh will use; when it is only known at run time (the AWS CLI's region, the host name), say so
  const known = o['--site'] || { gcp: `gcp-${o['--region'] || 'us-central1'}`, aws: o['--region'] && `aws-${o['--region']}`, azure: `azure-${c.location}`, k8s: context }[target];
  const site = known ? siteName(known) : { aws: 'aws-<the AWS CLI\'s region>', k8s: '<kubectl\'s context name>', vm: '<this machine\'s host name>' }[target];
  const autopilot = target === 'gcp';
  const demo = !!o['--demo']; // a hub with synthetic data only: no collector, no node agent, not reading the cluster
  const nodeAgent = !o['--no-node-agent'] && !autopilot && !demo;
  const expose = o['--expose'] || 'private';
  // up.sh hands --values files to helm only (a Kubernetes target); the single-machine targets do not read them
  const { values: v, requests: req } = withValues(chart.values, requests(fs.readFileSync(path.join(chart.dir, 'values.yaml'), 'utf8')), kube ? p.values.map(f => [f, readFile(f)]) : []);
  if (cloneTag && !o['--image-tag'] && !(kube && v['image.tag']) && (kube || siteMode)) { // the vm hub builds from the clone
    o['--image-tag'] = cloneTag; p.argv.push('--image-tag', cloneTag);
  }
  const tag = o['--image-tag'] || (kube && v['image.tag']) || chart.chart.appVersion;
  const warnings = [];

  // ---- steps ----
  const steps = [];
  if (kube) {
    steps.push(...KUBE_STEPS[target](o, c));
    const sets = { platform: { gcp: 'gke', aws: 'eks', azure: 'aks' }[target] || 'generic (gke or aks when the nodes say so)', site };
    if (o['--image-tag']) sets['image.tag'] = o['--image-tag'];
    if (!nodeAgent) sets['nodeAgent.enabled'] = 'false';
    if (demo) Object.assign(sets, { 'collector.enabled': 'false', 'fleetops.watchKubernetes': '0' });
    if (expose === 'internal') Object.assign(sets, { 'expose.type': 'LoadBalancer', 'expose.internal': 'true' });
    if (expose === 'public') Object.assign(sets, { 'expose.type': 'LoadBalancer', 'expose.internal': 'false' });
    if (siteMode) Object.assign(sets, { 'fleetops.enabled': 'false', 'grafana.enabled': 'false', 'web.enabled': 'false', 'collector.hub.url': o['--hub'] });
    if (siteMode) steps.push({ id: 'token', what: 'the hub token (AIINFRATOOLS_HUB_TOKEN) goes into a temporary values file (mode 0600, deleted on exit), never onto the command line', changes: false });
    steps.push({ id: 'helm', what: `helm upgrade --install aiinfratools (chart ${chart.chart.version}, images ${tag}) into namespace ${c.namespace}, created if missing; waits up to 15 minutes for every pod`, changes: true, minutes: 5, sets, values: p.values.slice() });
    if (demo) steps.push(DEMO_STEP);
  } else if (siteMode) {
    steps.push({ id: 'collector', what: `docker run aiinfratools-collector (prom/prometheus agent): scrapes this machine's GPU exporters, vLLM and LiteLLM, remote-writes to ${o['--hub']}`, changes: true });
    if (nodeAgent) steps.push({ id: 'node-agent', what: `docker run aiinfratools-node-agent (fleetops image ${tag}): kernel log, GPU inventory and NIC counters to ${o['--hub']} every 5 minutes`, changes: true });
  } else {
    steps.push({ id: 'hub', what: `Docker Compose hub on this machine: fleetops, Grafana and the pages, built from this repository; fleetops on port ${o['--port'] || '9400, or the next free port (dcgm-exporter often has 9400)'}`, changes: true, minutes: 5 });
    if (demo) steps.push(DEMO_STEP);
    else steps.push({ id: 'collector', what: 'docker run aiinfratools-collector: this machine\'s GPU exporters (9400, 5000), vLLM and LiteLLM, to the hub', changes: true });
    if (nodeAgent) steps.push({ id: 'node-agent', what: 'docker run aiinfratools-node-agent: kernel log, GPU inventory and NIC counters every 5 minutes', changes: true });
  }
  if (target === 'k8s' && !context) warnings.push('kubectl has no current context here: up.sh will stop until it has one (get the cluster\'s kubeconfig from your provider or admin)');
  if (autopilot && !o['--no-node-agent'] && !demo) warnings.push('GKE Autopilot refuses the node agent (host network, CAP_SYSLOG): it is turned off; import the kernel log from Cloud Logging instead');
  if (expose === 'public') warnings.push('public: fleetops, Grafana and the pages get internet-facing addresses; put TLS in front, and keep the tokens and the Grafana password');
  if (target === 'vm' && !siteMode) warnings.push(fs.existsSync(path.join(ROOT, 'deploy', 'web', 'Dockerfile'))
    ? 'the single-machine hub builds its images from this clone (a few minutes); --image-tag TAG pulls the published ones instead'
    : 'the single-machine hub pulls the published images from ghcr.io (this machine needs to reach ghcr.io, and docker.io for the collector); tokens and settings go to ~/.aiinfratools/compose');
  if (demo) warnings.push(`demo: the hub holds synthetic data only and collects nothing. Remove it before installing for real: ${undo(target, o, kube)}${kube ? '' : ' && docker volume rm fleetops_fleetops-data'}`);
  if (siteMode) warnings.push(`site mode: the hub token is never in a plan${p.hubToken ? ' (the one given was left out)' : ''}; set AIINFRATOOLS_HUB_TOKEN to the hub's collector token before aiinfra up --from-plan`);

  // ---- workloads, storage, permissions ----
  const watcher = kube && siteMode && v['clusterWatcher.enabled'] !== 'false' && v['clusterWatcher.enabled'] !== false;
  const comp = (component, kind, image, r, on, extra = {}) => ({ component, kind, image, requests: r || {}, enabled: on, ...extra });
  const own = `${v['image.registry']}/`;
  const workloads = [
    comp('fleetops', 'Deployment', `${own}${v['fleetops.image']}:${tag}`, req.fleetops, !siteMode),
    comp('fleetops-retention', 'CronJob', `${own}${v['fleetops.image']}:${tag}`, { cpu: '250m', memory: '1Gi' }, !siteMode, { when: 'daily, for minutes' }),
    comp('grafana', 'Deployment', v['grafana.image'].includes('/') ? v['grafana.image'] : `${own}${v['grafana.image']}`, req.grafana, !siteMode),
    comp('web', 'Deployment', `${own}${v['web.image']}:${tag}`, req.web, !siteMode),
    comp('collector', 'Deployment', v['collector.image'], req.collector, !demo),
    comp('cluster-watcher', 'Deployment', `${own}${v['fleetops.image']}:${tag}`, req.clusterWatcher, watcher),
    comp('node-agent', 'DaemonSet', `${own}${v['fleetops.image']}:${tag}`, req.nodeAgent, nodeAgent, { perNode: 'one per GPU node' }),
  ].filter(w => w.enabled);
  const steady = workloads.filter(w => !w.perNode && !w.when);
  const totals = {
    cpu: round(steady.reduce((n, w) => n + cores(w.requests.cpu), 0)), memoryGiB: round(steady.reduce((n, w) => n + gib(w.requests.memory), 0)),
    perGpuNode: nodeAgent ? { cpu: cores(req.nodeAgent && req.nodeAgent.cpu), memoryGiB: round(gib(req.nodeAgent && req.nodeAgent.memory), 3) } : null,
    storageGiB: siteMode || !kube ? 0 : round(gib(v['fleetops.persistence.size'])),
  };
  const storage = kube && !siteMode ? [{ name: 'fleetops', size: v['fleetops.persistence.size'], storageClass: v['fleetops.persistence.storageClass'] || (target === 'aws' ? 'gp3 (made by the chart)' : 'the cluster default'), keptOnUninstall: v['fleetops.persistence.keep'] === 'true' }] : [];
  const privileges = [];
  if (nodeAgent) privileges.push(kube ? 'node agent: root with only CAP_SYSLOG to read the kernel log, host network for NIC counters, /sys read-only (needs a namespace whose pod security allows it)'
    : 'node agent container: root with only CAP_SYSLOG, host network, /sys read-only, read-only root filesystem, no-new-privileges');
  privileges.push(kube ? 'every other pod: non-root, read-only root filesystem, no privilege escalation, all capabilities dropped' : demo ? 'fleetops and the pages: non-root, read-only root filesystem' : 'collector container: your user, read-only, host network (scrapes 127.0.0.1)');
  const roles = kube ? rbac(chart.templates).filter(r => (r.role !== 'fleetops' || !siteMode) && (r.role !== 'fleetops' || (v['fleetops.watchKubernetes'] !== '0' && !demo)) && (r.role !== 'collector' || !demo) && (r.role !== 'cluster-watcher' || watcher)) : [];
  const egress = siteMode ? [`${['collector', watcher && 'cluster watcher', nodeAgent && 'node agent'].filter(Boolean).join(', ').replace(/, ([^,]*)$/, ' and $1')} → ${o['--hub']}`] : [v['grafana.plugins'] ? `none outside the cluster by default, except Grafana downloading its plugins at start (${v['grafana.plugins']}): grafana.com` : 'none outside the cluster or machine by default'];
  if (kube) egress.push(`the nodes pull images from ${[...new Set(workloads.map(w => w.image.split('/')[0].includes('.') ? w.image.split('/')[0] : 'docker.io'))].join(' and ')}`);

  // ---- the command and the fingerprint ----
  const command = ['deploy/cloud/up.sh', target, ...p.argv];
  const valuesFiles = p.values.map(f => ({ file: f, sha256: sha(readFile(f)) }));
  const plan = {
    kind: KIND, version: 1, aiinfra: version, createdAt: now.toISOString(), target, why,
    role: siteMode ? 'site' : 'hub', site, namespace: kube ? c.namespace : null, context, expose: kube && !siteMode ? expose : null,
    command, steps, workloads, totals, storage, rbac: roles, ports: kube ? ports(chart.templates).filter(x => !siteMode || x.component === 'collector') : [],
    egress, privileges, billing: billing(target, o, !siteMode, v['fleetops.persistence.size'], v['fleetops.persistence.storageClass']),
    undo: undo(target, o, kube),
    warnings,
    fingerprint: { chart: chartDigest(chartDir), chartVersion: chart.chart.version, values: valuesFiles },
  };
  return plan;
}

// ---- checking a plan before running it (aiinfra up --from-plan) -----------------------------------------------------
// → { ok, problems: [..], argv } where argv is what to hand to up.sh
export function verify(plan, { probe, chartDir = CHART, version, now = new Date(), readFile = f => fs.readFileSync(f), env = process.env } = {}) {
  const problems = [];
  if (!plan || plan.kind !== KIND || plan.version !== 1) return { ok: false, problems: ['this is not a plan written by aiinfra plan (kind aiinfra.up.plan, version 1)'] };
  if (!Array.isArray(plan.command) || plan.command[0] !== 'deploy/cloud/up.sh' || !TARGETS.includes(plan.command[1])) return { ok: false, problems: ['the plan\'s command is not deploy/cloud/up.sh with a known target'] };
  let parsed;
  try { parsed = parseArgs(plan.command.slice(1)); } catch (e) { return { ok: false, problems: [`the plan's command does not parse: ${e.message}`] }; }
  if (parsed.hubToken) problems.push('the plan carries a hub token: plans never should; write a new one');
  if (plan.aiinfra !== version) problems.push(`written by aiinfra ${plan.aiinfra}, this is ${version}: write a new plan`);
  const age = (now - new Date(plan.createdAt)) / 86400000;
  if (!(age >= 0 && age <= MAX_AGE_DAYS)) problems.push(`written ${Number.isFinite(age) ? `${Math.floor(age)} days ago` : 'at an unknown time'}: plans are good for ${MAX_AGE_DAYS} days; write a new one`);
  if (chartDigest(chartDir) !== (plan.fingerprint || {}).chart) problems.push('the chart changed since the plan was written (deploy/helm/aiinfratools): write a new plan and review it');
  for (const f of (plan.fingerprint || {}).values || []) {
    let now2 = null;
    try { now2 = sha(readFile(f.file)); } catch { problems.push(`values file ${f.file} is gone`); continue; }
    if (now2 !== f.sha256) problems.push(`values file ${f.file} changed since the plan was written`);
  }
  if (plan.target === 'k8s') {
    const ctx = probe && probe.context ? probe.context() : null;
    if (ctx !== plan.context) problems.push(`kubectl's current context is "${ctx}", the plan was written for "${plan.context}"`);
  }
  if (plan.role === 'site' && !env.AIINFRATOOLS_HUB_TOKEN) problems.push('a site plan needs the hub token in AIINFRATOOLS_HUB_TOKEN (plans never store it)');
  return { ok: problems.length === 0, problems, argv: plan.command.slice(1) };
}

// ---- text -----------------------------------------------------------------------------------------------------------
export function render(p) {
  const L = [`aiinfra up plan: ${p.target} (${p.why}), ${p.role}${p.site ? ` "${p.site}"` : ''}${p.namespace ? `, namespace ${p.namespace}` : ''}`, '', 'Steps'];
  p.steps.forEach((s, i) => L.push(`  ${i + 1}. ${s.changes ? '[changes]' : '[reads]  '} ${s.what}${s.minutes ? ` (about ${s.minutes} min)` : ''}`));
  const sets = (p.steps.find(s => s.id === 'helm') || {}).sets;
  if (sets) L.push(`     --set ${Object.entries(sets).map(([k, x]) => `${k}=${x}`).join(' ')}${(p.steps.find(s => s.id === 'helm').values || []).map(f => ` -f ${f}`).join('')}`);
  L.push('', 'Runs');
  for (const w of p.workloads) L.push(`  ${w.component.padEnd(19)} ${w.kind.padEnd(10)} ${String(w.requests.cpu || '-').padStart(5)} CPU ${String(w.requests.memory || '-').padStart(6)}  ${w.image}${w.perNode ? `  (${w.perNode})` : w.when ? `  (${w.when})` : ''}`);
  L.push(`  requests: ${p.totals.cpu} CPU and ${p.totals.memoryGiB} GiB${p.totals.perGpuNode ? `, plus ${p.totals.perGpuNode.cpu} CPU and ${p.totals.perGpuNode.memoryGiB} GiB per GPU node` : ''}${p.storage.length ? `; a ${p.storage[0].size} volume (${p.storage[0].storageClass}${p.storage[0].keptOnUninstall ? ', kept on uninstall' : ''})` : ''}`);
  if (p.rbac.length) { L.push('', 'Kubernetes permissions (cluster-wide, read-only)'); for (const r of p.rbac) L.push(`  ${r.role.padEnd(10)} ${r.verbs.join(',').padEnd(15)} ${r.resources.join(', ')} (${r.apiGroups.join(', ')})`); }
  L.push('', 'Privileges', ...p.privileges.map(x => `  ${x}`), '', 'Egress', ...p.egress.map(x => `  ${x}`), '', `Billed: ${p.billing}`, `Undo: ${p.undo}`);
  if (p.warnings.length) L.push('', 'Read first', ...p.warnings.map(x => `  ! ${x}`));
  L.push('', `Command: ${p.command.join(' ')}`, `Chart ${p.fingerprint.chartVersion}, fingerprint ${p.fingerprint.chart.slice(0, 12)}…${p.fingerprint.values.length ? `; values files ${p.fingerprint.values.map(f => `${f.file} ${f.sha256.slice(0, 12)}…`).join(', ')}` : ''}`);
  return L.join('\n') + '\n';
}

const version = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
export function main(argv, { cloneTag = cloneImageTag(), probe, log = s => process.stdout.write(s), err = s => process.stderr.write(s), write = (f, s) => fs.writeFileSync(f, s, { mode: 0o644 }) } = {}) {
  if (argv.includes('-h') || argv.includes('--help')) { log(USAGE); return 0; }
  const a = argv.slice(), take = k => { const i = a.indexOf(k); if (i < 0) return undefined; const v = a[i + 1]; a.splice(i, v !== undefined && !v.startsWith('--') ? 2 : 1); return v !== undefined && !v.startsWith('--') ? v : ''; };
  // --json takes no value: take() would swallow what follows it (`plan --json k8s` lost its target and auto-detected one)
  const json = a.includes('--json');
  for (let i; (i = a.indexOf('--json')) >= 0;) a.splice(i, 1);
  const out = take('--out');
  if (out === '') { err('aiinfra plan: --out needs a file name\n'); return 2; }
  let p;
  // e.code is an exit code only when makePlan set one (2: no target); a missing values file's is the string ENOENT
  try { p = makePlan(a, { cloneTag, probe, version: version() }); } catch (e) { err(`aiinfra plan: ${e.message}\n`); return Number.isInteger(e.code) ? e.code : 2; }
  if (out) write(out, JSON.stringify(p, null, 2) + '\n');
  log(json ? JSON.stringify(p, null, 2) + '\n' : render(p) + (out ? `\nWritten to ${out}. Review it, then: aiinfra up --from-plan ${out}\n` : '\nTo keep it and run exactly this: aiinfra up --plan plan.json, then aiinfra up --from-plan plan.json\n'));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2), { probe: upProbe }));
