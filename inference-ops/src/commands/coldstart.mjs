// aiinfra inference coldstart: time for a new replica to serve at each site, and the cheapest way to meet a target.
import { readText, parseYaml, emit, fmt, table, num, need, modelFacts, UsageError } from '../cli.mjs';
import { plan, readSite } from '../coldstart.mjs';

export const meta = {
  name: 'coldstart',
  what: 'scale-up time per site (node, image, weights, load, engine start) and the cheapest way to meet a target',
  usage: `
aiinfra inference coldstart --sites sites.yaml --model llama33-70b [--wprec fp8|bf16|fp4] [--weights-gb N] [--ready-within 120] [--standby 1] [--json]

  --sites         YAML or JSON list of sites: name, kind (onprem|cloud), gpus per replica, gpu_hour, node_ready_s,
                  image_gb, image_cached, registry_gbps, object_store_gbps, peer_gbps, nvme_gbps, pcie_gbps, streaming,
                  init_s, wake_s, storage_per_gb_month (see inference-ops/docs/coldstart.md for defaults)
  --weights-gb    the weights' size in GB, for a model the catalog doesn't have (or a fine-tune with extra heads)
  --ready-within  seconds from "add a replica" to serving (default 120)
  --standby       replicas' worth to keep ready per site (default 1)`,
};

const camel = o => (Array.isArray(o) ? o.map(camel) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), camel(v)])) : o);

export async function run(o) {
  need(o, 'sites');
  const raw = camel(/\.json$/i.test(o.sites) ? JSON.parse(readText(o.sites)) : parseYaml(readText(o.sites)));
  const list = Array.isArray(raw) ? raw : raw && raw.sites;
  if (!Array.isArray(list) || !list.length || list.some(s => !s || !s.name)) throw new UsageError('--sites: a list of sites, each with a name');
  const sites = list.map(s => readSite(s, msg => { throw new UsageError(`--sites: ${msg}`); }));
  const model = o.model && o.model !== true ? o.model : 'llama33-70b';
  const f = modelFacts(model, o.wprec && o.wprec !== true ? { wprec: o.wprec } : {});
  const target = num(o, 'ready-within', 120), standby = num(o, 'standby', 1);
  if (!(target > 0) || !(standby >= 1)) throw new UsageError('--ready-within must be positive and --standby at least 1');
  const weightBytes = o['weights-gb'] !== undefined ? num(o, 'weights-gb') * 1e9 : f.weightBytes;
  if (!(weightBytes > 0)) throw new UsageError('--weights-gb must be positive');
  const r = { model: f.id, wprec: f.wprec, weightBytes, readyWithinS: target, standby, sites: plan({ sites, weightBytes, readyWithinS: target, standby }) };
  const st = x => ['node', 'image', 'weights', 'load', 'init'].map(k => (x.stages[k] ? `${k} ${fmt.s(x.stages[k])}` : null)).filter(Boolean).join(' + ') || 'none';
  emit(o, r, x => [
    `Cold starts: ${o['weights-gb'] !== undefined ? 'a model' : f.name} (${fmt.gb(x.weightBytes)}${o['weights-gb'] !== undefined ? '' : ` of ${x.wprec}`} weights); target ${fmt.s(x.readyWithinS)} to serve; ${x.standby > 1 ? `${x.standby} replicas'` : "one replica's"} worth ready per site`,
    ...x.sites.flatMap(s => [
      '',
      `${s.site} (${s.kind})`,
      table(s.rows, [['option', y => y.option + (s.pick && s.pick.option === y.option ? ' ←' : '')], ['ready in', y => fmt.s(y.readyS), 'r'], ['meets', y => (y.meets ? 'yes' : 'no')], ['standing cost/month', y => fmt.usd(y.costPerMonth), 'r'], ['where the time goes', st]]),
      s.pick ? `  → ${s.pick.option}: ready in ${fmt.s(s.pick.readyS)} for ${fmt.usd(s.pick.costPerMonth)} a month.` + (s.pick.option === 'cold' ? '' : ` A cold start takes ${fmt.s(s.rows.find(y => y.option === 'cold').readyS)}, most of it ${s.coldBottleneck.stage} (${fmt.s(s.coldBottleneck.s)}).`)
        : `  → nothing meets ${fmt.s(x.readyWithinS)}: keep a hot standby, or route the burst elsewhere (aiinfra inference spill).`,
    ]),
  ].join('\n'));
  return 0;
}
