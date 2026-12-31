// aiinfra plan, aiinfra up --plan and aiinfra up --from-plan: the installer's review step. The plan says what up.sh
// would do before it does it, never holds a token, and --from-plan runs it only while nothing it read has changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Plan from '../bin/plan.mjs';
import * as Up from '../bin/up.mjs';
import { TOOLS } from '../bin/aiinfra.mjs';
import { CATALOG } from '../mcp/catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UP = fs.readFileSync(path.join(ROOT, 'deploy/cloud/up.sh'), 'utf8');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const CHART = path.join(ROOT, 'deploy/helm/aiinfratools');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aiinfra-plan-'));
const probe = o => ({ has: c => (o.has || []).includes(c), context: () => o.context ?? null, reaches: () => !!o.reaches, docker: () => o.docker ?? null });
const k8s = probe({ has: ['kubectl'], context: 'prod-east', reaches: true });
const plan = (argv, extra = {}) => Plan.makePlan(argv, { probe: k8s, version: VERSION, ...extra });
const flagsOf = script => {
  const loop = script.slice(script.indexOf('while [ $# -gt 0 ]; do case "$1" in'), script.indexOf('esac; done'));
  return new Set([...loop.matchAll(/(--[a-z-]+(?:\|--[a-z-]+)*)\)/g)].flatMap(m => m[1].split('|')).filter(f => f !== '--help'));
};
// run fn with stdout and stderr captured
function quiet(fn) {
  const out = [], o = process.stdout.write, e = process.stderr.write;
  process.stdout.write = s => { out.push(String(s)); return true; }; process.stderr.write = s => { out.push(String(s)); return true; };
  try { return { r: fn(), text: out.join('') }; } finally { process.stdout.write = o; process.stderr.write = e; }
}

test('the plan knows every option up.sh takes, and only those', () => {
  assert.deepEqual(new Set(Object.keys(Plan.OPTIONS)), flagsOf(UP));
  // value-taking options are the ones up.sh shifts twice for
  const loop = UP.slice(UP.indexOf('while [ $# -gt 0 ]; do case "$1" in'), UP.indexOf('esac; done'));
  for (const [k, kind] of Object.entries(Plan.OPTIONS)) {
    const at = loop.indexOf(` ${k})`), arm = loop.slice(at, loop.indexOf(';;', at));
    assert.ok(at >= 0, `up.sh handles ${k}`);
    assert.equal(/shift 2/.test(arm), kind !== 'flag', `${k} is a ${kind} in up.sh too`);
  }
});

test('parseArgs makes the checks up.sh makes, and drops the hub token', () => {
  assert.throws(() => Plan.parseArgs(['k8s', '--namespace', 'Bad_NS']), /--namespace must be lowercase/);
  assert.throws(() => Plan.parseArgs(['k8s', '--expose', 'world']), /--expose private, internal or public/);
  assert.throws(() => Plan.parseArgs(['k8s', '--hub', 'ftp://x']), /--hub is the hub/);
  assert.throws(() => Plan.parseArgs(['k8s', '--image-tag', 'a;b']), /--image-tag/);
  assert.throws(() => Plan.parseArgs(['k8s', '--port', '80a']), /--port/);
  assert.throws(() => Plan.parseArgs(['k8s', '--namespace']), /needs a value/);
  assert.throws(() => Plan.parseArgs(['k8s', '--frobnicate']), /unknown option --frobnicate/);
  const p = Plan.parseArgs(['aws', '--hub', 'https://hub.example.com', '--hub-token', 's3cret', '--use-existing']);
  assert.equal(p.target, 'aws'); assert.equal(p.hubToken, true);
  assert.deepEqual(p.argv, ['--hub', 'https://hub.example.com', '--use-existing']);
});

