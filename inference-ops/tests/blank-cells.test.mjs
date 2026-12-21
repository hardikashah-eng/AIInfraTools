// A blank CSV cell is a value left out for that row: the default (or the next named column) applies, as for a left-out
// column or a JSON null, not "" or 0. Through the CLI, as a spreadsheet export reaches it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cell } from '../src/cells.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), ...args], { encoding: 'utf8', cwd: ROOT });
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blank-cells-'));
const csv = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };

test('cell: the first named column with a value, else the default', () => {
  assert.equal(cell({ a: '', b: 3 }, ['a', 'b'], 9), 3);
  assert.equal(cell({ a: ' ', b: null }, ['a', 'b'], 9), 9);
  assert.equal(cell({ a: 0 }, ['a'], 9), 0, '0 is a value');
  assert.equal(cell({}, ['a']), undefined);
});

test('lora: a blank rank is rank 16, and a blank rps falls through to requests_per_day', () => {
  const f = csv('adapters.csv', 'name,rank,rps,requests_per_day\na,32,,86400\nb,,2,\nc,16,1,\n');
  const r = cli(['lora', '--adapters', f]);
  assert.equal(r.status, 0, r.stderr);
  // before: b was dropped (rank 0) and a ran at 0 req/s, so "2 adapters … 1.00 req/s"
  assert.match(r.stdout, /^LoRA: 3 adapters \(ranks 16, 32; 4\.00 req\/s\)/);
});

test('mig: a blank gpu_share or replicas takes the default (0.1, 1), not an error', () => {
  const f = csv('workloads.csv', 'name,memory_gb,gpu_share,replicas\nchat,10,,\nembed,5,0.2,2\n');
  const r = cli(['mig', '--workloads', f, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const chat = JSON.parse(r.stdout).workloads.find(w => w.name === 'chat');
  assert.deepEqual([chat.gpuShare, chat.replicas], [0.1, 1]);
});

test('retire: a blank model_group falls through to model, and a blank requests to count', () => {
  const f = csv('usage.csv', 'model_group,model,requests,count\n,coding-agent,,120000\n,build-agent,0,\n');
  const r = cli(['retire', '--config', 'examples/retire-litellm.yaml', '--catalog', 'examples/retire-costmap.json', '--usage', f, '--date', '2026-12-10', '--days', '45', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const g = JSON.parse(r.stdout).groups.find(x => x.group === 'coding-agent');
  assert.equal(g.requests, 120000);
});
