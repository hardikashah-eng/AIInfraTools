// aiinfra review: the Hybrid Inference Review pilot report (placement, cost per token per site, residency)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEMO, classOf, normalize, option, render, review } from '../bin/review.mjs';
import { runArgv } from '../mcp/catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = a => spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), 'review', ...a], { encoding: 'utf8' });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'review-'));
// a sizer that provisions `per` GPUs at the site's price, so placement is checked without the sizer's own numbers
const stub = per => (w, s) => ({ found: true, mode: 'agg', provisionedGpus: per[`${w.name}@${s.name}`] ?? 8, pricePerGpuHour: s.price_per_gpu_hour, costPerHour: (per[`${w.name}@${s.name}`] ?? 8) * s.price_per_gpu_hour });

test('review --demo: three vendors\' chips and an API, the EU workload moved into the EU, the small one to the API', () => {
  const t = run(['--demo']); assert.equal(t.status, 0, t.stderr);
  for (const s of ['PLACEMENT', 'COST PER MILLION TOKENS PER SITE', 'RESIDENCY FINDINGS', 'SOURCES']) assert.match(t.stdout, new RegExp(`^${s}$`, 'm'));
  const j = JSON.parse(run(['--demo', '--json']).stdout);
  assert.deepEqual(j.sites.map(s => s.gpu), ['H100', 'MI300X', 'Gaudi3', null]);
  const w = Object.fromEntries(j.workloads.map(x => [x.name, x]));
  assert.equal(w['support-agent'].class, 'eu-personal', 'the class comes from the policy\'s groups');
  assert.match(w['support-agent'].proposed, /^(fra-dc1|ams-neocloud)$/, 'EU personal data stays in the EU');
  assert.equal(w['chat-global'].proposed, 'api-us', 'half a request a second does not fill 8 GPUs: the API is cheaper');
  assert.ok(j.workloads.every(x => x.options.length === 4));
  assert.equal(j.violations, 3, 'support-agent runs in the US today, and the gateway falls back to two US deployments');
  assert.ok(j.findings.some(f => f.kind === 'placement' && f.workload === 'support-agent' && f.site === 'api-us'));
  assert.equal(j.findings.filter(f => f.kind === 'gateway' && f.severity === 'violation').length, 2);
  assert.ok(j.findings.some(f => f.kind === 'unclassified' && f.workload === 'code-assist'));
  assert.equal(j.findings[0].severity, 'violation', 'violations first');
  const sum = k => j.workloads.reduce((a, x) => a + x[k], 0);
  assert.ok(Math.abs(j.totals.savingsPerYear - (sum('currentPerYear') - sum('proposedPerYear'))) < 1e-6);
  assert.ok(j.sites[0].gpusLeft >= 0 && j.sites[0].gpusLeft < 32, 'on-prem GPUs are used up as workloads are placed');
  assert.ok(j.sources.length >= 6 && j.sources.every(s => s.length > 20), 'every price and count has a source');
  assert.equal(run(['--demo', '--fail']).status, 3, '--fail: exit 3 on a residency violation');
});

test('option: API cost from token prices, GPU cost from the provisioned GPUs every hour of the year', () => {
  const w = { name: 'w', model: 'm', rps: 2, isl: 1000, osl: 500 }, year = 8760 * 3600;
  const api = option(w, { name: 'a', kind: 'api', in_per_mtok: 1, out_per_mtok: 4 });
  assert.ok(Math.abs(api.perYear - 2 * year * (1000 * 1 + 500 * 4) / 1e6) < 1e-6);
  assert.ok(Math.abs(api.perMTokens - 2) < 1e-9, '(1000 × $1 + 500 × $4) / 1500 tokens = $2 per M');
  assert.equal(option(w, { name: 'a', kind: 'api', models: ['other-*'], in_per_mtok: 1, out_per_mtok: 1 }).fits, false);
  const g = option(w, { name: 'g', kind: 'onprem', gpu: 'H100', price_per_gpu_hour: 2 }, stub({ 'w@g': 16 }));
  assert.equal(g.gpus, 16); assert.equal(g.perYear, 16 * 2 * 8760);
  assert.ok(Math.abs(g.perMOutputTokens - g.perYear / (2 * year * 500 / 1e6)) < 1e-9);
  assert.equal(option(w, { name: 'g', kind: 'onprem', gpu: 'H100' }, () => ({ found: false, targets: { ttftMs: 1000, tpotMs: 30 } })).fits, false);
  assert.match(option(w, { name: 'g', kind: 'onprem', gpu: 'X' }, () => ({ error: 'unknown GPU X' })).why, /Inference Sizer: unknown GPU X/);
});

test('the real sizer prices each chip at the site\'s rate', () => {
  const w = { name: 'w', model: 'llama33-70b', rps: 3, peak_factor: 2 };
  const a = option(w, { name: 'a', kind: 'onprem', gpu: 'MI300X', price_per_gpu_hour: 1 }), b = option(w, { name: 'b', kind: 'onprem', gpu: 'MI300X', price_per_gpu_hour: 2 });
  assert.ok(a.fits && b.fits); assert.equal(a.gpus, b.gpus); assert.ok(Math.abs(b.perYear - 2 * a.perYear) < 1e-6);
  assert.equal(a.pricePerGpuHour, 1);
});

