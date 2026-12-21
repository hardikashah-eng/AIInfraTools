// Store format versions and migrations (src/migrate.mjs, docs/UPGRADES.md): each migration's transform, the registry's
// rules, an N-1 → N upgrade of the demo fleet that must keep every record byte for byte, a re-run that does nothing,
// a run stopped part-way that resumes (JSON-lines days and Parquet-style day folders), and a store newer than the code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore, SCHEMA, readMeta, writeMeta, checkMeta, openStore } from '../src/store.mjs';
import { duckdbAvailable } from '../src/parquet-store.mjs';
import { MIGRATIONS, checkRegistry, migrate, migrateAll, storeStatus, statusNote, subStoreNames } from '../src/migrate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = a => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8' });
const ok = a => { const r = run(a); assert.equal(r.status, 0, `${a.join(' ')}: ${r.stderr}`); return r; };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fo-migrate-'));
const byId = id => MIGRATIONS.find(m => m.id === id);
const T0 = 1768435200; // 2026-01-15 00:00 UTC

// Every file under a store's kind folders (not the manifest, backups or sub-stores), as { 'kind/day.jsonl': text }.
function files(dir) {
  const out = {};
  for (const k of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!k.isDirectory() || k.name.startsWith('.') || /^(keep|rollup-\d+)$/.test(k.name)) continue;
    for (const f of fs.readdirSync(path.join(dir, k.name))) if (f.endsWith('.jsonl')) out[`${k.name}/${f}`] = fs.readFileSync(path.join(dir, k.name, f), 'utf8');
  }
  return out;
}

// A record as an older fleetops wrote it: the inverse of each migration from `to` back down to `schema`.
// Format 1 (0.7.0, before #164): GPU indexes as numbers where they look like numbers. Format 2 (d603f6f, #196):
// metric records with `name` for the series, in the same key position.
const asNumber = g => (typeof g === 'string' && /^\d+$/.test(g) ? +g : g);
function older(kind, r, schema) {
  let o = r;
  if (schema < 3 && kind === 'metric' && o.metric != null) o = Object.fromEntries(Object.entries(o).map(([k, v]) => [k === 'metric' ? 'name' : k, v]));
  if (schema < 2 && ['device', 'log', 'health', 'placement', 'job'].includes(kind)) {
    if (o.gpu != null) o = Object.assign({}, o, { gpu: asNumber(o.gpu) });
    if (Array.isArray(o.devices)) o = Object.assign({}, o, { devices: o.devices.map(d => (d && d.gpu != null ? Object.assign({}, d, { gpu: asNumber(d.gpu) }) : d)) });
  }
  return o;
}
// Copy a current store into `dst` as format `schema` would have written it (manifest included; format 1 had none).
function writeOlder(src, dst, schema) {
  for (const [rel, text] of Object.entries(files(src))) {
    const kind = rel.split('/')[0];
    fs.mkdirSync(path.join(dst, kind), { recursive: true });
    fs.writeFileSync(path.join(dst, rel), text.split('\n').filter(Boolean).map(l => JSON.stringify(older(kind, JSON.parse(l), schema))).join('\n') + '\n');
  }
  if (schema > 1) writeMeta(dst, { schema, backend: 'jsonl' });
}

// Per-minute metric records the way the current OpenRCA importer writes them (key order included).
const metrics = (n = 90) => Array.from({ length: n }, (_, i) => ({ t: T0 + 600 + i * 60, component: i % 2 ? 'Tomcat01' : 'MG01', metric: i % 3 ? 'OSLinux-CPU_CPU_CPUCpuUtil' : 'span.p95Ms', family: i % 3 ? 'cpu' : 'latency', value: 20 + (i % 7), source: 'openrca' }));

