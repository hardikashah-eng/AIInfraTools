// fleetops query schema: the catalog (one dataset per record kind) and what a store holds of each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { KINDS } from '../src/schema.mjs';
import * as Catalog from '../src/query/catalog.mjs';
import { loadExample, EXAMPLE_T0 } from '../src/query/example.mjs';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../tools/fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fq-cat-'));

test('one dataset per record kind, with the kind\'s keys marked; no parallel ontology', () => {
  const c = Catalog.catalog();
  assert.deepEqual(c.datasets.map(d => d.name), Object.keys(KINDS));
  for (const d of c.datasets) for (const k of KINDS[d.name]) assert.equal(d.fields[k].key, true, `${d.name}.${k}`);
  assert.equal(Catalog.dataset('nope'), null);
  assert.equal(Catalog.dataset('__proto__'), null, 'prototype keys are not datasets');
  assert.equal(Catalog.isDataset('constructor'), false);
});

test('fields carry type, native unit, and the percentile and counter flags the engine relies on', () => {
  const s = Catalog.dataset('serving');
  assert.equal(s.fields.ttftP99.percentile, true);
  assert.equal(s.fields.ttftP99.unit, 's', 'seconds stay seconds');
  assert.equal(Catalog.fieldMeta('device', 'eccDbeTotal').counter, true);
  assert.equal(Catalog.fieldMeta('device', 'tempC').unit, '°C');
  assert.equal(Catalog.fieldMeta('device', 'nope'), null);
  assert.equal(Catalog.fieldMeta('memtier', 'hitTokens').counter, true);
  assert.ok(Catalog.catalog().relations.gpus.fanout);
  assert.ok(!Catalog.catalog().relations.holder.fanout);
});

test('coverage: what this store holds; empty datasets are absent, not zero', () => {
  const store = new DataStore(tmp());
  loadExample(store);
  const c = Catalog.coverage(store);
  assert.equal(c.datasets.device.records, 104);
  assert.equal(c.datasets.device.from, EXAMPLE_T0);
  assert.deepEqual(Object.keys(c.datasets.device.sources), ['exporter']);
  // one GPU in eight reports no temperature
  assert.equal(c.datasets.device.fields.tempC.fill, +(91 / 104).toFixed(3));
  assert.equal(c.datasets.device.fields.tempC.catalogued, true);
  assert.ok(c.absent.includes('span') && !c.absent.includes('device'));
  assert.ok(!('span' in c.datasets));
  assert.equal(c.datasets.request.fields['stages.queue'].fill, 1, 'nested fields one level down are covered');
  const one = Catalog.coverage(store, { dataset: 'log', sample: 3 });
  assert.deepEqual(Object.keys(one.datasets), ['log']);
  assert.equal(one.datasets.log.sampled, 3, 'the sample is bounded');
  assert.equal(Catalog.latestT(store, 'log'), EXAMPLE_T0 + 5400);
  assert.equal(Catalog.latestT(store, 'span'), null);
});

test('CLI: fleetops query schema [--dataset X] --json', () => {
  const dir = tmp();
  loadExample(new DataStore(dir));
  const r = spawnSync(process.execPath, [CLI, 'query', 'schema', '--store', dir, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const x = JSON.parse(r.stdout).schema;
  assert.ok(x.datasets.find(d => d.name === 'serving').coverage.records === 120);
  assert.ok(x.absent.includes('span'));
  const one = spawnSync(process.execPath, [CLI, 'query', 'schema', '--dataset', 'serving', '--store', dir], { encoding: 'utf8' });
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /ttftP99 .*\[percentile\]/);
  const bad = spawnSync(process.execPath, [CLI, 'query', 'schema', '--dataset', 'nope', '--store', dir], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /no dataset "nope"/);
});
