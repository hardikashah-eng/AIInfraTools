// Store format versions and the migrations between them (docs/UPGRADES.md).
//
// <store>/fleetops-store.json, the manifest, records the format: { schema, backend, history: [{ id, at }], migrating? }.
// MIGRATIONS is the ordered registry: each entry moves a store from version `from` to `to` = from + 1, with a pure
// per-record transform (`record`) for the day files of its `kinds`, and/or a per-folder step (`folder`) run once per
// kind folder. Transforms must be idempotent (a record already in the new format comes back unchanged), so a
// migration that stopped part-way can simply run again.
//
// `migrate(store)` is a dry run: what would change, day file by day file, with counts. `migrate(store, { apply: true })`
// rewrites only the day files that change. A JSON-lines day is written beside the old one and renamed over it (atomic on
// one filesystem); a Parquet day folder is first moved aside in one rename, then written again, and moved back if the
// run stops before the new one is complete. The originals are copied to a backup folder first unless `backup: false`.
// After each day the manifest records it as done, so a stopped run resumes where it was; the store refuses other
// commands until the migration is finished (store.mjs checkMeta).
import fs from 'node:fs';
import path from 'node:path';
import { readMeta, writeMeta, openStore } from './store.mjs';

export const BACKUP_DIR = '.migrate-backup';
const STAGING_DIR = '.migrate-staging';

const str = v => (v == null ? v : String(v));
const devs = list => (Array.isArray(list) ? list.map(d => (d && d.gpu != null && typeof d.gpu !== 'string' ? Object.assign({}, d, { gpu: str(d.gpu) }) : d)) : list);
// Rename one key in place, so the record's key order (and so its JSON line, which dedupe compares) is the same as a
// record written in the new format.
const renameKey = (r, from, to) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k === from ? to : k, v]));

export const MIGRATIONS = [
  {
    id: '0002-gpu-index-strings', from: 1, to: 2,
    description: 'GPU indexes as strings in device, log, health, placement and job records',
    why: 'some adapters wrote numbers, so "0" and 0 were two GPUs; the store was versioned for this (#164, 5b8b2e8)',
    kinds: ['device', 'log', 'health', 'placement', 'job'],
    record: r => {
      let o = r;
      if (r.gpu != null && typeof r.gpu !== 'string') o = Object.assign({}, r, { gpu: String(r.gpu) });
      if (Array.isArray(r.devices) && r.devices.some(d => d && d.gpu != null && typeof d.gpu !== 'string')) o = Object.assign({}, o, { devices: devs(r.devices) });
      return o;
    },
  },
  {
    id: '0003-metric-series-field', from: 2, to: 3,
    description: 'metric records name their series `metric`, not `name`',
    why: 'the OpenRCA importer as first committed (d603f6f, PR #196) wrote { component, name, family, value }; the merge '
      + 'with RCAEval (402e38c) renamed the field to `metric`, which rca localize and the query catalog read: the '
      + 'change-point ranking skips records without it, and the calibrated one merges them into one series per component',
    kinds: ['metric'],
    record: r => (r.metric == null && r.name != null ? renameKey(r, 'name', 'metric') : r),
  },
];

// The registry's own rules: versions 1 … N with no gap, one step at a time, unique ids, something to do and a
// description. Throws on the first problem; returns the version the registry ends at.
export function checkRegistry(list = MIGRATIONS) {
  const ids = new Set();
  let v = 1;
  for (const m of list) {
    if (!m.id || ids.has(m.id)) throw new Error(`migration ${m.id}: missing or duplicate id`);
    ids.add(m.id);
    if (m.from !== v || m.to !== v + 1) throw new Error(`migration ${m.id}: goes ${m.from} → ${m.to}, expected ${v} → ${v + 1}`);
    if (typeof m.record !== 'function' && typeof m.folder !== 'function') throw new Error(`migration ${m.id}: no record transform or folder step`);
    if (!m.description || !Array.isArray(m.kinds) || !m.kinds.length) throw new Error(`migration ${m.id}: needs a description and kinds`);
    v = m.to;
  }
  return v;
}

// What a store directory is, without opening it (nothing is written): its format, what this code would do to it.
// For `aiinfra upgrade --plan` (AIT-12) and the note other commands print.
export function storeStatus(dir, { migrations = MIGRATIONS } = {}) {
  const current = checkRegistry(migrations), d = path.resolve(dir), m = readMeta(d);
  const used = fs.existsSync(d) && fs.readdirSync(d).length > 0;
  const schema = m ? m.schema : used ? 1 : null;
  const state = schema == null ? 'new' : schema > current ? 'newer' : m && m.migrating ? 'migrating' : schema < current ? 'older' : 'current';
  const pending = schema == null || schema > current ? [] : migrations.filter(x => x.from >= schema).map(x => x.id);
  return { dir: d, backend: (m && m.backend) || null, schema, current, state, pending,
    migrating: m && m.migrating ? { id: m.migrating.id, done: (m.migrating.done || []).length, startedAt: m.migrating.startedAt || null } : null };
}