test('registry: versions 1 … SCHEMA one step at a time, each with an id, a description and something to do', () => {
  assert.equal(checkRegistry(), SCHEMA, 'the last migration lands on the format the store code writes');
  assert.deepEqual(MIGRATIONS.map(m => m.id), ['0002-gpu-index-strings', '0003-metric-series-field']);
  for (const m of MIGRATIONS) assert.ok(m.why && m.why.length > 40, `${m.id} says why it exists`);
  const m2 = byId('0002-gpu-index-strings');
  assert.throws(() => checkRegistry([m2, Object.assign({}, m2, { from: 3, to: 4 })]), /duplicate id/);
  assert.throws(() => checkRegistry([Object.assign({}, m2, { from: 2, to: 3 })]), /expected 1 → 2/);
  assert.throws(() => checkRegistry([m2, { id: 'x', from: 2, to: 4, description: 'd', kinds: ['device'], record: r => r }]), /expected 2 → 3/);
  assert.throws(() => checkRegistry([m2, { id: 'x', from: 2, to: 3, description: 'd', kinds: ['device'] }]), /no record transform or folder step/);
  assert.throws(() => checkRegistry([m2, { id: 'x', from: 2, to: 3, kinds: [], record: r => r }]), /description and kinds/);
});

test('0002: GPU indexes become strings, top level and in device lists; string indexes pass through untouched', () => {
  const f = byId('0002-gpu-index-strings').record;
  assert.deepEqual(f({ t: 1, node: 'a', gpu: 0, sm: 0.5 }), { t: 1, node: 'a', gpu: '0', sm: 0.5 });
  assert.deepEqual(Object.keys(f({ t: 1, node: 'a', gpu: 3, sm: 0.5 })), ['t', 'node', 'gpu', 'sm'], 'key order kept, so dedupe still matches');
  assert.deepEqual(f({ t: 1, job: 'j', devices: [{ node: 'a', gpu: 1 }, { node: 'b', gpu: '2' }] }).devices, [{ node: 'a', gpu: '1' }, { node: 'b', gpu: '2' }]);
  const cur = { t: 1, node: 'a', gpu: '7', devices: [{ node: 'a', gpu: '7' }] };
  assert.equal(f(cur), cur, 'a current record is returned as is');
  assert.deepEqual(f({ t: 1, job: 'j', gpuCount: 8, node: 'a' }), { t: 1, job: 'j', gpuCount: 8, node: 'a' }, 'pods without device indexes are left alone');
  for (const r of [{ t: 1, gpu: 0 }, { t: 1, devices: [{ gpu: 4 }, null] }]) assert.deepEqual(f(f(r)), f(r), 'idempotent');
});

test('0003: OpenRCA metric records from d603f6f ({ name }) read as the current importer writes them ({ metric })', () => {
  const f = byId('0003-metric-series-field').record;
  const cur = metrics(1)[0], old = older('metric', cur, 2);
  assert.deepEqual(Object.keys(old), ['t', 'component', 'name', 'family', 'value', 'source']);
  assert.equal(JSON.stringify(f(old)), JSON.stringify(cur), 'byte for byte the line the current importer writes');
  assert.equal(f(cur), cur);
  const both = { t: 1, component: 'c', metric: 'cpu', name: 'label', value: 1 };
  assert.equal(f(both), both, 'a record that already has metric keeps any other name field');
  assert.deepEqual(f(f(old)), f(old), 'idempotent');
});

