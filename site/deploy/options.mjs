// The deploy wizard's catalog and command builder: every target, flag and Helm value the wizard offers, and the
// commands it writes from a person's choices. It has no imports and no side effects, so it runs as it is in the page
// (scripts/build-site.mjs inlines it into site/deploy/index.html) and in the tests, which check every flag, default
// and Helm value here against deploy/cloud/up.sh, deploy/cloud/down.sh, bin/up.mjs, bin/doctor.mjs and the chart's
// values.yaml, so the page cannot offer an option the scripts do not take.
//
// Nothing here runs anything or sends anything: it returns text. User input reaches a command only shell-quoted, and
// only after the same checks up.sh makes (DNS labels, the hub URL, the image tag, the port), so a value cannot add a
// command. The hub token never goes into the page: site commands read it from AIINFRATOOLS_HUB_TOKEN.

export const REPO = 'https://github.com/hardikashah-eng/AIInfraTools';

export const TARGETS = {
  k8s: { name: 'An existing Kubernetes cluster', what: 'the cluster kubectl points at: a neocloud\'s managed Kubernetes (CoreWeave, Nebius, Lambda, Crusoe, …), on-prem, k3s', shell: 'any shell where kubectl get nodes works', kube: true },
  gcp: { name: 'Google Cloud (GKE Autopilot)', what: 'a GKE Autopilot cluster, made if missing, then the chart', shell: 'Google Cloud Shell, or a shell with gcloud signed in', kube: true, cloud: true },
  aws: { name: 'AWS (EKS Auto Mode)', what: 'an EKS Auto Mode cluster made with eksctl if missing, then the chart', shell: 'AWS CloudShell, or a shell with the AWS CLI signed in (up.sh installs helm and eksctl)', kube: true, cloud: true },
  azure: { name: 'Azure (AKS)', what: 'a resource group and a one-node AKS cluster (free tier) if missing, then the chart', shell: 'Azure Cloud Shell, or a shell with az signed in', kube: true, cloud: true },
  vm: { name: 'One machine with Docker', what: 'a bare GPU server or VM: fleetops, Grafana and the pages with Docker Compose, plus a collector and node agent for this machine', shell: 'a shell on that machine, with Docker running', kube: false },
};