test('data class: data: wins, else the policy class whose groups name the workload, else none (and said so)', () => {
  const policy = { classes: { eu: { allowed: ['eu-*'], groups: ['support-*'] }, public: { allowed: ['*'], groups: ['chat'] } } };
  assert.equal(classOf({ name: 'support-bot' }, policy).name, 'eu');
  assert.equal(classOf({ name: 'support-bot', data: 'public' }, policy).name, 'public');
  assert.equal(classOf({ name: 'other' }, policy), null);
  assert.equal(classOf({ name: 'x', data: 'secret' }, policy).allowed, null, 'a class the policy lacks allows nothing');
});

test('placement: residency first, then cost; a site with no region is not proven allowed; GPUs run out', () => {
  const input = normalize({
    policy: { classes: { eu: { allowed: ['eu-*'], groups: ['a', 'b'] } } },
    sites: [{ name: 'cheap-eu', gpu: 'H100', region: 'eu-west', gpus: 8, price_per_gpu_hour: 1 }, { name: 'dear-eu', kind: 'neocloud', gpu: 'MI300X', region: 'eu-north', price_per_gpu_hour: 3 },
      { name: 'nowhere', kind: 'neocloud', gpu: 'Gaudi3', price_per_gpu_hour: 0.5 }, { name: 'us-api', kind: 'api', region: 'us', in_per_mtok: 0.01, out_per_mtok: 0.01 }],
    workloads: [{ name: 'a', model: 'm', rps: 1, current: 'us-api' }, { name: 'b', model: 'm', rps: 1 }],
  });
  const r = review(input, { sizer: stub({}) });
  const [a, b] = r.workloads;
  assert.deepEqual([a.proposed, b.proposed].sort(), ['cheap-eu', 'dear-eu'], 'one fits in the 8 GPUs, the other goes to the dearer EU site');
  assert.equal(r.sites[0].gpusLeft, 0);
  assert.ok(a.options.find(o => o.site === 'nowhere').allowed === false, 'cheapest, but its region is not given');
  assert.ok(r.findings.some(f => f.kind === 'placement' && f.workload === 'a'), 'a runs at the US API today');
  assert.equal(a.savingsPerYear, a.currentPerYear - a.proposedPerYear);
  const none = review(normalize({ sites: [{ name: 's', gpu: 'H100', region: 'us', price_per_gpu_hour: 1 }], workloads: [{ name: 'w', model: 'm', rps: 1, data: 'eu' }], policy: { classes: { eu: { allowed: ['eu-*'] } } } }), { sizer: stub({}) });
  assert.equal(none.workloads[0].proposed, null); assert.ok(none.findings.some(f => f.kind === 'no-site'));
});

test('bad input is refused with the reason; --example round-trips to the demo', () => {
  assert.throws(() => normalize({ sites: [], workloads: [] }), /sites: and workloads:/);
  assert.throws(() => normalize({ sites: [{ name: 's', kind: 'tpu-pod', gpu: 'x' }], workloads: [{ name: 'w', model: 'm', rps: 1 }] }), /kind is onprem/);
  assert.throws(() => normalize({ sites: [{ name: 's', kind: 'api', in_per_mtok: 1, out_per_mtok: 1 }], workloads: [{ name: 'w', model: 'm', rps: 1, current: 'gone' }] }), /current site gone/);
  assert.throws(() => normalize({ sites: [{ name: 's', kind: 'onprem' }], workloads: [{ name: 'w', model: 'm', rps: 1 }] }), /needs gpu:/);
  assert.throws(() => normalize({ sites: [{ name: 's', kind: 'api', in_per_mtok: 'free', out_per_mtok: 1 }], workloads: [{ name: 'w', model: 'm', rps: 1 }] }), /in_per_mtok/);
  assert.equal(run([]).status, 2); assert.equal(run(['--demo', '--format', 'pdf']).status, 2);
  const d = tmp(), f = path.join(d, 'review.yaml');
  fs.writeFileSync(f, run(['--example']).stdout);
  assert.deepEqual(JSON.parse(run([f, '--json']).stdout).totals, JSON.parse(run(['--demo', '--json']).stdout).totals);
  assert.equal(DEMO.sites.length, 4);
});

test('HTML and Markdown: one forwardable page, every value escaped; --out writes it', () => {
  const d = tmp(), out = path.join(d, 'r.html');
  assert.equal(run(['--demo', '--format', 'html', '--out', out]).status, 0);
  const h = fs.readFileSync(out, 'utf8');
  assert.match(h, /^<!doctype html>/); assert.match(h, /<h2>Placement<\/h2><table>/); assert.match(h, /<li class="v">VIOLATION/); assert.match(h, /@media print/);
  assert.doesNotMatch(h, /<script|https?:\/\//, 'self-contained: no script, nothing fetched');
  const r = review(normalize({ name: '<b>x</b>', sites: [{ name: 'a"<', kind: 'api', in_per_mtok: 1, out_per_mtok: 1 }], workloads: [{ name: '<img>', model: 'm', rps: 1 }] }), { sizer: stub({}) });
  const x = render(r, 'html'); assert.doesNotMatch(x, /<b>x|<img>|a"</); assert.match(x, /&lt;img&gt;/);
  assert.match(render(r, 'md'), /^# <b>x<\/b>\n/);
  assert.match(run(['--demo', '--format', 'md']).stdout, /^\| support-agent \| eu-personal \| api-us \|/m);
});

test('agents reach it through run_command', () => {
  assert.deepEqual(runArgv('review', ['--demo', '--json']), ['review', '--demo', '--json']);
});
