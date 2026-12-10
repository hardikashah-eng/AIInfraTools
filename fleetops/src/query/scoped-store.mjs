// A read-only view of a store that holds only what a token's tenant may see.
//
// The query engine, FOLLOW and the schema's coverage read the store through scan, query, summary and days. For a
// scoped token every record passes `visible(tenant, kind, r)` (src/security.mjs) here, before the engine sees it, so a
// filter, an aggregate, a FOLLOW hop or a coverage count can only ever be built from the tenant's own records. A hop
// to a record the tenant may not see finds nothing: it is "unknown", the same as a hop to a record that isn't there,
// so the answer can't be used to learn that a hidden record exists.
import { visible } from '../security.mjs';
import { KINDS } from '../schema.mjs';

const dayOf = t => new Date(t * 1000).toISOString().slice(0, 10);

export function scopedStore(store, tenant) {
  if (!tenant || tenant === '*') return store;
  let jobMeta = null, summary = null;
  // a job's namespace and owner come from its placements (as the read API does): read once, unscoped, never returned
  const meta = () => {
    if (!jobMeta) {
      jobMeta = new Map();
      try { for (const p of store.scan('placement', {})) jobMeta.set(String(p.job).split('#')[0], { namespace: p.namespace, owner: p.owner }); } catch { /* no placements */ }
    }
    return jobMeta;
  };
  const view = {
    dir: store.dir,
    scoped: true,
    *scan(kind, opts = {}) {
      const { limit, ...rest } = opts, ctx = { jobMeta: meta() };
      let n = 0;
      for (const r of store.scan(kind, rest)) {
        if (!visible(tenant, kind, r, ctx)) continue;
        yield r;
        if (limit && ++n >= limit) return;
      }
    },
    query(kind, opts = {}) {
      const out = [];
      for (const r of view.scan(kind, opts)) out.push(r);
      return opts.sort === false ? out : out.sort((a, b) => a.t - b.t);
    },
    distinct(kind, fields, opts = {}) {
      const seen = new Map();
      for (const r of view.scan(kind, opts)) { const k = fields.map(f => r[f]).join('\u0000'); if (!seen.has(k)) seen.set(k, Object.fromEntries(fields.map(f => [f, r[f] == null ? null : String(r[f])]))); }
      return [...seen.values()];
    },
    // counted from the visible records only, so the schema's coverage never shows another tenant's volume
    summary() {
      if (summary) return summary;
      summary = {};
      for (const kind of Object.keys(KINDS)) {
        if (typeof store.days === 'function' && !store.days(kind).length) continue;
        let n = 0, first = Infinity, last = -Infinity;
        const sources = new Map(), days = new Set();
        for (const r of view.scan(kind)) {
          n++; if (r.t < first) first = r.t; if (r.t > last) last = r.t;
          const s = r.source || '–'; sources.set(s, (sources.get(s) || 0) + 1); days.add(dayOf(r.t));
        }
        if (n) summary[kind] = { records: n, days: days.size, from: first, to: last, sources: Object.fromEntries(sources), dayList: [...days].sort() };
      }
      return summary;
    },
    days(kind) { const s = view.summary()[kind]; return s ? s.dayList : []; },
  };
  return view;
}