// Every option deploy/cloud/up.sh takes (the wizard offers all but --dry-run as a field; --dry-run is the preview
// switch). targets: where it applies; down: deploy/cloud/down.sh takes it too; check: the validation up.sh makes.
export const FLAGS = [
  { key: 'cluster', flag: '--cluster', arg: 'NAME', def: 'aiinfratools', targets: ['gcp', 'aws', 'azure'], down: true, check: 'dns', label: 'Cluster name', help: 'the managed cluster to use, or to make' },
  { key: 'namespace', flag: '--namespace', arg: 'NS', def: 'aiinfratools', targets: ['k8s', 'gcp', 'aws', 'azure'], down: true, check: 'dns', label: 'Namespace', help: 'where the chart installs' },
  { key: 'site', flag: '--site', arg: 'NAME', def: '', targets: ['k8s', 'gcp', 'aws', 'azure', 'vm'], check: 'site', label: 'Site name', help: 'this site\'s name on its records (default: the cloud and region, the kubectl context, or the host name)' },
  { key: 'project', flag: '--project', arg: 'P', def: '', targets: ['gcp'], down: true, check: 'word', label: 'Google Cloud project', help: 'default: gcloud config get-value project' },
  { key: 'region', flag: '--region', arg: 'R', def: { gcp: 'us-central1', aws: 'us-east-1' }, targets: ['gcp', 'aws'], down: true, check: 'word', label: 'Region', help: 'gcp: us-central1; aws: the CLI\'s configured region, else us-east-1' },
  { key: 'location', flag: '--location', arg: 'L', def: 'eastus', targets: ['azure'], down: true, check: 'word', label: 'Azure location' },
  { key: 'resourceGroup', flag: '--resource-group', arg: 'G', def: 'aiinfratools-rg', targets: ['azure'], down: true, check: 'word', label: 'Resource group' },
  { key: 'useExisting', flag: '--use-existing', bool: true, targets: ['gcp', 'aws', 'azure'], label: 'Use an existing cluster only', help: 'never create a cluster; fail if it is missing' },
  { key: 'expose', flag: '--expose', arg: 'private|internal|public', def: 'private', choices: ['private', 'internal', 'public'], targets: ['k8s', 'gcp', 'aws', 'azure'], hubOnly: true, label: 'How it is reached',
    help: 'private: kubectl port-forward only; internal: a load balancer on the private network (a hub other sites reach over VPN or interconnect); public: internet-facing (put TLS in front)' },
  { key: 'imageTag', flag: '--image-tag', arg: 'TAG', def: '', targets: ['k8s', 'gcp', 'aws', 'azure', 'vm'], check: 'tag', label: 'Image tag', help: 'default: the chart\'s release; main for the latest commit, or sha-…' },
  { key: 'noNodeAgent', flag: '--no-node-agent', bool: true, targets: ['k8s', 'gcp', 'aws', 'azure', 'vm'], label: 'No node agent', help: 'skip the per-node agent (kernel log, GPU inventory, NIC counters); off on GKE Autopilot anyway' },
  { key: 'demo', flag: '--demo', bool: true, hubOnly: true, targets: ['k8s', 'gcp', 'aws', 'azure', 'vm'], label: 'Demo data only', help: 'a new hub filled with synthetic data, to look around; nothing real is collected. Remove it before installing for real' },
  { key: 'port', flag: '--port', arg: 'P', def: '', targets: ['vm'], hubOnly: true, check: 'port', label: 'fleetops port', help: 'default 9400, or the next free port when dcgm-exporter has it' },
  { key: 'vllm', flag: '--vllm', arg: 'HOST:PORT[,…]', def: '127.0.0.1:8000', targets: ['vm'], check: 'targets', label: 'vLLM to scrape', help: '"none" for no vLLM' },
  { key: 'litellm', flag: '--litellm', arg: 'HOST:PORT[,…]', def: '127.0.0.1:4000', targets: ['vm'], check: 'targets', label: 'LiteLLM to scrape', help: '"none" for no LiteLLM' },
  { key: 'hub', flag: '--hub', arg: 'URL', def: '', targets: ['k8s', 'gcp', 'aws', 'azure', 'vm'], check: 'hub', label: 'Hub URL', help: 'site mode: the hub\'s fleetops URL' },
  { key: 'hubToken', flag: '--hub-token', arg: 'T', secret: true, targets: ['k8s', 'gcp', 'aws', 'azure', 'vm'], label: 'Hub token', help: 'never typed into this page: read from AIINFRATOOLS_HUB_TOKEN' },
  { key: 'values', flag: '--values', arg: 'FILE', targets: ['k8s', 'gcp', 'aws', 'azure'], label: 'Values file', help: 'written by the wizard when any chart value below is set' },
  { key: 'dryRun', flag: '--dry-run', bool: true, targets: ['k8s', 'gcp', 'aws', 'azure', 'vm'], down: true, label: 'Preview first', help: 'print what would run; change nothing' },
];
// Options only deploy/cloud/down.sh takes
export const DOWN_ONLY = ['--keep-cluster', '--keep-data'];
// What bin/up.mjs adds on top of up.sh, and what bin/doctor.mjs takes
export const UP_ONLY = ['--detect', '--plan', '--from-plan'];
export const DOCTOR_FLAGS = ['--url', '--token', '--k8s', '--namespace', '--json'];

// Helm values the wizard can set (Kubernetes targets), by their path in deploy/helm/aiinfratools/values.yaml. A site
// joining a hub runs only the collector and node agent, so only the values marked site apply there.
export const VALUES = [
  { key: 'storageClass', path: 'fleetops.persistence.storageClass', type: 'word', label: 'Storage class', help: 'the store\'s volume; empty: the cluster default' },
  { key: 'storeSize', path: 'fleetops.persistence.size', type: 'quantity', label: 'Store size', help: '50Gi by default; about 1.1 GB a day at 10,000 GPUs every 10 s' },
  { key: 'rawDays', path: 'fleetops.retention.rawDays', type: 'int', label: 'Days of raw data kept', help: '7 by default; older data stays as hourly rollups' },
  { key: 'tokensSecret', path: 'tokens.existingSecret', type: 'dns', label: 'Existing tokens Secret', help: 'your own Secret with keys admin, collector, grafana and tokens.jsonl' },
  { key: 'runtimeClassName', path: 'nodeAgent.runtimeClassName', type: 'dns', site: true, label: 'Node agent runtime class', help: '"nvidia" where the NVIDIA runtime is not the default' },
  { key: 'ingressClass', path: 'ingress.className', type: 'dns', label: 'Ingress class', help: 'setting any Ingress host turns the Ingress on' },
  { key: 'hostFleetops', path: 'ingress.hosts.fleetops', type: 'host', label: 'Ingress host: fleetops' },
  { key: 'hostGrafana', path: 'ingress.hosts.grafana', type: 'host', label: 'Ingress host: Grafana' },
  { key: 'hostWeb', path: 'ingress.hosts.web', type: 'host', label: 'Ingress host: the pages' },
  { key: 'tlsSecret', path: 'ingress.tls.secretName', type: 'dns', label: 'Ingress TLS Secret' },
];
export const VALUES_FILE = 'aiinfratools-values.yaml';

