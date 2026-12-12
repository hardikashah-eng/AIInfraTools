// The deploy wizard (site/deploy): its catalog is checked against the scripts it writes commands for, so the page
// cannot drift from them, and every command it writes is fed to up.sh's own option parsing in bash.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as W from '../site/deploy/options.mjs';
import { TARGETS as UP_TARGETS } from '../bin/up.mjs';
import { parseYaml } from '../inference-ops/src/cli.mjs';
import { inlineModules } from '../scripts/build-site.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UP = fs.readFileSync(path.join(ROOT, 'deploy/cloud/up.sh'), 'utf8');
const DOWN = fs.readFileSync(path.join(ROOT, 'deploy/cloud/down.sh'), 'utf8');
const LIB = path.join(ROOT, 'deploy/cloud/lib.sh');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-wizard-'));

// the options a script's `while … case "$1" in … esac; done` loop takes
const flagsOf = script => {
  const loop = script.slice(script.indexOf('while [ $# -gt 0 ]; do case "$1" in'), script.indexOf('esac; done'));
  return new Set([...loop.matchAll(/(--[a-z-]+(?:\|--[a-z-]+)*)\)/g)].flatMap(m => m[1].split('|')).filter(f => f !== '--help'));
};
const install = r => r.steps.find(s => s.title === 'Install').command;
const argsOf = cmd => cmd.replace(/^.*?(?:aiinfra-tools up|deploy\/cloud\/up\.sh) (?:gcp|aws|azure|k8s|vm) ?/, '');

