// aiinfra inference exit: could each provider be left, on its notice, without the fleet falling short?
import { readText, parseYaml, emit, fmt, table, need, num } from '../cli.mjs';
import { exitReadiness, addLabel } from '../exit.mjs';

export const meta = {
  name: 'exit',
  what: 'provider exit readiness: concentration, shortfall without each provider, the adds that cover it, lead time against notice',
  bool: ['fail'],
  usage: `
aiinfra inference exit --fleet fleet.yaml [--provider NAME] [--notice-days N] [--fail] [--json]

  --fleet        the survive fleet (models, demand_rps, deployments with provider, replicas, rps, cost_per_hour), plus:
                 providers: { NAME: { notice_days } }; lead_time_days on deployments (time to add a replica there);
                 per model, alternatives (deployments it doesn't have yet: provider, rps, cost_per_hour, lead_time_days,
                 region, kind: api) and allowed_regions; see inference-ops/docs/exit.md
  --provider     only this provider
  --notice-days  the notice for providers that set none
  --fail         exit 3 when any provider is not-ready or at-risk`,
};

const MARK = { ready: '✓', 'ready-with-adds': '✓', 'at-risk': '!', 'not-ready': '✗' };

export async function run(o) {
  need(o, 'fleet');
  const fleet = /\.json$/i.test(o.fleet) ? JSON.parse(readText(o.fleet)) : parseYaml(readText(o.fleet));
  const r = exitReadiness(fleet, { only: o.provider && o.provider !== true ? String(o.provider) : null, defaultNoticeDays: num(o, 'notice-days', null) });
  emit(o, r, x => [
    `Provider exit: ${x.counts.providers} providers; ${x.counts.notReady} not ready, ${x.counts.atRisk} at risk, ${x.counts.readyWithAdds} ready with additions, ${x.counts.ready} ready`,
    '',
    table(x.providers, [['provider', p => p.provider], ['verdict', p => `${MARK[p.verdict]} ${p.verdict}`], ['spend share', p => fmt.pct(p.spendShare), 'r'],
      ['notice', p => (p.noticeDays != null ? `${p.noticeDays} d` : '?'), 'r'], ['slowest add', p => (p.maxLeadTimeDays == null ? '?' : p.models.some(m => m.adds.length) ? `${p.maxLeadTimeDays} d` : '–'), 'r'],
      ['adds a month', p => (p.addedPerMonth ? fmt.usd(p.addedPerMonth) : '–'), 'r']]),
    ...x.providers.flatMap(p => [
      `\n${p.provider} (${p.verdict}):`,
      ...p.models.map(m => `  ${m.model}: ${fmt.pct(m.share)} of its capacity; without ${p.provider} ${fmt.n(m.capacityWithout, 1)} of ${fmt.n(m.demand, 1)} req/s` +
        (m.lockedIn ? ' — no other path' : m.adds.length ? `; add ${m.adds.map(a => `${a.alternative ? 'new ' : '+'}${a.replicas > 1 || !a.alternative ? `${a.replicas} × ` : ''}${addLabel(a, m.adds)}${a.leadTimeDays != null ? ` (${a.leadTimeDays} d)` : ' (lead time ?)'}`).join(', ')}` : '')),
      ...p.reasons.map(s => `  ${p.verdict === 'not-ready' ? '✗' : '!'} ${s}`),
      ...p.models.flatMap(m => m.excluded.map(e => `  · ${m.model}: alternative ${e.name} not considered: ${e.why}`)),
    ]),
    '',
    'Concentration (share of each model\'s capacity by provider; HHI 0-10000):',
    table(x.concentration, [['model', c => c.model], ['providers', c => Object.entries(c.shares).sort((a, b) => b[1] - a[1]).map(([p, s]) => `${p} ${fmt.pct(s)}`).join(', ')], ['HHI', c => String(c.hhi), 'r']]),
  ].join('\n'));
  return o.fail && (r.counts.notReady || r.counts.atRisk) ? 3 : 0;
}