test('a k8s hub plan: the steps, the workloads and their requests, the volume, the permissions and the undo', () => {
  const p = plan(['k8s', '--namespace', 'ai', '--expose', 'internal'], { now: new Date('2026-12-13T10:00:00Z') });
  assert.equal(p.kind, 'aiinfra.up.plan'); assert.equal(p.version, 1); assert.equal(p.aiinfra, VERSION);
  assert.equal(p.target, 'k8s'); assert.equal(p.role, 'hub'); assert.equal(p.context, 'prod-east'); assert.equal(p.site, 'prod-east');
  assert.deepEqual(p.command, ['deploy/cloud/up.sh', 'k8s', '--namespace', 'ai', '--expose', 'internal']);
  assert.deepEqual(p.steps.map(s => s.id), ['cluster', 'helm']);
  assert.equal(p.steps[0].changes, false, 'k8s creates nothing outside the cluster');
  assert.deepEqual(p.steps[1].sets['expose.internal'], 'true');
  assert.deepEqual(p.workloads.map(w => w.component), ['fleetops', 'fleetops-retention', 'grafana', 'web', 'collector', 'node-agent']);
  // the totals are the steady pods' requests from values.yaml, without the daily job and the per-node agent
  const req = Plan.requests(fs.readFileSync(path.join(CHART, 'values.yaml'), 'utf8'));
  const cores = c => (/m$/.test(c) ? parseFloat(c) / 1000 : parseFloat(c));
  const want = ['fleetops', 'grafana', 'web', 'collector'].reduce((n, k) => n + cores(req[k].cpu), 0);
  assert.equal(p.totals.cpu, Math.round(want * 100) / 100);
  assert.ok(p.totals.memoryGiB > 0 && p.totals.perGpuNode.cpu > 0);
  assert.equal(p.storage.length, 1); assert.match(p.storage[0].size, /Gi$/); assert.ok(p.totals.storageGiB > 0);
  assert.ok(p.rbac.length > 0 && p.rbac.every(r => r.verbs.every(v => ['get', 'list', 'watch'].includes(v))), 'read-only permissions');
  assert.match(p.billing, /nothing new for the cluster/);
  assert.match(p.undo, /^aiinfra down k8s --namespace ai/);
  assert.match(p.fingerprint.chart, /^[0-9a-f]{64}$/);
  const text = Plan.render(p);
  for (const s of ['Steps', 'Runs', 'Kubernetes permissions', 'Egress', 'Billed:', 'Undo:', 'Command: deploy/cloud/up.sh k8s']) assert.ok(text.includes(s), s);
});

test('cloud, site and vm plans say what is created and billed, and a site plan never holds the token', () => {
  const gcp = plan(['gcp', '--region', 'europe-west4']);
  assert.deepEqual(gcp.steps.map(s => s.id), ['cluster', 'credentials', 'helm']);
  assert.ok(gcp.steps[0].changes); assert.match(gcp.billing, /new GKE Autopilot cluster/); assert.match(gcp.billing, /persistent disk/);
  assert.ok(!gcp.workloads.some(w => w.component === 'node-agent'), 'Autopilot refuses the node agent');
  assert.equal(gcp.steps[2].sets['nodeAgent.enabled'], 'false'); assert.equal(gcp.site, 'gcp-europe-west4');
  assert.ok(gcp.warnings.some(w => /Autopilot/.test(w)));
  const existing = plan(['azure', '--use-existing']);
  assert.equal(existing.steps[0].changes, false); assert.match(existing.billing, /nothing new for the cluster/);

  const site = plan(['aws', '--hub', 'https://hub.example.com', '--hub-token', 'tok-DO-NOT-STORE', '--region', 'eu-west-1']);
  assert.ok(!JSON.stringify(site).includes('tok-DO-NOT-STORE'), 'the token is nowhere in the plan');
  assert.ok(!site.command.includes('--hub-token'));
  assert.equal(site.role, 'site'); assert.equal(site.site, 'aws-eu-west-1');
  assert.deepEqual(site.steps.map(s => s.id), ['cluster', 'credentials', 'token', 'helm'], 'the token step comes before helm');
  assert.deepEqual(site.workloads.map(w => w.component), ['collector', 'cluster-watcher', 'node-agent']);
  assert.ok(site.rbac.some(r => r.role === 'cluster-watcher') && !site.rbac.some(r => r.role === 'fleetops'));
  assert.equal(site.storage.length, 0); assert.ok(!/gp3 volume/.test(site.billing), 'a site has no store to bill');
  assert.ok(site.egress[0].includes('https://hub.example.com'));
  assert.ok(site.warnings.some(w => /AIINFRATOOLS_HUB_TOKEN/.test(w) && /left out/.test(w)));

  const vm = plan(['vm']);
  assert.deepEqual(vm.steps.map(s => s.id), ['hub', 'collector', 'node-agent']);
  const dm = plan(['vm', '--demo']);
  assert.deepEqual(dm.steps.map(s => s.id), ['hub', 'demo']); assert.ok(dm.warnings.some(w => /^demo: .*docker volume rm/.test(w)));
  const dk = plan(['k8s', '--demo']);
  assert.deepEqual(dk.workloads.map(w => w.component), ['fleetops', 'fleetops-retention', 'grafana', 'web']); assert.deepEqual(dk.rbac, []);
  assert.equal(dk.steps[1].sets['collector.enabled'], 'false');
  assert.throws(() => plan(['vm', '--demo', '--hub', 'https://h.example.com']), /--demo fills a new hub/);
  assert.equal(vm.namespace, null); assert.deepEqual(vm.rbac, []); assert.match(vm.billing, /containers on this machine/);
  assert.equal(plan(['aws']).site, 'aws-<the AWS CLI\'s region>', 'a site name only known at run time says so');
});