// One line for a store that isn't current, or null.
export function statusNote(st) {
  if (st.state === 'older') return `store ${st.dir} is format ${st.schema}; this fleetops writes format ${st.current}. ${st.pending.length} migration(s) to run (${st.pending.join(', ')}): \`fleetops data migrate --plan\` shows what changes, \`--apply\` makes the change (stop writers first)`;
  if (st.state === 'migrating') return `store ${st.dir} is in the middle of migration ${st.migrating.id}: \`fleetops data migrate --apply\` finishes it`;
  if (st.state === 'newer') return `store ${st.dir} is format ${st.schema}, newer than this fleetops (${st.current}): upgrade fleetops`;
  return null;
}

const sizeOf = p => { if (!fs.existsSync(p)) return 0; const s = fs.statSync(p); return s.isDirectory() ? fs.readdirSync(p).reduce((t, f) => t + sizeOf(path.join(p, f)), 0) : s.size; };
const moveOrCopy = (a, b) => {
  fs.mkdirSync(path.dirname(b), { recursive: true });
  try { fs.renameSync(a, b); } catch (e) { if (e.code !== 'EXDEV') throw e; fs.cpSync(a, b, { recursive: true }); fs.rmSync(a, { recursive: true, force: true }); }
};
const dayRecords = (store, kind, d) => {
  if (store.readDay) return store.readDay(kind, d);
  const t0 = Date.parse(d + 'T00:00:00Z') / 1000;
  return store.query(kind, { from: t0 - 1e-6, to: t0 + 86400 - 1e-6, sort: false });
};
const dayPath = (store, kind, d) => (store.dayPath ? store.dayPath(kind, d) : null);

// A Parquet day that a stopped run had moved aside: put it back (and drop what was half written in its place).
function recoverStaged(store, id, kind, d) {
  const p = dayPath(store, kind, d);
  if (!p) return false;
  const staged = path.join(store.dir, STAGING_DIR, id, path.relative(store.dir, p));
  if (!fs.existsSync(staged)) return false;
  fs.rmSync(p, { recursive: true, force: true });
  moveOrCopy(staged, p);
  return true;
}

// Replace one day with `records`: originals to the backup first (once: a later migration keeps the first copy).
function swapDay(store, id, kind, d, records, backup) {
  const p = dayPath(store, kind, d);
  if (!p || !fs.existsSync(p)) { store.rewriteDay(kind, d, records); return; }
  const rel = path.relative(store.dir, p), keep = backup ? path.join(backup, rel) : null;
  if (!fs.statSync(p).isDirectory()) {
    if (keep && !fs.existsSync(keep)) { fs.mkdirSync(path.dirname(keep), { recursive: true }); fs.copyFileSync(p, keep); }
    store.rewriteDay(kind, d, records); // <day>.jsonl.tmp, renamed over <day>.jsonl
    return;
  }
  const staged = path.join(store.dir, STAGING_DIR, id, rel);
  moveOrCopy(p, staged);
  store.rewriteDay(kind, d, records);
  if (store.flush) store.flush();
  if (keep && !fs.existsSync(keep)) moveOrCopy(staged, keep); else fs.rmSync(staged, { recursive: true, force: true });
}

