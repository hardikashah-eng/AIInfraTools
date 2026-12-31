// The deploy targets (docs/DEPLOY.md) stay consistent with each other and with fleetops. Helm and Terraform themselves
// run in .github/workflows/deploy.yml (lint, render, validate, and a hybrid install on kind).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { stale } from '../deploy/helm/sync-files.mjs';
import { SITE_RE } from '../fleetops/src/ingest.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(ROOT, f), 'utf8');
const CHART = 'deploy/helm/aiinfratools';

test('the chart carries the same Grafana provisioning and dashboard as the Docker install', () => {
  assert.deepEqual(stale(), [], 'run node deploy/helm/sync-files.mjs');
});

test('site names: the chart, the scripts and fleetops ingest accept the same ones', () => {
  const helper = read(`${CHART}/templates/_helpers.tpl`).match(/regexMatch "([^"]+)"/)[1];
  assert.equal(helper, SITE_RE.source, 'chart helper regex = fleetops SITE_RE');
  for (const ok of ['onprem-sd', 'gcp-us-central1', 'kind.site_1']) assert.ok(SITE_RE.test(ok), ok);
  for (const bad of ['', 'bad site', '-x', 'a/b', 'x'.repeat(65)]) assert.ok(!SITE_RE.test(bad), bad);
  assert.match(read(`${CHART}/templates/collector.yaml`), /X-Fleetops-Site/, 'the collector sends the header ingest reads');
});

test('the chart: every template file is referenced data, and hub and site defaults are what the docs say', () => {
  const values = read(`${CHART}/values.yaml`);
  for (const k of ['platform: generic', 'tag: ""', 'type: ClusterIP', 'size: 50Gi', 'keep: true']) assert.ok(values.includes(k), k);
  for (const f of fs.readdirSync(path.join(ROOT, CHART, 'files/grafana'))) assert.ok(read(`${CHART}/templates/grafana.yaml`).includes(`files/grafana/${f}`), f);
  // every .Values path the templates use exists in values.yaml (top-level and second-level keys)
  const used = new Set([...fs.readdirSync(path.join(ROOT, CHART, 'templates')).map(f => read(`${CHART}/templates/${f}`)).join('\n').matchAll(/\.Values\.([A-Za-z]+)(?:\.([A-Za-z]+))?/g)].map(m => m.slice(1).filter(Boolean).join('.')));
  const top = new Set([...values.matchAll(/^([A-Za-z]+):/gm)].map(m => m[1]));
  for (const u of used) {
    const [a, b] = u.split('.');
    assert.ok(top.has(a), `.Values.${a} is not in values.yaml`);
    if (b) assert.ok(new RegExp(`^${a}:[\\s\\S]*?^  ${b}:|^${a}:.*\\b${b}:`, 'm').test(values), `.Values.${u} is not in values.yaml`);
  }
});

test('up.sh and down.sh: valid bash, every target documented, bad input refused before touching anything', () => {
  for (const f of ['up.sh', 'down.sh', 'lib.sh']) execFileSync('bash', ['-n', path.join(ROOT, 'deploy/cloud', f)]);
  const up = path.join(ROOT, 'deploy/cloud/up.sh'), help = execFileSync(up, ['--help'], { encoding: 'utf8' });
  for (const t of ['gcp', 'aws', 'azure', 'k8s', 'vm']) assert.match(help, new RegExp(`up\\.sh ${t}\\b`), t);
  const env = { ...process.env, PATH: '/usr/bin:/bin', AIINFRATOOLS_STATE: fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'ait-')) };
  const refuse = (args, re) => { const r = spawnSync(up, args, { encoding: 'utf8', env }); assert.notEqual(r.status, 0, args.join(' ')); assert.match(r.stderr, re, args.join(' ')); };
  refuse(['nowhere'], /unknown target/);
  refuse(['k8s', '--cluster', 'Bad_Name'], /--cluster must be/);
  refuse(['k8s', '--hub', 'https://hub.example.com'], /needs --hub-token/);
  refuse(['k8s', '--hub', 'not a url', '--hub-token', 'x'], /--hub is the hub/);
  refuse(['k8s', '--expose', 'everywhere'], /--expose private, internal or public/);
  refuse(['k8s', '--image-tag', 'a;b'], /--image-tag/);
});