// ---- checks (the same ones up.sh and lib.sh make) ---------------------------------------------------------------
export const PATTERNS = {
  dns: /^[a-z0-9]([-a-z0-9]{0,38}[a-z0-9])?$/,
  hub: /^https?:\/\/[A-Za-z0-9.:-]+(\/.*)?$/,
  tag: /^[A-Za-z0-9._-]+$/,
  port: /^[0-9]+$/,
  word: /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/,
  targets: /^(none|[A-Za-z0-9.-]+:[0-9]{1,5}(,[A-Za-z0-9.-]+:[0-9]{1,5})*)$/,
  quantity: /^[0-9]+(\.[0-9]+)?(Ki|Mi|Gi|Ti|Pi|K|M|G|T|P)?$/,
  int: /^[0-9]{1,5}$/,
  host: /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)+$/,
  dnsSubdomain: /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/,
};
const WHY = {
  dns: 'lowercase letters, digits and - (up to 40)', hub: 'the hub\'s fleetops URL, e.g. https://fleetops.example.com', tag: 'letters, digits, . _ -',
  port: 'a port number (1 to 65535)', word: 'letters, digits, . _ - (up to 63)', targets: 'HOST:PORT[,HOST:PORT…], or none', quantity: 'a Kubernetes quantity such as 50Gi',
  int: 'a whole number', host: 'a host name such as fleetops.example.com', site: 'letters, digits, . _ -',
};
// what lib.sh's site_name makes of a name: tr works on bytes, so A-Z to lowercase and every other byte outside
// a-z 0-9 . _ - (each byte of a UTF-8 character too) to -, then no leading punctuation, 63 characters
export const siteName = s => [...new TextEncoder().encode(String(s))]
  .map(b => (b >= 65 && b <= 90 ? String.fromCharCode(b + 32) : /[a-z0-9._-]/.test(String.fromCharCode(b)) && b < 128 ? String.fromCharCode(b) : '-'))
  .join('').replace(/^[^a-z0-9]*/, '').slice(0, 63);
export function valid(kind, v) {
  if (kind === 'site') return siteName(v) !== '';
  if (kind === 'port') return PATTERNS.port.test(v) && +v >= 1 && +v <= 65535;
  if (kind === 'dns' && v.length > 40) return false;
  return (PATTERNS[kind] || PATTERNS.word).test(v);
}

// POSIX single quotes, only when needed: a value can never close the quote or start another command
export function shq(v) {
  const s = String(v);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}
// a YAML scalar: always double-quoted (escapes \ and "), so no value is read as YAML syntax
export const yq = v => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// ---- the values file ---------------------------------------------------------------------------------------------
export function valuesYaml(values = {}, { site = false } = {}) {
  const set = {};
  const put = (p, v) => { const ks = p.split('.'); let o = set; for (const k of ks.slice(0, -1)) o = o[k] = o[k] || {}; o[ks[ks.length - 1]] = v; };
  for (const v of VALUES) {
    const x = values[v.key];
    if (x === undefined || x === null || String(x).trim() === '' || (site && !v.site)) continue;
    put(v.path, v.type === 'int' ? Number(String(x).trim()) : String(x).trim());
  }
  if (set.ingress && set.ingress.hosts) put('ingress.enabled', true);
  if (!Object.keys(set).length) return null;
  const out = [];
  const walk = (o, ind) => {
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') { out.push(`${' '.repeat(ind)}${k}:`); walk(v, ind + 2); }
      else out.push(`${' '.repeat(ind)}${k}: ${typeof v === 'string' ? yq(v) : v}`);
    }
  };
  walk(set, 0);
  return `# AIInfraTools chart values from the deploy wizard (deploy/helm/aiinfratools/values.yaml has every value)\n${out.join('\n')}\n`;
}

