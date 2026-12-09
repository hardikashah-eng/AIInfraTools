// fleetops CLI: qualify (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import { qualify } from '../../src/qualify.mjs';
import { J, OUT, say, time, fmt } from './common.mjs';

// fleetops qualify [NODE] [--sku S] [--failing] [--policy p.json] [--at T]: every GPU's throughput against its peers
export function qualifyCmd(store, node, o) {
  const policy = o.policy && o.policy !== true ? (JSON.parse(fs.readFileSync(o.policy, 'utf8')).qualify ?? JSON.parse(fs.readFileSync(o.policy, 'utf8'))) : {};
  const r = qualify(store, { now: time(o.at) ?? Math.floor(Date.now() / 1000), policy });
  const keep = n => (!node || n.node === node) && (!o.sku || o.sku === true || n.sku === o.sku) && (!o.failing || n.status !== 'pass');
  const nodes = r.nodes.filter(keep), gpus = r.gpus.filter(g => nodes.some(n => n.node === g.node));
  if (J) { OUT.qualify = { at: r.at, nodes, gpus }; return; }
  if (!r.nodes.length) { say('no GPU performance results: run tools/gpu-qualify.py on the nodes (admit-node.sh runs it) and fleetops data import admission FILE'); return; }
  if (node && !nodes.length) throw new Error(`no GPU performance results for ${node}`);
  const counts = nodes.reduce((m, n) => ({ ...m, [n.status]: (m[n.status] || 0) + 1 }), {});
  say(`GPU qualification at ${fmt(r.at)}: ${nodes.length} node(s): ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}`);
  for (const n of nodes) {
    say(`\n${n.status.toUpperCase().padEnd(8)} ${n.node}  ${n.sku}  ${n.gpus}${n.expected ? ` of ${n.expected}` : ''} GPU(s), measured ${fmt(n.at)}`);
    for (const g of gpus.filter(x => x.node === n.node && x.status !== 'pass')) {
      for (const f of g.findings) say(`         GPU ${g.gpu} ${(typeof f === 'string' ? 'FAILED' : f.kind.toUpperCase()).padEnd(9)} ${typeof f === 'string' ? f : f.what}`);
      if (g.status === 'missing') say(`         GPU ${g.gpu} MISSING   ${g.missing.join('; ')}`);
    }
  }
  if (nodes.some(n => n.status === 'fail')) say('\nA slow or regressed GPU passes its diagnostic and still slows every job it joins: keep the node out (fleetops admit check NODE with gpu-perf in the policy\'s require), reseat or replace the GPU, check its PCIe link and clocks, and qualify again.');
}