test('up.sh vm on a GPU server: fleetops moves off a port dcgm-exporter already uses, and an explicit busy --port is refused', async () => {
  const srv = net.createServer(); const bound = await new Promise(r => { srv.once('error', () => r(false)); srv.listen(9400, '127.0.0.1', () => r(true)); });
  try {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-bin-')); fs.writeFileSync(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, AIINFRATOOLS_STATE: fs.mkdtempSync(path.join(os.tmpdir(), 'ait-')) };
    const up = path.join(ROOT, 'deploy/cloud/up.sh'), run = args => new Promise(res => { const p = spawn(up, args, { env }); let o = '', e = ''; p.stdout.on('data', d => (o += d)); p.stderr.on('data', d => (e += d)); p.on('close', c => res({ status: c, out: o, err: e })); });
    let r = await run(['vm', '--dry-run']);
    assert.equal(r.status, 0, r.err);
    if (bound) { assert.match(r.out, /port 9400 is in use .*fleetops listens on 9410/); assert.match(r.out, /install-docker\.sh --port 9410/); }
    else assert.match(r.out, /install-docker\.sh --port \d+/);
    r = await run(['vm', '--dry-run', '--port', 'abc']); assert.notEqual(r.status, 0); assert.match(r.err, /--port is a port number/);
    if (bound) { r = await run(['vm', '--dry-run', '--port', '9400']); assert.notEqual(r.status, 0); assert.match(r.err, /port 9400 is in use/); }
  } finally { srv.close(); }
});