// ---- the commands ------------------------------------------------------------------------------------------------
// state: { target, mode: 'hub' | 'site', options: { key: value }, values: { key: value } }
// → { ok, errors: [{ key, message }], notes: [string], steps: [{ title, command, why }], values: text | null, valuesFile }
export function generate(state = {}) {
  const target = state.target;
  const errors = [], notes = [], steps = [];
  if (!TARGETS[target]) return { ok: false, errors: [{ key: 'target', message: `pick a target: ${Object.keys(TARGETS).join(', ')}` }], notes, steps, values: null, valuesFile: VALUES_FILE };
  const T = TARGETS[target], site = state.mode === 'site';
  const opt = state.options || {};
  const args = [], down = [];
  for (const f of FLAGS) {
    if (!f.targets.includes(target) || f.secret || f.key === 'values' || f.key === 'hub') continue;
    if (f.hubOnly && site) continue;
    const raw = opt[f.key];
    if (f.bool) { if (raw === true) { args.push(f.flag); if (f.down) down.push(f.flag); } continue; }
    if (raw === undefined || raw === null) continue;
    const v = String(raw).trim();
    const def = f.def && typeof f.def === 'object' ? f.def[target] : f.def;
    if (v === '' || v === def) continue;
    if (f.choices && !f.choices.includes(v)) { errors.push({ key: f.key, message: `${f.flag}: one of ${f.choices.join(', ')}` }); continue; }
    if (f.check && !valid(f.check, v)) { errors.push({ key: f.key, message: `${f.flag}: ${WHY[f.check]}` }); continue; }
    if (f.check === 'site' && siteName(v) !== v) notes.push(`up.sh records the site as "${siteName(v)}".`);
    args.push(f.flag, shq(v));
    if (f.down) down.push(f.flag, shq(v));
  }
  let hubUrl = '';
  if (site) {
    hubUrl = String(opt.hub || '').trim();
    if (!hubUrl) errors.push({ key: 'hub', message: '--hub: a site sends to a hub; give the hub\'s fleetops URL' });
    else if (!valid('hub', hubUrl)) errors.push({ key: 'hub', message: `--hub: ${WHY.hub}` });
    else { args.push('--hub', shq(hubUrl)); if (hubUrl.startsWith('http://') && !/^http:\/\/(127\.0\.0\.1|localhost)([:/]|$)/.test(hubUrl)) notes.push('The hub URL is plain http: the collector token crosses the network unencrypted. Use https beyond a private network.'); }
  }
  // chart values (Kubernetes targets, hub or site)
  let values = null;
  const vals = state.values || {};
  const given = v => vals[v.key] !== undefined && vals[v.key] !== null && String(vals[v.key]).trim() !== '';
  if (T.kube) {
    const skipped = site ? VALUES.filter(v => !v.site && given(v)) : [];
    if (skipped.length) notes.push(`A site runs only the collector and node agent: ${skipped.map(v => v.path).join(', ')} ${skipped.length === 1 ? 'is' : 'are'} left out.`);
    for (const v of VALUES) {
      const x = vals[v.key];
      if (!given(v) || (site && !v.site)) continue;
      const s = String(x).trim();
      const kind = v.type === 'dns' && v.path === 'tokens.existingSecret' ? 'dnsSubdomain' : v.type;
      if (kind === 'dnsSubdomain' ? !PATTERNS.dnsSubdomain.test(s) : !valid(kind, s)) errors.push({ key: v.key, message: `${v.path}: ${WHY[v.type] || WHY.word}` });
    }
    if (!errors.length) values = valuesYaml(vals, { site });
    if (values) args.push('--values', VALUES_FILE);
  } else if (Object.values(vals).some(x => x !== undefined && x !== null && String(x).trim() !== '')) {
    notes.push('Chart values apply to Kubernetes targets only; the single-machine install ignores them.');
  }
  if (errors.length) return { ok: false, errors, notes, steps, values: null, valuesFile: VALUES_FILE };

  // where to run it, and how
  const fromClone = target === 'vm' && !site; // bin/up.mjs builds the single-machine hub only from a clone
  const tokenStep = { title: 'Put the hub\'s collector token in the environment', why: 'up.sh reads AIINFRATOOLS_HUB_TOKEN, so the token stays out of shell history and process lists. Get it on the hub (the fleetops-tokens Secret, key collector; or fleetops/deploy/compose/tokens.txt).',
    command: 'read -rs -p "hub collector token: " AIINFRATOOLS_HUB_TOKEN && export AIINFRATOOLS_HUB_TOKEN && echo' };
  if (site) steps.push(tokenStep);
  if (values) steps.push({ title: `Save the chart values as ${VALUES_FILE}`, why: 'in the folder you run the next command from (the download button saves it)', command: `cat > ${VALUES_FILE} <<'EOF'\n${values}EOF` });
  const rest = args.join(' ');
  if (fromClone) {
    steps.push({ title: 'Install', why: `in ${T.shell}. The single-machine hub builds its images from the repository.`,
      command: `git clone ${REPO} && cd AIInfraTools && deploy/cloud/up.sh vm${rest ? ' ' + rest : ''}` });
  } else {
    steps.push({ title: 'Install', why: `in ${T.shell}. Needs Node.js 22 or later; or run deploy/cloud/up.sh ${target} from a clone, with the same options.`,
      command: `npx aiinfra-tools up ${target}${rest ? ' ' + rest : ''}` });
  }
  if (opt.dryRun === true) notes.push('Preview: --dry-run prints every command it would run and changes nothing. Run it again without it to install.');
  // verify
  const ns = String(opt.namespace || '').trim();
  const nsArg = ns && ns !== 'aiinfratools' ? ` --namespace ${shq(ns)}` : '';
  if (site) {
    steps.push({ title: 'Check, on the hub', why: 'a site runs only the collector (and node agent); the hub holds the data. Give the node agents one round, about 5 minutes.',
      command: `npx aiinfra-tools doctor --url ${shq(hubUrl)}   # with FLEETOPS_TOKEN set to the hub's admin token, or run it on the hub` });
  } else {
    steps.push({ title: 'Check that every signal arrives', why: 'GPU metrics, GPU inventory, the kernel log and Kubernetes, from every GPU node, each problem with its fix. Give the node agents one round, about 5 minutes.',
      command: target === 'vm' ? 'npx aiinfra-tools doctor' : `npx aiinfra-tools doctor --k8s${nsArg}` });
    if (target === 'vm') steps.push({ title: 'Or check end to end', why: 'fleetops, Grafana and its plugins, the pages, the collector and the GPU exporter', command: 'deploy/cloud/check.sh vm' });
  }
  // the next sites
  if (!site) {
    const expose = String(opt.expose || 'private');
    if (T.kube && expose === 'private') notes.push('With --expose private nothing outside the cluster reaches the hub: other sites need internal (VPN or interconnect) or public, or an Ingress.');
    steps.push({ title: 'Then, for each other site', why: 'its collector sends GPU metrics to this hub. Use the hub URL up.sh prints at the end (http://ADDRESS:9400, or your Ingress host); "A site joining a hub" above writes the full steps.',
      command: 'npx aiinfra-tools up k8s --site SITE-NAME --hub HUB-URL   # or vm on a machine with Docker; AIINFRATOOLS_HUB_TOKEN set to this hub\'s collector token' });
  }
  // removal
  if (!site || T.kube) steps.push({ title: 'To remove it later', why: target === 'vm' ? 'stops the containers and keeps their volumes' : T.cloud ? 'deletes the store\'s volume, then the cluster if up.sh made it (--keep-data, --keep-cluster keep them)' : 'uninstalls the chart and deletes the store\'s volume (--keep-data keeps it)',
    command: `deploy/cloud/down.sh ${target}${down.filter(x => x !== '--dry-run').length ? ' ' + down.filter(x => x !== '--dry-run').join(' ') : ''}   # from a clone` });
  if (T.cloud && opt.useExisting !== true) notes.push(`up.sh makes the cluster if it is missing (${target === 'gcp' ? 'about 10 minutes; Autopilot bills the pods' : target === 'aws' ? 'about 15 minutes' : 'one Standard_D4s_v5 node, about 10 minutes'}); that costs money until down.sh removes it.`);
  if (target === 'gcp' && opt.noNodeAgent !== true) notes.push('GKE Autopilot allows neither host networking nor CAP_SYSLOG, so up.sh turns the node agent off there; GKE sends the kernel log to Cloud Logging.');
  if (String(opt.expose || '') === 'public') notes.push('public: fleetops, Grafana and the pages get internet-facing addresses. Put TLS in front (an Ingress host and TLS Secret below).');
  return { ok: true, errors, notes, steps, values, valuesFile: VALUES_FILE };
}