test('N-1 → N on the demo fleet: every record kept byte for byte, originals backed up, a re-run does nothing', () => {
  const root = tmp(), cur = path.join(root, 'current');
  ok(['demo', '--store', cur]);
  new DataStore(cur).append('metric', metrics());
  const want = files(cur);
  assert.ok(Object.keys(want).length >= 8 && want['metric/2026-01-15.jsonl'], 'the demo fleet has device, job, log, placement, metric … days');
  assert.equal(migrate(new DataStore(cur)).pending.length, 0, 'the demo store is current');
  for (const from of [SCHEMA - 1, 1]) {
    const dir = path.join(root, `from-${from}`);
    writeOlder(cur, dir, from);
    if (from === 1) { fs.mkdirSync(path.join(dir, 'keep', 'device'), { recursive: true }); fs.copyFileSync(path.join(dir, 'device', '2026-01-15.jsonl'), path.join(dir, 'keep', 'device', '2026-01-15.jsonl')); }
    const old = files(dir);
    assert.notDeepEqual(old, want);
    // the note every other command prints, and the plan
    const note = ok(['data', 'summary', '--store', dir]).stderr;
    assert.match(note, new RegExp(`format ${from}; this fleetops writes format ${SCHEMA}`)); assert.match(note, /0003-metric-series-field/); assert.match(note, /--plan/);
    const plan = JSON.parse(ok(['data', 'migrate', '--plan', '--store', dir, '--json']).stdout).migrate;
    assert.equal(plan.applied, false); assert.equal(plan.from, from); assert.equal(plan.to, SCHEMA);
    assert.deepEqual(plan.pending, MIGRATIONS.filter(m => m.from >= from).map(m => m.id));
    const m3 = plan.migrations.find(m => m.id === '0003-metric-series-field');
    assert.deepEqual(m3.kinds.find(k => k.kind === 'metric'), { kind: 'metric', days: 1, records: 90, changed: 90, daysChanged: 1, bytes: Buffer.byteLength(old['metric/2026-01-15.jsonl']) });
    if (from === 1) {
      const dev = plan.migrations[0].kinds.find(k => k.kind === 'device');
      assert.equal(dev.changed, dev.records, 'every demo device sample had a numeric index'); assert.ok(dev.records > 1000);
      assert.deepEqual(plan.subStores.map(s => [s.name, s.from, s.pending.length]), [['keep', 1, 2]]);
    }
    assert.deepEqual(files(dir), old, 'the plan wrote nothing');
    assert.match(ok(['data', 'migrate', '--store', dir]).stdout, /dry run: nothing was written[\s\S]*Stop `fleetops serve`/);
    // apply
    const applied = ok(['data', 'migrate', '--apply', '--store', dir]).stdout;
    assert.match(applied, new RegExp(`done: \\d+ day file\\(s\\) rewritten, \\d+ record\\(s\\) changed; the store is at format ${SCHEMA}`));
    assert.deepEqual(files(dir), want, `format ${from} → ${SCHEMA}: every day file is what the current code writes`);
    const meta = readMeta(dir);
    assert.equal(meta.schema, SCHEMA); assert.equal(meta.migrating, undefined);
    assert.deepEqual(meta.history.map(h => h.id), plan.pending);
    const backup = path.join(dir, '.migrate-backup', `format-${from}`);
    for (const [rel, text] of Object.entries(old)) if (want[rel] !== text) assert.equal(fs.readFileSync(path.join(backup, rel), 'utf8'), text, `original of ${rel} kept`);
    assert.equal(JSON.parse(fs.readFileSync(path.join(backup, 'fleetops-store.json'), 'utf8')).schema, from);
    assert.ok(!fs.existsSync(path.join(dir, '.migrate-staging')));
    assert.deepEqual(JSON.parse(ok(['data', 'summary', '--store', dir, '--json']).stdout).summary, JSON.parse(ok(['data', 'summary', '--store', cur, '--json']).stdout).summary, 'same counts, ranges and sources');
    if (from === 1) {
      assert.deepEqual(files(path.join(dir, 'keep')), { 'device/2026-01-15.jsonl': want['device/2026-01-15.jsonl'] }, 'keep/ migrated too');
      assert.equal(readMeta(path.join(dir, 'keep')).schema, SCHEMA);
    }
    // re-run: nothing to do, nothing touched
    const stamp = fs.statSync(path.join(dir, 'metric', '2026-01-15.jsonl')).mtimeMs;
    assert.match(ok(['data', 'migrate', '--apply', '--store', dir]).stdout, /nothing to do/);
    assert.equal(fs.statSync(path.join(dir, 'metric', '2026-01-15.jsonl')).mtimeMs, stamp);
    assert.equal(ok(['data', 'summary', '--store', dir]).stderr, '', 'no note once current');
    assert.equal(new DataStore(dir).append('metric', metrics(), { dedupe: true }).skipped, 90, 're-importing the same telemetry after the upgrade adds no duplicates');
  }
});