// Plan (default) or apply the migrations from the store's format to the registry's last one.
//   apply     rewrite (otherwise nothing is written)
//   backup    a folder for the originals of every day file that changes (default <store>/.migrate-backup/format-N),
//             or false for none
//   onDay     called after each day file with its step (progress; a test stops a run with it)
// Returns { store, backend, from, to, pending, migrations: [{ id, from, to, description, why, kinds: [{ kind, days,
//   records, changed, daysChanged, bytes }] }],
//   steps: [{ id, to, what, kind, day, records, changed, bytes, done? }], folders, applied, resumed, backup }.
export function migrate(store, { apply = false, backup, migrations = MIGRATIONS, onDay } = {}) {
  const target = checkRegistry(migrations);
  if (store.flush) store.flush(); // Parquet buffers appends: the day folders on disk must be complete
  const meta0 = readMeta(store.dir) || { schema: 1 };
  if (meta0.schema > target) throw new Error(`store ${store.dir} is format ${meta0.schema}, newer than this fleetops (it knows formats up to ${target}): upgrade fleetops; nothing was changed`);
  const todo = migrations.filter(m => m.from >= meta0.schema);
  if (meta0.migrating && (!todo.length || todo[0].id !== meta0.migrating.id)) throw new Error(`store ${store.dir} is in the middle of migration ${meta0.migrating.id}, which this fleetops can't continue (its next is ${todo[0] ? todo[0].id : 'none'})`);
  const out = { store: store.dir, backend: meta0.backend || 'jsonl', from: meta0.schema, to: target,
    pending: todo.map(m => m.id), migrations: [], steps: [], folders: [], applied: !!apply, resumed: !!meta0.migrating, backup: null };
  let meta = Object.assign({}, meta0);
  let keep = null;
  if (apply && todo.length && backup !== false) {
    keep = path.resolve(backup || (meta0.migrating && meta0.migrating.backup) || path.join(store.dir, BACKUP_DIR, `format-${meta0.schema}`));
    fs.mkdirSync(keep, { recursive: true });
    const mf = path.join(keep, 'fleetops-store.json');
    if (!fs.existsSync(mf)) fs.writeFileSync(mf, JSON.stringify(meta0, null, 1) + '\n');
    out.backup = keep;
  }
  const earlier = []; // dry run: the earlier migrations' transforms, so a later one is counted on what it would see
  for (const m of todo) {
    const sum = { id: m.id, from: m.from, to: m.to, description: m.description, why: m.why || null, kinds: [] };
    out.migrations.push(sum);
    const resume = meta.migrating && meta.migrating.id === m.id ? meta.migrating : null;
    const done = new Set(resume ? resume.done : []);
    if (apply && !resume) { meta = Object.assign({}, meta, { migrating: { id: m.id, from: m.from, to: m.to, startedAt: new Date().toISOString(), backup: keep, done: [] } }); writeMeta(store.dir, meta); }
    for (const kind of m.kinds) {
      const k = { kind, days: 0, records: 0, changed: 0, daysChanged: 0, bytes: 0 };
      sum.kinds.push(k);
      if (apply) { const kd = path.join(store.dir, kind); if (fs.existsSync(kd)) for (const f of fs.readdirSync(kd)) if (f.endsWith('.jsonl.tmp')) fs.rmSync(path.join(kd, f), { force: true }); }
      if (m.folder) out.folders.push(Object.assign({ id: m.id, kind }, m.folder({ store, kind, dir: path.join(store.dir, kind), apply: !!apply })));
      if (!m.record) continue;
      const before = earlier.filter(e => e.kinds.includes(kind)).map(e => e.record);
      for (const d of store.days(kind)) {
        k.days++;
        const key = `${kind}/${d}`;
        if (apply && done.has(key)) { out.steps.push({ id: m.id, to: m.to, what: m.description, kind, day: d, records: null, changed: 0, bytes: 0, done: true }); continue; }
        if (apply) recoverStaged(store, m.id, kind, d);
        const recs = dayRecords(store, kind, d).map(r => before.reduce((x, f) => f(x), r));
        const next = recs.map(m.record);
        const changed = next.reduce((n, r, i) => n + (JSON.stringify(r) !== JSON.stringify(recs[i]) ? 1 : 0), 0);
        const p = dayPath(store, kind, d), bytes = changed && p ? sizeOf(p) : 0;
        const step = { id: m.id, to: m.to, what: m.description, kind, day: d, records: recs.length, changed, bytes };
        k.records += recs.length; k.changed += changed; if (changed) { k.daysChanged++; k.bytes += bytes; }
        if (apply && changed) swapDay(store, m.id, kind, d, next, keep);
        if (apply) { done.add(key); meta.migrating.done.push(key); writeMeta(store.dir, meta); }
        out.steps.push(step);
        if (onDay) onDay(step);
      }
    }
    if (apply) {
      const at = new Date().toISOString();
      meta = Object.assign({}, meta, { schema: m.to, history: (meta.history || []).concat({ id: m.id, at }), migratedAt: at });
      delete meta.migrating;
      writeMeta(store.dir, meta);
      fs.rmSync(path.join(store.dir, STAGING_DIR, m.id), { recursive: true, force: true });
    } else earlier.push(m);
  }
  if (apply) fs.rmSync(path.join(store.dir, STAGING_DIR), { recursive: true, force: true });
  return out;
}

// The stores inside a store that hold records of their own: keep/ (incident windows) and rollup-N/ (retention.mjs).
export const subStoreNames = dir => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && /^(keep|rollup-\d+)$/.test(e.name)).map(e => e.name).sort() : []);

// The store and its sub-stores, each with its own manifest, backend and backup (a given backup folder gets one
// sub-folder per sub-store).
export async function migrateAll(store, opts = {}) {
  const main = migrate(store, opts);
  main.subStores = [];
  for (const name of subStoreNames(store.dir)) {
    const dir = path.join(store.dir, name), m = readMeta(dir);
    const s = await openStore(dir, { backend: (m && m.backend) || main.backend, allowMigrating: true });
    try {
      const backup = opts.backup === false ? false : opts.backup ? path.join(opts.backup, name) : undefined;
      main.subStores.push(Object.assign({ name }, migrate(s, Object.assign({}, opts, { backup }))));
    } finally { if (s.close) s.close(); }
  }
  return main;
}