test('up.sh vm --hub: the collector runs as this user, so it can read its private config folder and write its data', async () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-bin-')), log = path.join(bin, 'docker.log');
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\necho "$@" >> '${log}'\nexit 0\n`, { mode: 0o755 });
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-')), env = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, AIINFRATOOLS_STATE: state };
  const r = spawnSync(path.join(ROOT, 'deploy/cloud/up.sh'), ['vm', '--site', 'lambda-1', '--hub', 'http://127.0.0.1:9420', '--hub-token', 'fo_test'], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const conf = path.join(state, 'collector-lambda-1');
  assert.equal(fs.statSync(conf).mode & 0o777, 0o700, 'the folder with the token stays private');
  assert.ok(fs.statSync(path.join(conf, 'data')).isDirectory());
  assert.equal(fs.readFileSync(path.join(conf, 'token'), 'utf8'), 'fo_test');
  assert.match(fs.readFileSync(path.join(conf, 'prometheus.yml'), 'utf8'), /url: 'http:\/\/127\.0\.0\.1:9420\/api\/v1\/write'/);
  const run = fs.readFileSync(log, 'utf8').split('\n').find(l => l.startsWith('run '));
  assert.ok(run, 'docker run was called');
  assert.match(run, new RegExp(`--user ${process.getuid()}:${process.getgid()}`), 'runs as this user, not the image\'s nobody (2026-11-30: permission denied on prometheus.yml)');
  assert.ok(run.includes(`-v ${conf}/data:/data`) && !/aiinfratools-collector:\/data/.test(run), 'data in the private folder, not a root-owned named volume');
});

test('up.sh vm: the hub on one machine serves the pages and starts its own collector; a rerun keeps its port', () => {
  const compose = read('fleetops/deploy/docker-compose.yml');
  assert.match(compose, /\n {2}web:[\s\S]*dockerfile: deploy\/web\/Dockerfile[\s\S]*WEB_PORT:-8080/, 'the pages, as the chart serves them');
  const up = read('deploy/cloud/up.sh');
  assert.match(up, /install-docker\.sh" --port "\$PORT"[^\n]*\n[\s\S]*?TOK=.*collector=[\s\S]*start_collector "http:\/\/127\.0\.0\.1:\$PORT"/, 'the hub sends its own GPUs to itself');
  assert.match(up, /install-docker\.sh" --port "\$PORT" \$\{TAG:\+--image-tag "\$TAG"\} \$\{DEMO_ARG:\+"\$DEMO_ARG"\}/, '--image-tag and --demo reach the installer');
  assert.match(up, /start_node_agent "\$\{IMG:-fleetops:local\}"/, 'the node agent runs the image the stack runs (published or built)');
  assert.match(up, /fleetops is already on \$PORT here: keeping it/);
  const inst = read('fleetops/install/install-docker.sh');
  assert.match(inst, /die "the pages didn't come up/);
});

test('collectors send only what fleetops reads, the same on a VM and in the chart, and never who asked', () => {
  const up = read('deploy/cloud/up.sh'), chart = read(`${CHART}/templates/collector.yaml`);
  const keep = t => (t.match(/source_labels: \[__name__\], regex: '([^']+)', action: keep/) || [])[1];
  const drop = t => (t.match(/regex: '([^']+)', action: labeldrop/) || [])[1];
  assert.ok(keep(up) && keep(up) === keep(chart), 'one keep list for both collectors');
  assert.ok(drop(up) && drop(up) === drop(chart), 'one labeldrop list for both collectors');
  const K = new RegExp(`^${keep(up)}$`), D = new RegExp(`^${drop(up)}$`);
  // every series the stand-in exporters serve is kept; none of LiteLLM's per-user or per-key labels survive
  const text = fs.readFileSync(path.join(ROOT, 'deploy/ci/fake-exporters/dcgm/metrics'), 'utf8') + fs.readFileSync(path.join(ROOT, 'deploy/ci/fake-exporters/amd/metrics'), 'utf8');
  for (const n of [...text.matchAll(/^(\w+)\{/gm)].map(m => m[1])) assert.match(n, K, n);
  for (const n of ['vllm:request_success_total', 'vllm:time_to_first_token_seconds_bucket', 'vllm:request_time_per_output_token_seconds_bucket', 'vllm:kv_cache_usage_perc', 'vllm:prompt_tokens_cached_total',
    'litellm_proxy_total_requests_metric_total', 'litellm_input_cached_tokens_metric_total', 'litellm_llm_api_time_to_first_token_metric_bucket', 'aiinfra_prefix_breaks_total']) assert.match(n, K, n);
  for (const n of ['vllm:cache_config_info', 'litellm_remaining_api_key_budget_metric', 'go_goroutines', 'process_cpu_seconds_total']) assert.doesNotMatch(n, K, `${n} isn't read: not sent`);
  for (const l of ['user', 'hashed_api_key', 'api_key_alias', 'team', 'end_user', 'user_email']) assert.match(l, D, l);
  for (const l of ['model_name', 'requested_model', 'model', 'le', 'gpu', 'Hostname', 'UUID', 'gpu_id', 'instance', 'cause']) assert.doesNotMatch(l, D, `${l} is needed`);
  assert.match(chart, /job_name: serving[\s\S]*vllm\|litellm\|prefill\|decode[\s\S]*8000\|4000/, 'the chart finds vLLM, llm-d and LiteLLM pods');
  assert.match(up, /targets_job vllm "\$VLLM_AT"[\s\S]*targets_job litellm "\$LITELLM_AT"/, 'the VM collector scrapes vLLM and LiteLLM');
});

