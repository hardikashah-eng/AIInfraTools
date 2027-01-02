// `gpu-health dcgm-migrate`: rewrites the DCGM field names that DCGM 4.6.0 and 4.7.0 gave canonical aliases (the
// legacy names in dcgm-canonical.mjs) to the canonical ones, in Grafana dashboards, Prometheus rule files and collector
// lists. Only names whose canonical alias carries the same value are rewritten (CANONICAL[name].same). The two that
// don't (DCGM_FI_DEV_GPU_UTIL, DCGM_FI_DEV_FB_USED_PERCENT) are reported and left alone: rewriting them would change
// what a panel or an alert measures. Text is rewritten in place, token by token, so the file keeps its layout; nothing
// is parsed and re-serialized. Input files are never overwritten: --out writes copies to another directory.
//
// The canonical names exist only in dcgm-exporter 4.6.0 and later. Rewriting a dashboard before the exporter is
// upgraded blanks its panels, so the plan says so and the rewrite is meant to follow the upgrade, not to precede it.
import { CANONICAL } from './dcgm-canonical.mjs';

const TOKEN = /DCGM_FI_[A-Z0-9_]+/g;

// one file's text → { rewrites: [{ from, to, count }], flagged: [{ name, note, count }], text }
export function migrateText(text) {
  const counts = new Map(), flagged = new Map();
  const out = String(text).replace(TOKEN, tok => {
    const c = CANONICAL[tok];
    if (!c) return tok;
    if (!c.same) {
      flagged.set(tok, { name: tok, note: c.note, count: (flagged.get(tok)?.count ?? 0) + 1 });
      return tok;
    }
    counts.set(tok, (counts.get(tok) ?? 0) + 1);
    return c.name;
  });
  const rewrites = [...counts].map(([from, count]) => ({ from, to: CANONICAL[from].name, count })).sort((a, b) => a.from.localeCompare(b.from));
  return { rewrites, flagged: [...flagged.values()].sort((a, b) => a.name.localeCompare(b.name)), text: out };
}

// [{ file, text }] → { files: [{ file, rewrites, flagged, changed, text }], summary }
export function dcgmMigrate({ files = [] } = {}) {
  const out = files.map(f => {
    const m = migrateText(f.text);
    return { file: f.file, rewrites: m.rewrites, flagged: m.flagged, changed: m.rewrites.reduce((n, r) => n + r.count, 0), text: m.text };
  });
  const summary = {
    files: out.length,
    filesChanged: out.filter(f => f.changed > 0).length,
    rewrites: out.reduce((n, f) => n + f.changed, 0),
    flagged: out.reduce((n, f) => n + f.flagged.reduce((m, x) => m + x.count, 0), 0),
    names: new Set(out.flatMap(f => f.rewrites.map(r => r.from))).size,
  };
  return { files: out.map(({ text, ...rest }) => rest), summary, outputs: out.map(f => ({ file: f.file, text: f.text })) };
}

export function dcgmMigrateText(r) {
  const L = [];
  const s = r.summary;
  L.push(`dcgm-migrate: ${s.files} file${s.files === 1 ? '' : 's'}, ${s.rewrites} field name${s.rewrites === 1 ? '' : 's'} to rewrite (${s.names} distinct), ${s.flagged} left alone for review`);
  L.push('Canonical names need dcgm-exporter 4.6.0 or later: rewrite after the exporter upgrade, not before it.');
  for (const f of r.files) {
    if (!f.changed && !f.flagged.length) { L.push(`\n${f.file}: no legacy DCGM field names`); continue; }
    L.push(`\n${f.file}: ${f.changed} to rewrite`);
    for (const x of f.rewrites) L.push(`  ${x.from} → ${x.to}  (${x.count})`);
    for (const x of f.flagged) L.push(`  not rewritten: ${x.name} (${x.count}). ${x.note}`);
  }
  return L.join('\n') + '\n';
}