// up.sh's own option parsing and checks (from the assignments to `mkdir -p "$STATE_DIR"`), run in bash on the
// arguments a command gives it: the shell does the unquoting, exactly as when a person pastes the command
const PARSE = UP.slice(UP.indexOf('NODE_AGENT=1;'), UP.indexOf('mkdir -p "$STATE_DIR"'));
function upParses(args, env = {}) {
  const script = `set -euo pipefail\n. ${JSON.stringify(LIB)}\neval "set -- $WIZARD_ARGS"\n${PARSE}\n` +
    'printf "%s\\n" "CLUSTER=$CLUSTER" "NS=$NS" "SITE=$SITE" "HUB=$HUB" "EXPOSE=$EXPOSE" "TAG=$TAG" "PROJECT=$PROJECT" "REGION=$REGION" "LOCATION=$LOCATION" "RG=$RG" "PORT=$PORT" "VLLM_AT=$VLLM_AT" "LITELLM_AT=$LITELLM_AT" "NODE_AGENT=$NODE_AGENT" "EXISTING=$EXISTING" "DRY=$DRY" "VALUES=${VALUES[*]-}" "TOKEN=$HUB_TOKEN"\n';
  const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', cwd: tmp, env: { PATH: process.env.PATH, HOME: tmp, WIZARD_ARGS: args, ...env } });
  if (r.status !== 0) return { error: (r.stderr || '').trim() };
  return Object.fromEntries(r.stdout.trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
}

test('the catalog is the scripts\' own: targets, every up.sh and down.sh option, defaults, doctor\'s flags', () => {
  assert.deepEqual(Object.keys(W.TARGETS).sort(), [...UP_TARGETS].sort(), 'bin/up.mjs targets');
  assert.match(UP, new RegExp(`case "\\$TARGET" in ${Object.keys(W.TARGETS).join('\\|').replace(/\\\|/g, '|')}\\)`));
  assert.deepEqual(new Set(W.FLAGS.map(f => f.flag)), flagsOf(UP), 'every up.sh option, and nothing else');
  const down = flagsOf(DOWN);
  assert.deepEqual(new Set([...W.FLAGS.filter(f => f.down).map(f => f.flag), ...W.DOWN_ONLY]), down, 'the down.sh options');
  for (const f of W.UP_ONLY) assert.ok(fs.readFileSync(path.join(ROOT, 'bin/up.mjs'), 'utf8').includes(`'${f}'`), f);
  const upUsage = fs.readFileSync(path.join(ROOT, 'bin/up.mjs'), 'utf8').match(/const USAGE = `([\s\S]*?)`;/)[1];
  for (const f of new Set(upUsage.match(/--[a-z-]+/g))) assert.ok(W.FLAGS.some(x => x.flag === f) || W.UP_ONLY.includes(f), `bin/up.mjs usage names ${f}`);
  const docUsage = fs.readFileSync(path.join(ROOT, 'bin/doctor.mjs'), 'utf8').match(/const USAGE = `([\s\S]*?)`;/)[1];
  assert.deepEqual(new Set(docUsage.match(/--[a-z0-9-]+/g)), new Set(W.DOCTOR_FLAGS));
  // defaults: what up.sh uses when an option is not given
  const d = upParses('');
  assert.equal(d.CLUSTER, W.FLAGS.find(f => f.key === 'cluster').def);
  assert.equal(d.NS, W.FLAGS.find(f => f.key === 'namespace').def);
  assert.equal(d.EXPOSE, W.FLAGS.find(f => f.key === 'expose').def);
  assert.equal(d.LOCATION, W.FLAGS.find(f => f.key === 'location').def);
  assert.equal(d.RG, W.FLAGS.find(f => f.key === 'resourceGroup').def);
  assert.equal(d.VLLM_AT, W.FLAGS.find(f => f.key === 'vllm').def);
  assert.equal(d.LITELLM_AT, W.FLAGS.find(f => f.key === 'litellm').def);
  const region = W.FLAGS.find(f => f.key === 'region').def;
  assert.ok(UP.includes(`REGION="\${REGION:-${region.gcp}}"`) && UP.includes(`REGION="\${REGION:-${region.aws}}"`), 'region defaults');
  assert.deepEqual(W.FLAGS.find(f => f.key === 'expose').choices, UP.match(/case "\$EXPOSE" in ([a-z|]+)\)/)[1].split('|'));
  // the checks are up.sh's and lib.sh's own patterns
  const shPattern = re => re.source.replace(/\\\//g, '/');
  assert.ok(UP.includes(shPattern(W.PATTERNS.hub)), 'hub URL pattern');
  assert.ok(UP.includes(shPattern(W.PATTERNS.tag)), 'image tag pattern');
  assert.ok(fs.readFileSync(LIB, 'utf8').includes(shPattern(W.PATTERNS.dns)), 'DNS label pattern');
  const shSite = s => execFileSync('bash', ['-c', `. ${JSON.stringify(LIB)}; printf '%s' "$(site_name "$1")"`, '_', s], { encoding: 'utf8' });
  for (const s of ['Lab One', 'onprem-sd', '..x/Y_z', 'Ünïcode site', 'a'.repeat(80)]) assert.equal(W.siteName(s), shSite(s), s);
});

test('every Helm value the wizard sets is in the chart\'s values.yaml, with the type it has there', () => {
  const chart = parseYaml(fs.readFileSync(path.join(ROOT, 'deploy/helm/aiinfratools/values.yaml'), 'utf8'));
  const at = p => p.split('.').reduce((o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined), chart);
  for (const v of W.VALUES) {
    const cur = at(v.path);
    assert.notEqual(cur, undefined, v.path);
    assert.equal(typeof cur, v.type === 'int' ? 'number' : 'string', v.path);
  }
  assert.equal(at('ingress.enabled'), false, 'the wizard turns the Ingress on itself');
});

test('commands for every target, hub and site, pass up.sh\'s own option parsing as written', () => {
  const cases = [
    [{ target: 'k8s', options: { namespace: 'gpu-obs', site: 'onprem-sd', expose: 'internal', imageTag: 'main', noNodeAgent: true } }, { NS: 'gpu-obs', SITE: 'onprem-sd', EXPOSE: 'internal', TAG: 'main', NODE_AGENT: '0' }],
    [{ target: 'gcp', options: { project: 'my-proj', region: 'europe-west4', cluster: 'obs', useExisting: true, dryRun: true } }, { PROJECT: 'my-proj', REGION: 'europe-west4', CLUSTER: 'obs', EXISTING: '1', DRY: '1' }],
    [{ target: 'aws', options: { region: 'us-west-2', expose: 'public' } }, { REGION: 'us-west-2', EXPOSE: 'public' }],
    [{ target: 'azure', options: { location: 'westeurope', resourceGroup: 'obs-rg' } }, { LOCATION: 'westeurope', RG: 'obs-rg' }],
    [{ target: 'vm', options: { port: '9410', vllm: '127.0.0.1:8001,127.0.0.1:8002', litellm: 'none' } }, { PORT: '9410', VLLM_AT: '127.0.0.1:8001,127.0.0.1:8002', LITELLM_AT: 'none' }],
  ];
  for (const [state, want] of cases) {
    const r = W.generate({ mode: 'hub', ...state });
    assert.ok(r.ok, JSON.stringify(r.errors));
    const cmd = install(r);
    if (state.target === 'vm') assert.match(cmd, /^git clone https:\/\/github\.com\/hardikashah-eng\/AIInfraTools && cd AIInfraTools && deploy\/cloud\/up\.sh vm /);
    else assert.match(cmd, new RegExp(`^npx aiinfra-tools up ${state.target}`));
    const got = upParses(argsOf(cmd));
    assert.equal(got.error, undefined, cmd);
    for (const [k, v] of Object.entries(want)) assert.equal(got[k], v, `${state.target} ${k}`);
    const doc = r.steps.find(s => /doctor/.test(s.command)).command;
    assert.equal(doc, state.target === 'vm' ? 'npx aiinfra-tools doctor' : `npx aiinfra-tools doctor --k8s${state.options.namespace ? ` --namespace ${state.options.namespace}` : ''}`);
    const down = r.steps.find(s => s.title === 'To remove it later').command;
    assert.match(down, new RegExp(`^deploy/cloud/down\\.sh ${state.target}`));
    for (const f of down.match(/--[a-z-]+/g) || []) assert.ok(flagsOf(DOWN).has(f), `down.sh takes ${f}`);
    assert.doesNotMatch(down, /--dry-run/);
  }
  // defaults are left out
  assert.equal(install(W.generate({ target: 'gcp', options: { cluster: 'aiinfratools', region: 'us-central1', expose: 'private' } })), 'npx aiinfra-tools up gcp');
  assert.equal(install(W.generate({ target: 'aws', options: { region: 'us-central1' } })), 'npx aiinfra-tools up aws --region us-central1', 'the region default is per target');
});

test('a site joining a hub: the token stays in the environment, never on the command line or in the page', () => {
  const r = W.generate({ target: 'k8s', mode: 'site', options: { hub: 'https://fleetops.example.com', site: 'lambda-1', expose: 'public', port: '9999' } });
  assert.ok(r.ok);
  assert.equal(r.steps[0].title, 'Put the hub\'s collector token in the environment');
  assert.match(r.steps[0].command, /read -rs .* AIINFRATOOLS_HUB_TOKEN && export AIINFRATOOLS_HUB_TOKEN/);
  const cmd = install(r);
  assert.equal(cmd, 'npx aiinfra-tools up k8s --site lambda-1 --hub https://fleetops.example.com', 'no --expose or --port for a site');
  assert.doesNotMatch(r.steps.map(s => s.command).join('\n'), /--hub-token/);
  const got = upParses(argsOf(cmd), { AIINFRATOOLS_HUB_TOKEN: 'fo_secret' });
  assert.equal(got.HUB, 'https://fleetops.example.com'); assert.equal(got.TOKEN, 'fo_secret');
  assert.match(upParses(argsOf(cmd)).error, /--hub needs --hub-token/, 'up.sh refuses without the token: the first step is needed');
  assert.match(r.steps.find(s => /doctor/.test(s.command)).command, /^npx aiinfra-tools doctor --url https:\/\/fleetops\.example\.com/);
  assert.ok(!r.steps.some(s => s.title === 'Then, for each other site'));
  // a vm site runs from the npm package, not a clone
  assert.match(install(W.generate({ target: 'vm', mode: 'site', options: { hub: 'https://h.example.com' } })), /^npx aiinfra-tools up vm --hub https:\/\/h\.example\.com$/);
  // errors: no hub, a hub that is not a URL; plain http beyond localhost is a note
  assert.deepEqual(W.generate({ target: 'k8s', mode: 'site', options: {} }).errors.map(e => e.key), ['hub']);
  assert.deepEqual(W.generate({ target: 'k8s', mode: 'site', options: { hub: 'fleetops.example.com' } }).errors.map(e => e.key), ['hub']);
  assert.ok(W.generate({ target: 'k8s', mode: 'site', options: { hub: 'http://10.0.0.5:9400' } }).notes.some(n => /unencrypted/.test(n)));
  assert.ok(!W.generate({ target: 'vm', mode: 'site', options: { hub: 'http://127.0.0.1:9400' } }).notes.some(n => /unencrypted/.test(n)));
});

test('user input cannot add a command: quoting holds, and up.sh receives the value as typed', () => {
  const marker = path.join(tmp, 'PWNED');
  const evil = [`x'; touch ${marker}; '`, `$(touch ${marker})`, `\`touch ${marker}\``, `a"b\\c $HOME`, 'two\nlines', "it's"];
  for (const s of evil) {
    const r = W.generate({ target: 'k8s', options: { site: s } });
    assert.ok(r.ok, s);
    const got = upParses(argsOf(install(r)));
    assert.equal(got.SITE, s.includes('\n') ? s.split('\n')[0] : s, 'the site reaches up.sh as typed');
    // the hub URL allows any path, so it is quoted too
    const h = W.generate({ target: 'k8s', mode: 'site', options: { hub: `https://h.example.com/x${s.replace(/\n/g, '')}` } });
    if (h.ok) assert.equal(upParses(argsOf(install(h)), { AIINFRATOOLS_HUB_TOKEN: 't' }).HUB, `https://h.example.com/x${s.replace(/\n/g, '')}`);
  }
  assert.ok(!fs.existsSync(marker), 'nothing ran');
  assert.equal(W.shq('plain-1.2:3/x'), 'plain-1.2:3/x');
  assert.equal(W.shq("a'b"), `'a'\\''b'`);
  assert.equal(W.shq(''), `''`);
  // values that up.sh would refuse are refused here first, with its reason
  const bad = { cluster: 'Bad_Name', namespace: 'x'.repeat(41), imageTag: 'v1;rm', port: '70000', vllm: 'host', region: 'us east', expose: 'everywhere' };
  const r = W.generate({ target: 'gcp', options: bad });
  assert.equal(r.ok, false); assert.equal(r.steps.length, 0);
  assert.deepEqual(r.errors.map(e => e.key).sort(), ['cluster', 'expose', 'imageTag', 'namespace', 'region']);
  assert.deepEqual(W.generate({ target: 'vm', options: { port: '70000', vllm: 'host' } }).errors.map(e => e.key), ['port', 'vllm']);
  for (const [k, v] of Object.entries({ cluster: 'Bad_Name', imageTag: 'v1;rm' })) assert.ok(upParses(`--${k === 'imageTag' ? 'image-tag' : k} ${W.shq(v)}`).error, `up.sh refuses ${k} too`);
  assert.deepEqual(W.generate({ target: 'nowhere' }).errors.map(e => e.key), ['target']);
});

test('chart values: a values file only when something is set, every scalar quoted, and up.sh gets --values', () => {
  assert.equal(W.valuesYaml({}), null);
  const r = W.generate({ target: 'k8s', values: { storageClass: 'fast-ssd', storeSize: '500Gi', rawDays: '14', hostFleetops: 'fleetops.example.com', tlsSecret: 'fleetops-tls', ingressClass: 'nginx', tokensSecret: 'my.tokens' } });
  assert.ok(r.ok, JSON.stringify(r.errors));
  const y = parseYaml(r.values);
  assert.deepEqual(y, { fleetops: { persistence: { storageClass: 'fast-ssd', size: '500Gi' }, retention: { rawDays: 14 } }, tokens: { existingSecret: 'my.tokens' },
    ingress: { className: 'nginx', hosts: { fleetops: 'fleetops.example.com' }, tls: { secretName: 'fleetops-tls' }, enabled: true } });
  assert.match(install(r), / --values aiinfratools-values\.yaml$/);
  assert.equal(upParses(argsOf(install(r))).VALUES, '-f aiinfratools-values.yaml');
  const save = r.steps.find(s => /^Save the chart values/.test(s.title)).command;
  assert.equal(save, `cat > aiinfratools-values.yaml <<'EOF'\n${r.values}EOF`, 'a quoted heredoc: nothing in it is expanded');
  assert.equal(W.yq('a"b\\c'), '"a\\"b\\\\c"');
  // invalid values never reach the file
  const bad = W.generate({ target: 'k8s', values: { storageClass: 'a: b', storeSize: 'lots', rawDays: '-1', hostWeb: 'not a host', tlsSecret: 'UPPER' } });
  assert.equal(bad.ok, false); assert.equal(bad.values, null);
  assert.deepEqual(bad.errors.map(e => e.key).sort(), ['hostWeb', 'rawDays', 'storageClass', 'storeSize', 'tlsSecret']);
  // a site keeps only the node agent's runtime class; vm ignores chart values with a note
  const site = W.generate({ target: 'k8s', mode: 'site', options: { hub: 'https://h.example.com' }, values: { storageClass: 'x', runtimeClassName: 'nvidia' } });
  assert.deepEqual(parseYaml(site.values), { nodeAgent: { runtimeClassName: 'nvidia' } });
  assert.ok(site.notes.some(n => /fleetops\.persistence\.storageClass is left out/.test(n)));
  const vm = W.generate({ target: 'vm', values: { storageClass: 'x' } });
  assert.equal(vm.values, null); assert.ok(vm.notes.some(n => /Kubernetes targets only/.test(n)));
});

test('notes: cluster creation costs, Autopilot and the node agent, private hubs, public exposure, previews', () => {
  const has = (state, re) => W.generate(state).notes.some(n => re.test(n));
  assert.ok(has({ target: 'aws' }, /costs money until down\.sh/));
  assert.ok(!has({ target: 'aws', options: { useExisting: true } }, /costs money/));
  assert.ok(has({ target: 'gcp' }, /Autopilot allows neither/));
  assert.ok(has({ target: 'k8s' }, /--expose private nothing outside the cluster reaches the hub/));
  assert.ok(has({ target: 'k8s', options: { expose: 'public' } }, /Put TLS in front/));
  assert.ok(has({ target: 'vm', options: { dryRun: true } }, /--dry-run prints every command/));
  assert.ok(has({ target: 'k8s', options: { site: 'Lab One' } }, /records the site as "lab-one"/));
});

test('the page inlines the catalog module, and only a module that can be inlined', () => {
  const html = inlineModules(fs.readFileSync(path.join(ROOT, 'site/deploy/index.html'), 'utf8'));
  assert.doesNotMatch(html, /data-inline=/);
  assert.match(html, /function generate\(state = \{\}\)/);
  assert.doesNotMatch(html, /^export /m);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
  assert.doesNotMatch(html, /<script[^>]+src=|<link[^>]+href=["']https?:|fetch\(|XMLHttpRequest|localStorage|sessionStorage/, 'nothing loaded or sent, nothing stored');
  assert.throws(() => inlineModules('<script data-inline="../x.mjs"></script>'), /not a module under site/);
  const mod = path.join(ROOT, 'site', '__inline_test.mjs');
  try {
    fs.writeFileSync(mod, "import x from 'y';\nexport const a = 1;\n");
    assert.throws(() => inlineModules('<script data-inline="site/__inline_test.mjs"></script>'), /no imports/);
    fs.writeFileSync(mod, 'const a = 1;\nexport { a };\n');
    assert.throws(() => inlineModules('<script data-inline="site/__inline_test.mjs"></script>'), /only export const/);
  } finally { fs.rmSync(mod, { force: true }); }
});