test('Terraform: each root passes only variables the shared module declares, and points at the chart', () => {
  const modVars = new Set([...read('deploy/terraform/modules/aiinfratools/variables.tf').matchAll(/^variable "([a-z_]+)"/gm)].map(m => m[1]));
  for (const r of ['gcp', 'aws', 'azure', 'existing-cluster']) {
    for (const f of ['main.tf', 'variables.tf', 'outputs.tf']) assert.ok(fs.existsSync(path.join(ROOT, 'deploy/terraform', r, f)), `${r}/${f}`);
    const block = read(`deploy/terraform/${r}/main.tf`).match(/module "aiinfratools" \{([\s\S]*?)\n\}/)[1];
    for (const [, k] of block.matchAll(/^\s+([a-z_]+)\s+=/gm)) if (!['source', 'depends_on'].includes(k)) assert.ok(modVars.has(k), `${r}: ${k} is not a module variable`);
    const rootVars = new Set([...read(`deploy/terraform/${r}/variables.tf`).matchAll(/^variable "([a-z_]+)"/gm)].map(m => m[1]));
    for (const [, v] of read(`deploy/terraform/${r}/main.tf`).matchAll(/var\.([a-z_]+)/g)) assert.ok(rootVars.has(v), `${r}: var.${v} undeclared`);
  }
  const chart = read('deploy/terraform/modules/aiinfratools/main.tf').match(/chart\s+= "\$\{path\.module\}\/([^"]+)"/)[1];
  assert.ok(fs.existsSync(path.join(ROOT, 'deploy/terraform/modules/aiinfratools', chart, 'Chart.yaml')));
});

test('docs/DEPLOY.md covers every target, hybrid and teardown', () => {
  const d = read('docs/DEPLOY.md');
  for (const s of ['up.sh gcp', 'up.sh aws', 'up.sh azure', 'up.sh k8s', 'up.sh vm', '--hub', 'down.sh', 'terraform', 'X-Fleetops-Site', 'check.sh vm']) assert.ok(d.includes(s), s);
});

