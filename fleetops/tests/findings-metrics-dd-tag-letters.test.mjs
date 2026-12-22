// Datadog tags in `fleetops data export datadog`: cut at 200 without splitting a character outside the Basic
// Multilingual Plane, and refused when they would not start with a letter (Datadog's tagging rules,
// https://docs.datadoghq.com/getting_started/tagging/: "Tags must start with a letter", "up to 200 characters",
// "all Unicode letters are supported").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { currentFindings, toDatadog, ddTag, parseTags, writeFindingsMetrics, DD_TAG_MAX } from '../src/findings-metrics.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), FLEETOPS = path.join(here, '..', 'tools', 'fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fo-ddtag-'));
const T = 1797811200; // 2026-12-21T00:00:00Z
// 𠮷 (U+20BB7) is a letter (\p{L}) written in Japanese names; in UTF-16 it is a surrogate pair, two code units.
const YOSHI = '\u{20BB7}';
// JSON.stringify writes a whole pair as the character itself and only a lone surrogate as a \udXXX escape
const loneSurrogate = x => /\\ud[89a-f][0-9a-f]{2}/i.test(JSON.stringify(x));

function store(id, dir = tmp()) {
  const s = new DataStore(dir);
  s.append('finding', [{ t: T - 60, command: 'fleetops qos', severity: 'high', entity: { type: 'node', id }, title: 'x', evidence: [], source: 'findings' }]);
  return s;
}

test('a 200-unit cut never splits a surrogate pair', () => {
  // "entity_id:" is 10 code units, so the 95th 𠮷 sits on units 198-199 and the 96th straddles the cut at 200
  const tag = ddTag('entity_id', 'n' + YOSHI.repeat(150));
  assert.ok(tag.isWellFormed(), 'a lone surrogate is no character, and JSON.stringify writes it as \\udXXX');
  assert.ok(tag.length <= DD_TAG_MAX);
  assert.equal(tag, 'entity_id:n' + YOSHI.repeat(94));
  // an even split still keeps every whole character up to 200
  assert.equal(ddTag('entity_id', YOSHI.repeat(150)), 'entity_id:' + YOSHI.repeat(95));
  // ASCII is cut exactly as before
  assert.equal(ddTag('entity_id', 'x'.repeat(300)), 'entity_id:' + 'x'.repeat(190));
});

test('payloads carry no lone surrogate, per entity and in --tags values', () => {
  const cur = currentFindings(store('n' + YOSHI.repeat(150)), { at: T, perEntity: true });
  const payloads = toDatadog(cur, { at: T, tags: parseTags(`site:s${YOSHI.repeat(120)}`) });
  const tags = payloads.flatMap(p => p.series.flatMap(s => s.tags));
  assert.ok(tags.some(t => t.startsWith('entity_id:n' + YOSHI)), 'the per-entity tag is there');
  for (const t of tags) assert.ok(t.isWellFormed() && t.length <= DD_TAG_MAX, JSON.stringify(t));
  assert.ok(!loneSurrogate(payloads), 'the JSON line as written holds no \\udXXX escape');
});

test('a tag that would not start with a letter is refused, naming the --tags entry', () => {
  for (const [k, v] of [['9gpu', 'x'], ['__', 'x'], ['-env', 'prod'], ['.k', 'v']]) {
    assert.throws(() => ddTag(k, v), /--tags: ".*" is ".*" as a Datadog tag, which must start with a letter/, `${k}:${v}`);
  }
  // letters of any script start a tag; a leading underscore is dropped as Datadog drops it
  assert.equal(ddTag('環境', 'prod'), '環境:prod');
  assert.equal(ddTag('_env', 'prod'), 'env:prod');
  assert.equal(ddTag(YOSHI, 'a'), `${YOSHI}:a`);
});

test('CLI: datadog refuses a --tags key that starts with a digit before writing; otel-metrics still takes it', () => {
  const dir = tmp(), s = store('gpu-node-1', dir), out = tmp();
  const dd = path.join(out, 'dd.jsonl');
  assert.throws(() => writeFindingsMetrics(s, dd, { format: 'datadog', at: T, now: T, tags: parseTags('9gpu:x') }), /must start with a letter/);
  assert.ok(!fs.existsSync(dd), 'no half-written file');
  const r = spawnSync(process.execPath, [FLEETOPS, 'data', 'export', 'datadog', '--store', dir, '--out', dd, '--tags', '9gpu:x'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--tags: "9gpu:x".*must start with a letter/);
  assert.ok(!fs.existsSync(dd));
  const o = writeFindingsMetrics(s, path.join(out, 'o.json'), { format: 'otel-metrics', at: T, now: T, tags: parseTags('9gpu:x') });
  assert.equal(o.series, 2);
});
