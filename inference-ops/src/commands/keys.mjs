// aiinfra inference keys: who holds the gateway's virtual keys, what they can call, and what caps them.
import { readText, parseYaml, emit, table, need, fmt } from '../cli.mjs';
import { auditKeys, listOf, parseTime } from '../keys.mjs';

export const meta = {
  name: 'keys',
  what: 'gateway access governance (LiteLLM keys and teams): data-class access, budgets, expiry, unused and unowned keys',
  bool: ['fail', 'strict'],
  usage: `
aiinfra inference keys --keys keys.json --policy policy.yaml [--teams teams.json] [--config litellm.yaml] [--now ISO] [--fail] [--strict] [--json]

  --keys     the gateway's keys: curl -H "Authorization: Bearer $LITELLM_MASTER_KEY" \\
             "$LITELLM_URL/key/list?return_full_object=true&size=1000" > keys.json  (LiteLLM lists key hashes, not keys)
  --teams    its teams: curl ... "$LITELLM_URL/team/list" > teams.json (for team model lists and budgets)
  --policy   the policy: classes (groups and the teams cleared to send each) and a keys section (require_budget,
             require_expiry, max_lifetime_days, stale_after_days, require_owner); see inference-ops/docs/keys.md
  --config   the LiteLLM config, to resolve model group aliases and "every model" keys to the groups they reach
  --now      evaluate as of this time (default: now); a date-time with no zone is UTC, like the exports' times
  --fail     exit 3 on any error finding (with --strict, on any warning too)`,
};

const load = f => (/\.json$/i.test(f) ? JSON.parse(readText(f)) : parseYaml(readText(f)));

export async function run(o) {
  need(o, 'keys', 'policy');
  const now = o.now ? parseTime(o.now) : Date.now();
  if (now == null) throw new Error(`--now: not a time: ${o.now}`);
  const r = auditKeys(listOf(load(o.keys), 'keys'), o.teams ? listOf(load(o.teams), 'teams') : [], load(o.policy) || {}, { cfg: o.config ? load(o.config) : null, now });
  emit(o, r, x => [
    `Keys: ${x.active} active of ${x.keys}; ${x.counts.error} errors, ${x.counts.warning} warnings`,
    '',
    table(x.rows, [['key', y => y.key], ['team', y => y.team || '–'], ['models', y => (y.models === 'all' ? 'ALL' : y.models.length > 3 ? `${y.models.slice(0, 3).join(', ')} +${y.models.length - 3}` : y.models.join(', '))], ['budget', y => (y.maxBudget != null ? fmt.usd(y.maxBudget) : y.teamBudget != null ? `team ${fmt.usd(y.teamBudget)}` : 'none')], ['expires', y => (y.expires ? String(y.expires).slice(0, 10) : 'never')], ['state', y => (y.blocked ? 'blocked' : y.expired ? 'expired' : 'active')], ['classes', y => y.classes.join(', ')]]),
    x.findings.length ? '\nTo fix:' : '',
    ...x.findings.map(f => `  ${f.level === 'error' ? '✗' : f.level === 'warning' ? '!' : '·'} ${f.message}. ${f.fix}`),
  ].filter(l => l !== '').join('\n'));
  if (o.fail && (r.counts.error || (o.strict && r.counts.warning))) return 3;
  return 0;
}