test('Grafana and its Infinity plugin are baked into one image, pinned together, and every install uses it', () => {
  // 2026-11-30: Grafana 11.3.0 with the unpinned plugin pulled Infinity 4.1.8, which needs the host to provide
  // react/jsx-runtime (Grafana >= 11.6.11 on 11.x): "404 Not Found, loading react/jsx-runtime" and no dashboards.
  // Pin a version Grafana's plugin catalog has published, not one only in the plugin's CHANGELOG (4.1.9 was not:
  // "plugin.versionNotFound", and Grafana restarts in a loop).
  const ver = s => s.split('.').map(Number), atLeast = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]; return true; };
  const compose = read('fleetops/deploy/docker-compose.yml'), values = read(`${CHART}/values.yaml`);
  const df = read('deploy/grafana/Dockerfile'), inst0 = read('fleetops/install/install-docker.sh');
  const [g, p] = [df.match(/^ARG GRAFANA=(\d+\.\d+\.\d+)$/m), df.match(/^ARG INFINITY=(\d+\.\d+\.\d+)$/m)].map(m => m && m[1]);
  assert.ok(g && p, 'both the Grafana image and the Infinity plugin carry an exact version');
  assert.equal((df.match(/ADD --checksum=sha256:[0-9a-f]{64} https:\/\/github\.com\/grafana\//g) || []).length, 2, 'the plugin is pinned by checksum, per architecture');
  const gv = ver(g), pv = ver(p);
  // Infinity's grafanaDependency: 3.x >= 11.6.0; 4.x >= 11.6.11 <12 || >= 12.0.10 <12.1 || >= 12.1.7 <12.2 || >= 12.2.5
  const ok = pv[0] < 4 ? atLeast(gv, [11, 6, 0])
    : gv[0] === 11 ? atLeast(gv, [11, 6, 11]) : gv[0] === 12 && gv[1] === 0 ? atLeast(gv, [12, 0, 10]) : gv[0] === 12 && gv[1] === 1 ? atLeast(gv, [12, 1, 7]) : atLeast(gv, [12, 2, 5]);
  assert.ok(ok, `Infinity ${p} does not support Grafana ${g}`);
  // every place that names the image names this pair
  assert.ok(values.includes(`\n  image: aiinfratools-grafana:${g}-${p}\n  plugins: ""\n`), 'the chart');
  assert.ok(inst0.includes(`\nGRAFANA_PIN=${g}; INFINITY_PIN=${p}\n`), 'install-docker.sh');
  assert.ok(read('.github/workflows/images.yml').includes(`name: aiinfratools-grafana, file: deploy/grafana/Dockerfile, tag: ${g}-${p} }`), 'images.yml pushes that tag');
  assert.match(compose, /build: \{ context: \.\.\/\.\.\/deploy\/grafana \}\n\s+image: \$\{GRAFANA_IMAGE:-aiinfratools-grafana:local\}/, 'compose builds it in a clone');
  assert.match(compose, /GF_INSTALL_PLUGINS: \$\{GRAFANA_PLUGINS:-\}/, 'nothing is downloaded at start by default');
  const inst = read('fleetops/install/install-docker.sh');
  assert.match(inst, /if ! curl -fsS "http:\/\/127\.0\.0\.1:\$GPORT\/api\/health"[\s\S]*GRAFANA_OK=0[\s\S]*cannot reach grafana\.com/, 'a Grafana that fails says why (usually its plugin download) instead of claiming it is up');
  assert.match(inst, /not running: see the warning above/, 'the summary does not list a Grafana that is down as running');
  assert.match(inst, /die "fleetops didn't come up/, 'fleetops itself failing still fails the install');
  assert.match(inst, /CLI: +\$\{DC\[\*\]\} exec/, 'the printed CLI line carries --env-file, like every compose call');
});

test('up.sh --demo: a hub with synthetic data only, never a site, never over a real install', () => {
  const env = { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'ait-demo-')) };
  const site = spawnSync(path.join(ROOT, 'deploy/cloud/up.sh'), ['vm', '--demo', '--hub', 'http://h:9400', '--hub-token', 'x', '--dry-run'], { env, encoding: 'utf8' });
  assert.notEqual(site.status, 0); assert.match(site.stderr, /--demo fills a new hub/);
  // a docker that has a collector (a real install), then one that has nothing
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ait-bin-'));
  const docker = names => fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/sh\n[ "$1" = ps ] && printf '${names}\\n'\nexit 0\n`, { mode: 0o755 });
  const up = () => spawnSync(path.join(ROOT, 'deploy/cloud/up.sh'), ['vm', '--demo', '--dry-run'], { env: { ...env, PATH: `${bin}:${process.env.PATH}` }, encoding: 'utf8' });
  docker('aiinfratools-collector');
  let r = up(); assert.notEqual(r.status, 0); assert.match(r.stderr, /a collector already runs here/);
  docker('other');
  r = up(); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /install-docker\.sh --port \d+ --demo\n/); assert.doesNotMatch(r.stdout, /docker run -d --name aiinfratools-/, 'no collector, no node agent');
  assert.match(read('deploy/cloud/up.sh'), /collector\.enabled=false --set nodeAgent\.enabled=false --set fleetops\.watchKubernetes=0/, 'nor on a cluster');
});

test('images.yml publishes the chart on a release, after its images, signed; release.yml waits for the images', () => {
  const wf = read('.github/workflows/images.yml'), chart = wf.slice(wf.indexOf('\n  chart:\n'));
  assert.match(chart, /needs: build/);
  assert.match(chart, /helm push "dist\/aiinfratools-\$V\.tgz" "oci:\/\/ghcr\.io\/\$GITHUB_REPOSITORY_OWNER\/charts"/);
  for (const step of chart.split(/\n {6}- /).filter(x => /ghcr\.io/.test(x))) assert.match(step, /if: github\.event_name == 'push' && github\.ref_type == 'tag'/, 'only on a release');
  assert.match(chart, /cosign sign --yes "\$CHART@\$DIGEST"/);
  const rel = read('.github/workflows/release.yml');
  assert.ok(rel.indexOf('Wait for the images') > 0 && rel.indexOf('Wait for the images') < rel.indexOf('Publish to npm'));
});

test('on a cluster, a clone installs the images of its own code, not the last release\'s', () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'ait-clone-')), bin = path.join(root, 'bin'), out = path.join(root, 'values'), clone = path.join(root, 'clone');
  for (const f of ['deploy/cloud/up.sh', 'deploy/cloud/lib.sh', 'deploy/web/Dockerfile', `${CHART}/Chart.yaml`]) {
    fs.mkdirSync(path.dirname(path.join(clone, f)), { recursive: true }); fs.copyFileSync(path.join(ROOT, f), path.join(clone, f));
  }
  // kubectl answers; helm keeps the values files it was given, in order
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'kubectl'), '#!/bin/sh\n[ "$1 $2" = "config current-context" ] && echo ctx; exit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'helm'), `#!/bin/sh\n[ "$1" = upgrade ] || exit 0\necho "args $*" > "${out}"\nwhile [ $# -gt 0 ]; do [ "$1" = -f ] && cat "$2" >> "${out}"; shift; done\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, AIINFRATOOLS_STATE: path.join(root, 'state'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...a) => execFileSync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...a], { env, encoding: 'utf8' }).trim();
  const up = (...a) => { const r = spawnSync(path.join(clone, 'deploy/cloud/up.sh'), ['k8s', ...a], { env, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return fs.readFileSync(out, 'utf8'); };
  const version = /^appVersion: "(.+)"$/m.exec(read(`${CHART}/Chart.yaml`))[1];

  assert.doesNotMatch(up(), /tag:|image\.tag/, 'no repository (a source archive): the chart\'s own release');
  git('init', '-q', '-b', 'main'); git('add', '.'); git('commit', '-qm', 'one');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const sha = `sha-${git('rev-parse', 'HEAD').slice(0, 7)}`;
  assert.match(up(), new RegExp(`tag: "${sha}"`), 'a commit on main: its own images');
  // the case that failed: a site from a clone of main asks for a command (cluster-watcher) the release does not have
  assert.match(up('--hub', 'http://h:9400', '--hub-token', 'x'), new RegExp(`tag: "${sha}"[\\s\\S]*token: "x"`));
  // a commit skills-sync.yml pushes to main starts no workflow, so no images (2026-12-31: main's newest commit was one)
  execFileSync('git', ['-C', clone, '-c', 'user.name=github-actions[bot]', '-c', 'user.email=b@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'skills: regenerate from the tools'], { env });
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  assert.match(up(), new RegExp(`tag: "${sha}"`), 'the workflow\'s own commit: its parent\'s images');
  const shallow = path.join(root, 'shallow'); execFileSync('git', ['clone', '-q', '--depth', '1', `file://${clone}`, shallow], { env });
  assert.equal(execFileSync('bash', ['-c', '. "$1/deploy/cloud/lib.sh"; clone_image_tag', 'bash', shallow], { env, encoding: 'utf8' }), sha, 'and in a clone of depth 1');
  const mine = path.join(root, 'mine.yaml'); fs.writeFileSync(mine, 'image: { tag: mine }\n');
  assert.match(up('--values', mine), new RegExp(`${sha}[\\s\\S]*tag: mine`), 'your values file comes later, so it wins');
  const given = up('--image-tag', '0.8.0'); assert.match(given, /image\.tag=0\.8\.0/); assert.doesNotMatch(given, /sha-/);
  git('tag', `v${version}`);
  assert.doesNotMatch(up(), /tag:|image\.tag/, 'the release\'s own checkout: the release');
  git('commit', '-q', '--allow-empty', '-m', 'local');
  assert.match(up(), /tag: "main"\n {2}pullPolicy: Always/, 'a commit nobody published: main, pulled each time');
  fs.rmSync(root, { recursive: true, force: true });
});
