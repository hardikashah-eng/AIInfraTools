// aiinfra inference survive: N+1 across failure domains for a hybrid serving fleet.
import { readText, parseYaml, emit, fmt, table, need } from '../cli.mjs';
import { analyse } from '../survive.mjs';

export const meta = {
  name: 'survive',
  what: 'failure domains: can the fleet carry peak demand with a site, zone or provider down; the cheapest fix',
  bool: ['fail'],
  usage: `
aiinfra inference survive --fleet fleet.yaml [--fail] [--json]

  --fleet   YAML or JSON: models (demand_rps at peak; deployments with site, zone, provider, replicas, rps per replica at
            the SLO, cost_per_hour per replica, kind: api for a provider you can't add replicas to) and extra scenarios
            ({ name, down: [site:X, zone:Y, provider:Z] }); see inference-ops/docs/survive.md
  --fail    exit 3 when any scenario leaves a model short (for CI on the fleet's config)`,
};

export async function run(o) {
  need(o, 'fleet');
  const r = analyse(/\.json$/i.test(o.fleet) ? JSON.parse(readText(o.fleet)) : parseYaml(readText(o.fleet)));
  const short = r.rows.filter(x => !x.ok);
  emit(o, r, x => [
    `Failure domains: ${x.scenarios.length - 1} scenarios × ${x.worst.length} models; ${x.failing ? `${x.failing} leave a model short of its peak` : 'every model carries its peak in every scenario'}`,
    '',
    table(x.worst, [['model', w => w.model], ['peak req/s', w => fmt.n(w.demand, 1), 'r'], ['worst case', w => w.worstScenario], ['left', w => fmt.n(w.capacityLeft, 1), 'r'], ['short', w => (w.shortfall > 0 ? fmt.n(w.shortfall, 1) : ''), 'r']]),
    short.length ? '\nShort:' : null,
    ...short.map(s => `  ${s.scenario}: ${s.model} has ${fmt.n(s.capacity, 1)} of ${fmt.n(s.demand, 1)} req/s (${fmt.pct(s.shortfall / s.demand)} would queue, spill or fail)`),
    x.repair.adds.length ? `\nCheapest fix: ${x.repair.adds.map(a => `+${a.replicas} ${a.model} at ${a.deployment}${x.repair.adds.filter(b => b.model === a.model && b.deployment === a.deployment).length > 1 ? ` (${a.site})` : ''}`).join(', ')}` + (x.addedPerMonth ? ` (${fmt.usd(x.addedPerMonth)} a month)` : '') + '.' : null,
    ...x.repair.unfixable.map(u => `  can't fix ${u.model} for "${u.scenario}": no deployment you can add replicas to survives it; add one in another failure domain.`),
  ].filter(l => l !== null).join('\n'));
  return o.fail && r.failing ? 3 : 0;
}