test('a run stopped part-way: the store refuses other commands, the plan says so, --apply resumes and finishes', () => {
  const src = tmp(), s0 = new DataStore(src);
  s0.append('device', [0, 1, 2].flatMap(d => [{ t: T0 + d * 86400 + 60, node: 'a', gpu: '0' }, { t: T0 + d * 86400 + 120, node: 'a', gpu: '1' }]));
  s0.append('metric', metrics(3).map((r, i) => Object.assign({}, r, { t: T0 + i * 86400 + 30 })));
  const want = files(src), dir = tmp();
  writeOlder(src, dir, 1);
  fs.writeFileSync(path.join(dir, 'device', '2026-01-16.jsonl.tmp'), '{"half":'); // a rewrite an earlier crash left behind
  const s = new DataStore(dir);
  let n = 0;
  assert.throws(() => migrate(s, { apply: true, onDay: st => { if (st.changed && ++n === 2) throw new Error('power cut'); } }), /power cut/);
  const meta = readMeta(dir);
  assert.equal(meta.schema, 1); assert.equal(meta.migrating.id, '0002-gpu-index-strings'); assert.deepEqual(meta.migrating.done, ['device/2026-01-15', 'device/2026-01-16']);
  assert.throws(() => new DataStore(dir), /middle of migration 0002-gpu-index-strings \(2 day file\(s\) done\)/);
  assert.throws(() => checkMeta(dir, 'jsonl'), /fleetops data migrate --apply/);
  const r = run(['data', 'summary', '--store', dir]); assert.equal(r.status, 1); assert.match(r.stderr, /middle of migration/);
  assert.equal(storeStatus(dir).state, 'migrating'); assert.match(statusNote(storeStatus(dir)), /finishes it/);
  assert.match(ok(['data', 'migrate', '--plan', '--store', dir]).stdout, /resuming a stopped migration/);
  assert.ok(!fs.existsSync(path.join(dir, 'device', '2026-01-16.jsonl.tmp')), 'the stale half-written file was cleared');
  const res = migrate(new DataStore(dir, { allowMigrating: true }), { apply: true });
  assert.equal(res.resumed, true);
  assert.deepEqual(res.steps.filter(x => x.done).map(x => x.day), ['2026-01-15', '2026-01-16'], 'days done before are skipped');
  assert.deepEqual(res.steps.filter(x => x.id.startsWith('0002') && !x.done).map(x => [x.day, x.changed]), [['2026-01-17', 2]]);
  assert.deepEqual(files(dir), want);
  assert.equal(readMeta(dir).schema, SCHEMA);
  assert.equal(new DataStore(dir).query('device').length, 6);
  assert.equal(migrate(new DataStore(dir), { apply: true }).steps.length, 0, 'a second run has nothing to do');
  // a migration this code doesn't know can't be continued
  writeMeta(dir, { schema: 1, backend: 'jsonl', migrating: { id: '0002-something-else', done: [] } });
  assert.throws(() => migrate(new DataStore(dir, { allowMigrating: true }), { apply: true }), /can't continue/);
});

// The Parquet layout (a folder per day) without DuckDB: the same interface over day=YYYY-MM-DD/part.jsonl.
class DirStore {
  constructor(dir) { this.dir = dir; this.failNext = false; }
  dayPath(kind, d) { return path.join(this.dir, kind, `day=${d}`); }
  days(kind) { const k = path.join(this.dir, kind); return fs.existsSync(k) ? fs.readdirSync(k).filter(x => x.startsWith('day=')).map(x => x.slice(4)).sort() : []; }
  readDay(kind, d) { const p = this.dayPath(kind, d); return fs.existsSync(p) ? fs.readdirSync(p).sort().flatMap(f => fs.readFileSync(path.join(p, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))) : []; }
  dropDay(kind, d) { fs.rmSync(this.dayPath(kind, d), { recursive: true, force: true }); }
  rewriteDay(kind, d, recs) {
    this.dropDay(kind, d); fs.mkdirSync(this.dayPath(kind, d), { recursive: true });
    const lines = recs.map(r => JSON.stringify(r));
    if (this.failNext) { this.failNext = false; fs.writeFileSync(path.join(this.dayPath(kind, d), 'part-0.jsonl'), lines.slice(0, 1).join('\n') + '\n'); throw new Error('killed mid-write'); }
    fs.writeFileSync(path.join(this.dayPath(kind, d), 'part-0.jsonl'), lines.join('\n') + '\n');
  }
}

test('Parquet-style day folders: moved aside, rewritten, put back if the run dies mid-write, backed up once', () => {
  const dir = tmp(), s = new DirStore(dir);
  const day = d => [{ t: T0 + d * 86400 + 1, node: 'a', gpu: 0 }, { t: T0 + d * 86400 + 2, node: 'a', gpu: 1 }, { t: T0 + d * 86400 + 3, node: 'b', gpu: '2' }];
  for (const d of [0, 1]) { fs.mkdirSync(s.dayPath('device', `2026-01-1${5 + d}`), { recursive: true }); fs.writeFileSync(path.join(s.dayPath('device', `2026-01-1${5 + d}`), 'part-a.jsonl'), day(d).map(r => JSON.stringify(r)).join('\n') + '\n'); }
  writeMeta(dir, { schema: 1, backend: 'parquet' });
  const reg = [byId('0002-gpu-index-strings')];
  s.failNext = true;
  assert.throws(() => migrate(s, { apply: true, migrations: reg }), /killed mid-write/);
  assert.equal(s.readDay('device', '2026-01-15').length, 1, 'the day holds a partial write');
  assert.ok(fs.existsSync(path.join(dir, '.migrate-staging', '0002-gpu-index-strings', 'device', 'day=2026-01-15', 'part-a.jsonl')), 'the old day waits aside');
  const r = migrate(s, { apply: true, migrations: reg });
  assert.equal(r.resumed, true);
  for (const d of [0, 1]) assert.deepEqual(s.readDay('device', `2026-01-1${5 + d}`), day(d).map(x => Object.assign({}, x, { gpu: String(x.gpu) })), 'every record, in order');
  assert.ok(!fs.existsSync(path.join(dir, '.migrate-staging')));
  const kept = path.join(dir, '.migrate-backup', 'format-1', 'device', 'day=2026-01-15', 'part-a.jsonl');
  assert.equal(fs.readFileSync(kept, 'utf8').split('\n').filter(Boolean).length, 3, 'the original day folder is the backup');
  assert.equal(readMeta(dir).schema, 2);
});

test('a folder step runs once per kind folder; --no-backup and --backup DIR; plan counts what earlier steps would change', () => {
  const src = tmp(), dir = tmp(), seen = [];
  new DataStore(src).append('metric', metrics(2));
  writeOlder(src, dir, 1);
  const s = new DataStore(dir);
  const reg = [byId('0002-gpu-index-strings'), byId('0003-metric-series-field'),
    { id: '0004-test-folder', from: 3, to: 4, description: 'a folder step', kinds: ['metric', 'device'], folder: ({ kind, dir: kd, apply }) => { seen.push([kind, apply, fs.existsSync(kd)]); return { note: `${kind}: checked` }; } }];
  const plan = migrate(s, { migrations: reg });
  assert.deepEqual(plan.folders.map(f => [f.id, f.kind, f.note]), [['0004-test-folder', 'metric', 'metric: checked'], ['0004-test-folder', 'device', 'device: checked']]);
  assert.deepEqual(seen, [['metric', false, true], ['device', false, false]]);
  const elsewhere = path.join(tmp(), 'bk');
  const r = migrate(new DataStore(dir), { apply: true, migrations: reg, backup: elsewhere });
  assert.equal(r.backup, elsewhere); assert.ok(fs.existsSync(path.join(elsewhere, 'metric', '2026-01-15.jsonl')));
  assert.equal(readMeta(dir).schema, 4);
  assert.throws(() => migrate(new DataStore(dir)), /format 4, newer than this fleetops/, 'the real registry stops at 3');
  // --no-backup
  const d2 = tmp(); writeOlder(src, d2, 2);
  assert.match(ok(['data', 'migrate', '--apply', '--no-backup', '--store', d2]).stdout, /done: 1 day file/);
  assert.ok(!fs.existsSync(path.join(d2, '.migrate-backup')));
  // a dry run counts a later migration on the records as the earlier ones would leave them
  const d3 = tmp(); fs.mkdirSync(path.join(d3, 'device')); fs.writeFileSync(path.join(d3, 'device', '2026-01-15.jsonl'), '{"t":1768435260,"node":"a","gpu":0}\n');
  const after2 = { id: '0003-after-0002', from: 2, to: 3, description: 'marks GPU "0"', kinds: ['device'], record: r => (r.gpu === '0' ? Object.assign({}, r, { first: true }) : r) };
  assert.deepEqual(migrate(new DataStore(d3), { migrations: [byId('0002-gpu-index-strings'), after2] }).steps.map(x => [x.id, x.changed]), [['0002-gpu-index-strings', 1], ['0003-after-0002', 1]]);
  for (const [a, re] of [[['--plan', '--apply'], /not both/], [['--backup', elsewhere, '--no-backup'], /not both/]]) { const x = run(['data', 'migrate', ...a, '--store', d2]); assert.equal(x.status, 1); assert.match(x.stderr, re); }
});

test('a store newer than the code is refused everywhere, and nothing is written to it', () => {
  const dir = tmp();
  new DataStore(dir).append('metric', metrics(2));
  writeMeta(dir, { schema: SCHEMA + 1, backend: 'jsonl', history: [{ id: '0004-from-the-future', at: '2027-02-01T00:00:00Z' }] });
  const before = fs.readFileSync(path.join(dir, 'fleetops-store.json'), 'utf8'), data = files(dir);
  assert.throws(() => new DataStore(dir), new RegExp(`format ${SCHEMA + 1}, newer than this fleetops \\(it knows formats up to ${SCHEMA}\\)`));
  for (const a of [['data', 'summary'], ['data', 'migrate', '--plan'], ['data', 'migrate', '--apply']]) {
    const r = run([...a, '--store', dir]); assert.equal(r.status, 1, a.join(' ')); assert.match(r.stderr, /newer than this fleetops[\s\S]*upgrade fleetops/);
  }
  assert.equal(fs.readFileSync(path.join(dir, 'fleetops-store.json'), 'utf8'), before); assert.deepEqual(files(dir), data);
  assert.equal(storeStatus(dir).state, 'newer'); assert.match(statusNote(storeStatus(dir)), /upgrade fleetops/);
});

test('storeStatus reads a store without opening it: new, current, older, migrating, newer', () => {
  const none = path.join(tmp(), 'nothing');
  assert.deepEqual(storeStatus(none), { dir: none, backend: null, schema: null, current: SCHEMA, state: 'new', pending: [], migrating: null });
  assert.ok(!fs.existsSync(none), 'nothing was created');
  const legacy = tmp(); fs.mkdirSync(path.join(legacy, 'device')); fs.writeFileSync(path.join(legacy, 'device', '2026-01-15.jsonl'), '{"t":1768435260,"node":"a","gpu":0}\n');
  assert.equal(storeStatus(legacy).state, 'older'); assert.equal(storeStatus(legacy).schema, 1, 'files without a manifest are format 1 (0.7.0)');
  assert.ok(!fs.existsSync(path.join(legacy, 'fleetops-store.json')), 'storeStatus writes no manifest');
  assert.equal(statusNote(storeStatus(new DataStore(tmp()).dir)), null);
  assert.deepEqual(subStoreNames(legacy), []);
});

test('migrateAll finds the keep/ and rollup-N/ sub-stores and nothing else', async () => {
  const dir = tmp(); new DataStore(path.join(dir, 'rollup-3600')); new DataStore(path.join(dir, 'keep'));
  fs.mkdirSync(path.join(dir, 'rollup-x')); fs.mkdirSync(path.join(dir, '.migrate-backup'));
  assert.deepEqual(subStoreNames(dir), ['keep', 'rollup-3600']);
  const r = await migrateAll(new DataStore(dir), { apply: true });
  assert.deepEqual(r.subStores.map(x => [x.name, x.pending.length]), [['keep', 0], ['rollup-3600', 0]]);
});

test('the committed format 2 fixture (as d603f6f wrote it): the plan reads it without writing, a copy migrates', () => {
  const fx = path.join(here, 'fixtures', 'store-format-2'), before = files(fx), mf = fs.readFileSync(path.join(fx, 'fleetops-store.json'), 'utf8');
  const plan = JSON.parse(ok(['data', 'migrate', '--plan', '--store', fx, '--json']).stdout).migrate;
  assert.deepEqual([plan.from, plan.to, plan.pending], [2, SCHEMA, ['0003-metric-series-field']]);
  assert.deepEqual(plan.migrations[0].kinds, [{ kind: 'metric', days: 1, records: 18, changed: 18, daysChanged: 1, bytes: Buffer.byteLength(before['metric/2026-12-12.jsonl']) }]);
  assert.deepEqual(files(fx), before); assert.equal(fs.readFileSync(path.join(fx, 'fleetops-store.json'), 'utf8'), mf, 'a dry run leaves the fixture as committed');
  const dir = path.join(tmp(), 's'); fs.cpSync(fx, dir, { recursive: true });
  ok(['data', 'migrate', '--apply', '--store', dir]);
  const recs = JSON.parse(ok(['data', 'query', 'metric', '--store', dir, '--json']).stdout).records;
  assert.equal(recs.length, 18); assert.ok(recs.every(r => r.metric && !('name' in r)));
  assert.equal(new Set(recs.map(r => `${r.component}/${r.metric}`)).size, 3, 'three series again, not one per component');
  assert.equal(files(dir)['device/2026-12-12.jsonl'], before['device/2026-12-12.jsonl'], 'device days untouched');
});

test('the Parquet backend: a format 1 store\'s day folders swapped and backed up, every record kept', { skip: !duckdbAvailable() && 'npm install --no-save @duckdb/node-api@2.0.1-r.1 to run (CI does)' }, async () => {
  const dir = tmp(), recs = [0, 1].flatMap(d => [0, 1, 2].map(g => ({ t: T0 + d * 86400 + 60 * (g + 1), node: 'a', gpu: g, sm: 0.5, faults: [] })));
  let p = await openStore(dir, { backend: 'parquet' });
  p.append('device', recs); p.append('metric', metrics(4)); p.close();
  writeMeta(dir, Object.assign(readMeta(dir), { schema: 1 }));
  p = await openStore(dir, { allowMigrating: true });
  try {
    const plan = await migrateAll(p);
    assert.deepEqual(plan.migrations.map(m => [m.id, m.kinds.reduce((n, k) => n + k.changed, 0)]), [['0002-gpu-index-strings', 6], ['0003-metric-series-field', 0]]);
    const r = await migrateAll(p, { apply: true });
    assert.equal(r.backend, 'parquet'); assert.equal(readMeta(dir).schema, SCHEMA);
    assert.deepEqual(p.query('device').map(x => [x.t, x.gpu]), recs.map(x => [x.t, String(x.gpu)]));
    assert.equal(p.query('metric').length, 4);
    for (const d of ['2026-01-15', '2026-01-16']) assert.ok(fs.readdirSync(path.join(dir, '.migrate-backup', 'format-1', 'device', `day=${d}`)).length, `day ${d} backed up`);
    assert.ok(!fs.existsSync(path.join(dir, '.migrate-staging')));
  } finally { p.close(); }
});