test('without a target it picks one the way aiinfra up does, and says so', () => {
  const p = Plan.makePlan([], { probe: probe({ has: ['docker'], docker: '27.1' }), version: VERSION });
  assert.equal(p.target, 'vm'); assert.match(p.why, /Docker 27\.1/);
  assert.throws(() => Plan.makePlan([], { probe: probe({}), version: VERSION }), e => e.code === 2 && /Pick a target/.test(e.message));
});

test('verify passes an unchanged plan and catches a changed chart, values file, context, version, age or a missing token', () => {
  const vals = path.join(tmp, 'mine.yaml'); fs.writeFileSync(vals, 'grafana:\n  enabled: true\n');
  const now = new Date('2026-12-13T10:00:00Z');
  const p = plan(['k8s', '--values', vals], { now });
  assert.equal(p.fingerprint.values[0].file, vals);
  const ok = Plan.verify(p, { probe: k8s, version: VERSION, now });
  assert.deepEqual(ok, { ok: true, problems: [], argv: ['k8s', '--values', vals] });

  fs.writeFileSync(vals, 'grafana:\n  enabled: false\n');
  assert.match(Plan.verify(p, { probe: k8s, version: VERSION, now }).problems.join(), /values file .* changed/);
  fs.writeFileSync(vals, 'grafana:\n  enabled: true\n');
  assert.match(Plan.verify(p, { probe: probe({ context: 'staging' }), version: VERSION, now }).problems.join(), /context is "staging", the plan was written for "prod-east"/);
  assert.match(Plan.verify(p, { probe: k8s, version: '0.0.1', now }).problems.join(), /write a new plan/);
  assert.match(Plan.verify(p, { probe: k8s, version: VERSION, now: new Date('2026-12-21T10:00:00Z') }).problems.join(), /good for 7 days/);
  assert.match(Plan.verify({ ...p, command: ['rm', '-rf', '/'] }, { probe: k8s, version: VERSION, now }).problems.join(), /not deploy\/cloud\/up\.sh/);
  assert.match(Plan.verify({ ...p, command: [...p.command, '--hub-token', 'x'] }, { probe: k8s, version: VERSION, now }).problems.join(), /carries a hub token/);
  assert.match(Plan.verify({ kind: 'other' }, {}).problems.join(), /not a plan/);

  // a copy of the chart with one template touched: the digest moves
  const copy = path.join(tmp, 'chart'); fs.cpSync(CHART, copy, { recursive: true });
  assert.equal(Plan.chartDigest(copy), p.fingerprint.chart);
  const tpl = fs.readdirSync(path.join(copy, 'templates'))[0];
  fs.appendFileSync(path.join(copy, 'templates', tpl), '\n# changed\n');
  assert.match(Plan.verify(p, { probe: k8s, version: VERSION, now, chartDir: copy }).problems.join(), /the chart changed/);

  const site = plan(['aws', '--hub', 'https://hub.example.com'], { now });
  assert.match(Plan.verify(site, { probe: k8s, version: VERSION, now, env: {} }).problems.join(), /AIINFRATOOLS_HUB_TOKEN/);
  assert.equal(Plan.verify(site, { probe: k8s, version: VERSION, now, env: { AIINFRATOOLS_HUB_TOKEN: 't' } }).ok, true);
});

