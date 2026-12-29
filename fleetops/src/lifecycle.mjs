// Records with a beginning and an end, in a store that only appends.
//
// A pod's placement is written when it starts, before anyone knows when it will end. Its end is written as a second
// record with the same t (its start), so both are in the same day, and reads return one of them: the store's scan()
// passes these kinds through latest(). Nothing already written is changed, and every reader keeps the rule it has
// today: `end` absent means still running. Records from other sources (Philly, sacct, a demo) pass through untouched.
export const LIFECYCLE = new Set(['placement', 'queue']);
const SOURCES = new Set(['kubernetes', 'dra']);

// Which pod (and claim) a record is about, without its site: what the watcher and the hub both call it.
export const podKey = r => [r.source, r.namespace || '', r.pod, r.claim || '', r.t].join('|');
const foldable = r => r.pod != null && SOURCES.has(r.source);

// Closed beats open; an end that was seen beats one that was worked out later (endApprox); then the newest.
const rank = r => (r.end == null ? 0 : r.endApprox ? 1 : 2);
const newer = (a, b) => rank(b) - rank(a) || (b.seen ?? b.t) - (a.seen ?? a.t);

export function latest(rows) {
  const at = new Map(), out = [];
  for (const r of rows) {
    if (!foldable(r)) { out.push(r); continue; }
    const k = `${r.site || ''}|${podKey(r)}`, i = at.get(k);
    if (i === undefined) { at.set(k, out.length); out.push(r); } else if (newer(out[i], r) >= 0) out[i] = r;
  }
  return out;
}
