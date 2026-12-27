// --set and --input words the model does not know (wprec, kvprec, mode, kvPolicy, concSource, attn, hostCpu) stop the
// CLI with exit 2 and the options, instead of sizing a plan on a fallback with exit 0. A valid option in another case is
// read as that option. See docs/design/2026-12-24-sizer-set-choices.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'size.mjs');
const require = createRequire(import.meta.url), C = require('../src/catalog.js'), A = require('../src/accelerators.js');
const run = (a, input) => spawnSync(process.execPath, [CLI, '--model', 'llama33-70b', '--gpu', 'B200', ...a], { encoding: 'utf8', input });
const plan = a => { const r = run([...a, '--json']); assert.equal(r.status, 0, `${a.join(' ')}: ${r.stdout}${r.stderr}`); return JSON.parse(r.stdout); };

test('a word input given a word it does not know is a usage error naming the input and its options', () => {
  // before, all exit 0: wprec=int4 sized 40 GPUs (1 byte a weight at the BF16 rate), kvprec=fp4 sized the cache at FP8,
  // mode=aggregated ran as auto, kvPolicy=reserved as paged, concSource=sessions as max, attn=sliding as GQA
  for (const [kv, opts] of [['wprec=int4', 'bf16, fp8, fp4'], ['kvprec=fp4', 'bf16, fp8'], ['mode=aggregated', 'auto, disagg, agg'],
    ['kvPolicy=reserved', 'paged, reserve'], ['concSource=sessions', 'max, conc, dau'], ['attn=sliding', 'gqa, mla'], ['mode=', 'auto, disagg, agg']]) {
    const [k, v] = kv.split('='), r = run(['--set', kv]);
    assert.equal(r.status, 2, `${kv}: ${r.stdout}`);
    assert.equal(r.stdout, '', `${kv}: no plan printed`);
    assert.equal(r.stderr.trim(), `--set ${k} takes one of ${opts} (got "${v}")`);
  }
});

test('a host CPU id it does not know is a usage error, as --host-cpu is', () => {
  // before: hostCpu=Xeon-9999 was dropped for the platform's CPU (Xeon 8570 on B200), exit 0
  const r = run(['--set', 'hostCpu=Xeon-9999']);
  assert.equal(r.status, 2);
  assert.equal(r.stderr.trim(), `--set hostCpu takes a host CPU id or nothing (got "Xeon-9999"). Known: ${A.HOST_CPUS.map(x => x.id).join(', ')}`);
  assert.equal(plan(['--set', 'hostCpu=xeon-6980p']).hostCpu.host.cpu, 'Xeon-6980P', 'a known id in any case is that CPU');
  assert.equal(plan(['--set', 'hostCpu=']).hostCpu.host.cpu, plan([]).hostCpu.host.cpu, 'nothing is still the platform CPU');
});

test('a valid option in another case is that option, not a fallback', () => {
  // before: wprec=FP4 sized weights at 1 byte with BF16 compute, 40 GPUs; fp4 sizes 16
  const lower = plan(['--set', 'wprec=fp4']);
  assert.deepEqual(plan(['--set', 'wprec=FP4']), lower);
  assert.equal(lower.provisionedGpus, 16);
  assert.deepEqual(plan(['--set', 'mode=DISAGG']), plan(['--set', 'mode=disagg']));
  assert.equal(plan(['--set', 'mode=Disagg']).mode, 'disagg');
  assert.deepEqual(plan(['--set', 'kvPolicy=Reserve']), plan(['--set', 'kvPolicy=reserve']));
});

test('--input words are checked the same way, and --json gets the error as JSON', () => {
  const r = run(['--input', '-'], JSON.stringify({ kvprec: 'fp4' }));
  assert.equal(r.status, 2); assert.equal(r.stderr.trim(), '--input kvprec takes one of bf16, fp8 (got "fp4")');
  const n = run(['--input', '-', '--json'], JSON.stringify({ mode: 2 }));
  assert.equal(n.status, 2); assert.deepEqual(JSON.parse(n.stdout), { error: '--input mode takes one of auto, disagg, agg (got 2)' });
  const c = spawnSync(process.execPath, [CLI, '--model', 'llama33-70b', '--compare', 'B200,H200', '--set', 'wprec=int4'], { encoding: 'utf8' });
  assert.equal(c.status, 2, 'every path that sizes checks its inputs'); assert.match(c.stderr, /--set wprec takes one of/);
});

test('the CLI takes the options the page and the catalog offer, no more and no fewer', () => {
  // the page's select options (GROUPS in src/ui.js) for the engine inputs, the catalog's enums for wprec and attn
  const ui = fs.readFileSync(path.join(here, '..', 'src', 'ui.js'), 'utf8');
  const pageOpts = k => {
    const line = ui.split('\n').find(l => l.includes(`{ k: '${k}',`) && l.includes("type: 'sel'"));
    assert.ok(line, `src/ui.js has a select for ${k}`);
    return [...line.slice(line.indexOf('opts:')).matchAll(/\['([^']+)', '/g)].map(x => x[1]);
  };
  const enums = Object.fromEntries(C.MODEL_FIELDS.filter(f => f.type === 'enum').map(f => [f.k, f.opts]));
  const want = { kvprec: pageOpts('kvprec'), mode: pageOpts('mode'), kvPolicy: pageOpts('kvPolicy'), concSource: pageOpts('concSource'), wprec: enums.wprec, attn: enums.attn };
  assert.deepEqual(pageOpts('wprec'), enums.wprec, 'the page and the catalog agree on weight precisions');
  for (const [k, opts] of Object.entries(want)) {
    const r = run(['--set', `${k}=?`]);
    assert.equal(r.status, 2);
    assert.deepEqual(r.stderr.trim().match(/takes one of (.*) \(got/)[1].split(', '), opts, k);
    for (const o of opts) assert.equal(run(['--set', `${k}=${o}`]).status === 2, false, `${k}=${o} is accepted`);
  }
});