test('aiinfra up --plan writes the plan and runs nothing; --from-plan runs exactly it, or refuses', () => {
  const file = path.join(tmp, 'plan.json'), calls = [], run = a => { calls.push(a); return { status: 0 }; };
  const w = quiet(() => Up.main(['k8s', '--namespace', 'ai', '--plan', file], k8s, run));
  assert.equal(w.r, 0); assert.equal(calls.length, 0, '--plan runs nothing');
  assert.match(w.text, /aiinfra up --from-plan/);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ct = Plan.cloneImageTag(), want = ['k8s', '--namespace', 'ai', ...(ct ? ['--image-tag', ct] : [])]; // a clone's own images
  assert.deepEqual(saved.command, ['deploy/cloud/up.sh', ...want]);

  const r = quiet(() => Up.fromPlan(['--from-plan', file], k8s, run));
  assert.equal(r.r, 0); assert.equal(calls.length, 1);
  assert.match(calls[0][0], /deploy\/cloud\/up\.sh$/); assert.deepEqual(calls[0].slice(1), want);

  const moved = quiet(() => Up.main(['--from-plan', file], probe({ context: 'other' }), run));
  assert.equal(moved.r, 3); assert.equal(calls.length, 1, 'nothing runs when the context changed'); assert.match(moved.text, /not running the plan/);
  assert.equal(quiet(() => Up.main(['--from-plan', file, '--namespace', 'x'], k8s, run)).r, 2, 'extra options are refused: they belong in the plan');
  assert.equal(quiet(() => Up.main(['--from-plan', path.join(tmp, 'none.json')], k8s, run)).r, 2);
});

test('from a clone, a cluster plan names the clone\'s images; --image-tag, a values file and the vm hub keep theirs', () => {
  const cloneTag = 'sha-abc1234', image = p => p.workloads.find(w => /aiinfratools-fleetops:/.test(w.image)).image.split(':')[1];
  const hub = plan(['k8s'], { cloneTag });
  assert.equal(image(hub), cloneTag); assert.deepEqual(hub.command.slice(-2), ['--image-tag', cloneTag], '--from-plan runs the images reviewed');
  const site = plan(['k8s', '--hub', 'https://hub.example.com'], { cloneTag });
  assert.ok(site.workloads.find(w => w.component === 'cluster-watcher').image.endsWith(`:${cloneTag}`));
  assert.equal(image(plan(['k8s', '--image-tag', '0.8.0'], { cloneTag })), '0.8.0');
  const own = plan(['k8s', '--values', 'v.yaml'], { cloneTag, readFile: () => 'image:\n  tag: mine\n' });
  assert.equal(image(own), 'mine'); assert.ok(!own.command.includes('--image-tag'));
  assert.ok(!plan(['vm'], { cloneTag }).command.includes('--image-tag'), 'the single-machine hub builds from the clone');
  assert.ok(plan(['vm', '--hub', 'https://hub.example.com'], { cloneTag }).command.includes(cloneTag), 'a machine joining a hub pulls');
});

test('--json before the target keeps the target (it takes no value)', () => {
  // kubectl reaches a cluster here, so auto-detect would pick k8s: the plan must still be for the vm the command names
  const both = probe({ has: ['kubectl', 'docker'], context: 'prod-east', reaches: true, docker: '27.1' });
  for (const argv of [['--json', 'vm'], ['vm', '--json'], ['--json', 'vm', '--site', 'edge-1']]) {
    let text = '';
    const r = Plan.main(argv, { probe: both, log: s => { text += s; }, err: s => { text += s; } });
    assert.equal(r, 0, `${argv.join(' ')}: ${text}`);
    const p = JSON.parse(text);
    assert.equal(p.target, 'vm', `${argv.join(' ')} plans for vm`); assert.equal(p.why, 'given on the command line');
  }
  let out = '', written = null;
  assert.equal(Plan.main(['--json', 'vm', '--out', 'p.json'], { probe: both, log: s => { out += s; }, err: s => { out += s; }, write: (f, s) => { written = [f, s]; } }), 0);
  assert.equal(JSON.parse(out).target, 'vm'); assert.equal(written[0], 'p.json'); assert.equal(JSON.parse(written[1]).target, 'vm');
});

test('aiinfra plan is a CLI tool and an MCP tool that only reads', () => {
  assert.equal(TOOLS.plan.file, 'bin/plan.mjs');
  assert.equal(CATALOG.plan, 'run_command');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin/aiinfra.mjs'), 'plan', 'vm', '--json'], { encoding: 'utf8', env: { ...process.env, PATH: '' } });
  assert.equal(r.status, 0, r.stderr);
  const p = JSON.parse(r.stdout);
  assert.equal(p.target, 'vm'); assert.equal(p.kind, 'aiinfra.up.plan');
  const help = spawnSync(process.execPath, [path.join(ROOT, 'bin/aiinfra.mjs'), 'plan', '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /creates and installs nothing/);
});
