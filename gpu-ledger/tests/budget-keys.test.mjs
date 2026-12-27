// budgets() split a key on every ':' and read the record's own field, so a budget on a label (label:app:chat), on a
// value holding a colon (project:ns:prod), or on a model (groupBy reads the serving model, budgets read r.model)
// matched nothing and reported $0 spent, and a key with no colon did the same without a word. A budget now reads its
// field the way groupBy does, takes the value as everything after the field, and refuses a key it can't read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { ledger, groupBy, budgets } from '../src/ledger.mjs';
import { demo } from '../src/demo.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'ledger.mjs'), run = promisify(execFile);
const H = 3600, T0 = Date.parse('2026-01-01T00:00:00Z') / 1000, END = T0 + 10 * H;
// $1/GPU-h on-prem list rate: 10 h on 1 GPU costs $10, so every figure below is a whole number of dollars
const prices = { gpus: { H100: { onprem: 1 } } };
const rec = (id, o) => ({ id, cluster: 'c', provider: 'onprem', start: T0, end: END, gpuType: 'H100', status: 'succeeded', team: 't', ...o });
const RECS = [
  rec('chat', { gpus: 3, labels: { app: 'chat' }, project: 'ns:prod', serving: { model: 'llama33-70b' } }),
  rec('chat2', { gpus: 1, labels: { app: 'chat:v2' }, project: 'ns:dev' }),
  rec('batch', { gpus: 2, labels: { app: 'batch' }, project: 'ns:prod' }),
];
const L = () => ledger(RECS, { from: T0, to: END, prices });
const spendOf = (l, b) => Object.fromEntries(budgets(l, b).map(x => [x.key, x.spend]));

test('a label budget counts the spend of the records with that label', () => {
  const s = spendOf(L(), { 'label:app:chat': 100, 'label:app:batch': 100 });
  assert.equal(s['label:app:chat'], 30);
  assert.equal(s['label:app:batch'], 20);
});

test('a value holding a colon is the whole rest of the key', () => {
  const s = spendOf(L(), { 'project:ns:prod': 100, 'project:ns:dev': 100, 'label:app:chat:v2': 100 });
  assert.equal(s['project:ns:prod'], 50);
  assert.equal(s['project:ns:dev'], 10);
  assert.equal(s['label:app:chat:v2'], 10);
});

test('a model budget reads the serving model, as --by model does', () => {
  const l = L(), s = spendOf(l, { 'model:llama33-70b': 100 });
  assert.equal(s['model:llama33-70b'], 30);
  assert.equal(s['model:llama33-70b'], groupBy(l, ['model']).find(g => g.key.model === 'llama33-70b').cost);
});

test('on the demo org, each budget spends what its group costs', () => {
  const d = demo(), l = ledger(d.records, d);
  for (const field of ['org', 'team', 'model', 'gpuType', 'cluster']) {
    const groups = groupBy(l, [field]).filter(g => g.key[field] !== '–'), b = Object.fromEntries(groups.map(g => [`${field}:${g.key[field]}`, 1000]));
    const s = spendOf(l, b);
    for (const g of groups) assert.equal(s[`${field}:${g.key[field]}`], g.cost, `${field}:${g.key[field]}`);
  }
  assert.ok(spendOf(l, { 'model:llama33-70b': 1 })['model:llama33-70b'] > 0, 'the demo serves llama33-70b');
});

test('the keys that worked before read as before', () => {
  const d = demo(), l = ledger(d.records, d);
  for (const k of Object.keys(d.budgets)) {
    const [field, value] = k.split(':');
    assert.equal(spendOf(l, { [k]: 1 })[k], l.rows.filter(x => String(x.r[field]) === value).reduce((a, x) => a + (x.cost || 0), 0), k);
  }
});

test('a key that names no field and value is an error naming it', () => {
  for (const k of ['research', ':research', 'org:', 'label:app', 'label::chat', 'label:app:', 'label:'])
    assert.throws(() => budgets(L(), { [k]: 100 }), e => e.message.includes(`budget "${k}"`), k);
});

test('gpu-ledger report --json: a label budget reports its spend; a key it can\'t read is exit 1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gl-budget-'));
  try {
    const u = path.join(dir, 'usage.jsonl'), p = path.join(dir, 'prices.json');
    fs.writeFileSync(u, RECS.map(r => JSON.stringify(r)).join('\n') + '\n');
    fs.writeFileSync(p, JSON.stringify(prices));
    const write = b => { const f = path.join(dir, `b${Math.random().toString(36).slice(2)}.json`); fs.writeFileSync(f, JSON.stringify(b)); return f; };
    const base = ['report', '--usage', u, '--prices', p, '--from', String(T0), '--to', String(END), '--now', String(END), '--json'];
    const rep = JSON.parse((await run(process.execPath, [cli, ...base, '--budgets', write({ 'label:app:chat': 100, 'model:llama33-70b': 100 })])).stdout);
    const s = Object.fromEntries(rep.budgets.map(x => [x.key, x.spend]));
    assert.equal(s['label:app:chat'], 30);
    assert.equal(s['model:llama33-70b'], 30);
    await assert.rejects(run(process.execPath, [cli, ...base, '--budgets', write({ research: 100 })]), e => e.code === 1 && /budget \\"research\\"/.test(e.stdout));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
