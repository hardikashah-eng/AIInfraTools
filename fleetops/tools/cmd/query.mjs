// fleetops CLI: query (see ../fleetops.mjs for the entry point and dispatch)
import * as Catalog from '../../src/query/catalog.mjs';
import { J, OUT, say, fmt } from './common.mjs';

// fleetops query schema [--dataset X]: the datasets, their fields and units, and what this store holds of each
function schemaCmd(store, o) {
  const only = o.dataset && o.dataset !== true ? String(o.dataset) : undefined;
  const cat = Catalog.catalog();
  if (only && !Catalog.isDataset(only)) throw new Error(`no dataset "${only}": one of ${cat.datasets.map(d => d.name).join(', ')}`);
  const cov = Catalog.coverage(store, { dataset: only });
  const datasets = cat.datasets.filter(d => !only || d.name === only).map(d => Object.assign({}, d, { coverage: cov.datasets[d.name] || null }));
  if (J) { OUT.schema = { store: store.dir, datasets, relations: cat.relations, absent: cov.absent }; return; }
  for (const d of datasets) {
    const c = d.coverage;
    if (!only && !c) continue;
    say(`${d.name}: ${d.grain}`);
    say(c ? `  ${c.records} record(s) over ${c.days} day(s), ${fmt(c.from)} → ${fmt(c.to)}; sources ${Object.keys(c.sources).join(', ')}` : '  nothing in this store');
    const fields = new Set([...Object.keys(d.fields), ...Object.keys((c && c.fields) || {})]);
    for (const f of [...fields].sort()) {
      const m = d.fields[f], fill = c && c.fields[f] ? `${Math.round(c.fields[f].fill * 100)}%` : c ? '–' : '';
      const flags = m ? [m.key && 'key', m.percentile && 'percentile', m.counter && 'counter'].filter(Boolean).join(',') : 'uncatalogued';
      if (only || (c && c.fields[f])) say(`  ${f.padEnd(18)} ${(m ? m.type : '').padEnd(7)} ${(m && m.unit ? m.unit : '').padEnd(7)} ${fill.padStart(5)}  ${flags ? `[${flags}] ` : ''}${m ? m.desc : ''}`);
    }
  }
  if (!only) say(`\nNot in this store (not answerable here): ${cov.absent.join(', ') || 'none'}`);
  say(`\nFOLLOW relations: ${Object.entries(cat.relations).map(([k, r]) => `${k} (${r.desc})`).join('; ')}`);
}

export async function queryCmd(store, cmd, rest, o) {
  if (cmd === 'schema') return schemaCmd(store, o);
  throw new Error('fleetops query schema [--dataset X] --store DIR');
}
