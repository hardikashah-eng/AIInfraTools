// Shared read-only query context. Scope filters root records before any user stages,
// with event-time FOLLOW as a fallback. This is not the authorization boundary:
// the store passed here has already been tenant-scoped.
import { QueryError } from './parse.mjs';
import * as Follow from './follow.mjs';

export const DIMENSIONS = ['region', 'servingRegion', 'site', 'pool', 'serviceType'];
const nonempty = v => typeof v === 'string' && v.trim() !== '';
const time = v => typeof v === 'number' ? v : typeof v === 'string' && /Z$|[+-]\d\d:\d\d$/.test(v) ? Date.parse(v) / 1000 : NaN;
export function normalizeScope(input) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new QueryError('scope must be an object');
  const s = {};
  for (const k of Object.keys(input)) {
    if (!['from', 'to', ...DIMENSIONS].includes(k)) throw new QueryError('unknown query scope field: ' + k);
    if (DIMENSIONS.includes(k)) {
      if (!nonempty(input[k]) || input[k].length > 256) throw new QueryError('scope ' + k + ' must be a nonempty string of at most 256 characters');
      s[k] = input[k];
    }
  }
  if (input.from != null || input.to != null) {
    s.from = time(input.from); s.to = time(input.to);
    if (!Number.isFinite(s.from) || !Number.isFinite(s.to) || s.from >= s.to || s.to - s.from > 400 * 86400)
      throw new QueryError('scope requires an ordered UTC/offset date range (maximum 400 days)');
  }
  return Object.keys(s).length ? s : null;
}

// Event-time metadata only. A future inventory match or ambiguous holder must not
// assign a historical record to a region or service.
const observed = r => r && r.certainty === 'observed' ? r : {};
const direct = (r, ds, k) => {
  if (k === 'region') return ds === 'serving' ? r.infrastructureRegion : r.region;
  if (k === 'servingRegion') return r.servingRegion ?? (ds === 'serving' ? r.region : undefined);
  if (k === 'serviceType') return r.serviceType ?? (ds === 'placement' ? r.class : undefined);
  return r[k];
};
export function filterScope(store, rows, scope, ctx) {
  if (!scope) return rows;
  for (const k of DIMENSIONS) {
    if (!Object.hasOwn(scope, k)) continue;
    const value = scope[k], yes = [], unresolved = [];
    for (const row of rows) {
      const v = direct(row.rec, ctx.dataset, k);
      if (v == null || v === '') unresolved.push(row);
      else if (String(v) === value) yes.push(row);
    }
    let unknown = 0;
    // For region/site use historical node inventory; for a workload use only
    // an observed holder. Never infer a serving region from a GPU region.
    const rel = k === 'region' || k === 'site' ? 'node' : 'holder';
    const canFollow = row => rel === 'node' ? row.rec.node != null || row.rec.gpuUuid != null :
      row.rec.gpu != null || row.rec.gpuUuid != null || row.rec.pci != null;
    const named = [];
    const usesPool = k === 'servingRegion' || k === 'serviceType';
    const pending = unresolved.filter(row => {
      if (usesPool && row.rec.pool != null) { named.push({row, pool:row.rec.pool}); return false; }
      return true;
    });
    const follow = pending.filter(canFollow);
    unknown += pending.length - follow.length;
    const resolved = Follow.apply(store, follow, { relation: rel, as: '_scope' }, ctx);
    for (const row of resolved) {
      const a = observed(row.alias._scope);
      delete row.alias._scope;
      const v = k === 'serviceType' ? a.serviceType ?? a.class : a[k];
      if (usesPool && a.pool != null && (k === 'servingRegion' || a.serviceType == null)) {
        named.push({row,pool:a.pool, fallback:k === 'serviceType' ? a.class : undefined});
      } else if (v == null || v === '') unknown++;
      else if (String(v) === value) yes.push(row);
    }
    if (named.length) {
      const from = named.reduce((n, x) => Math.min(n, x.row.rec.t), Infinity) - 3600;
      const to = named.reduce((n, x) => Math.max(n, x.row.rec.t), -Infinity);
      const byPool = new Map();
      for (const r of store.scan('serving', { from, to })) {
        ctx.tick(1);
        if (!byPool.has(r.pool)) byPool.set(r.pool, []);
        byPool.get(r.pool).push(r);
      }
      for (const {row,pool,fallback} of named) {
        ctx.tick(1);
        const vals = new Set();
        for (const r of byPool.get(pool) || []) {
          ctx.tick(1);
          if (r.t <= row.rec.t && r.t > row.rec.t - 3600) {
            const v = direct(r, 'serving', k);
            if (v != null && v !== '') vals.add(String(v));
          }
        }
        if (!vals.size && fallback) vals.add(String(fallback));
        if (vals.size !== 1) unknown++;
        else if (vals.has(value)) yes.push(row);
      }
    }
    if (unknown && unknown === rows.length) throw new QueryError('Scope ' + k + ': no record has a verified label for this selection; cannot answer from this data.');
    if (unknown) ctx.warnings.push('Scope ' + k + ': ' + unknown + ' record(s) with missing or unverified labels excluded; these are unknown, not zero.');
    const matched = new Set(yes.map(row => row.rec));
    rows = rows.filter(row => matched.has(row.rec));
  }
  return rows;
}

// A small, bounded selector catalog, sourced only from records the caller can
// read. Never use the catalog to authorize anything or to guess missing labels.
export function scopeChoices(store, scope) {
  const values = Object.fromEntries(DIMENSIONS.map(k => [k, new Set()]));
  const end = Date.now() + 3000;
  let sampled = 0, truncated = false;
  for (const ds of ['serving', 'inventory', 'placement', 'request', 'span', 'device']) {
    const scan = scope && scope.from != null ? { from: scope.from - 1e-6, to: scope.to } : {};
    let n = 0;
    for (const r of store.scan(ds, scan)) {
      if (++n > 10000 || Date.now() > end) { truncated = true; break; }
      if (scope && scope.to != null && r.t >= scope.to) continue;
      sampled++;
      for (const k of DIMENSIONS) {
        const v = direct(r, ds, k);
        if (nonempty(v)) {
          if (values[k].size < 500) values[k].add(v); else if (!values[k].has(v)) truncated = true;
        }
      }
    }
    if (Date.now() > end) { truncated = true; break; }
  }
  return { values: Object.fromEntries(DIMENSIONS.map(k => [k, [...values[k]].sort()])), sampled, truncated };
}
