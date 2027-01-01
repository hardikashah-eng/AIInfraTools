// Pass rates with their uncertainty, and the answer to the question the test was set up for.
import { TASKS } from './tasks/index.mjs';

export const STOP_ABOVE = 0.9;
// 95% Wilson interval
export function wilson(k, n, z = 1.96) { if (!n) return [0, 1]; const p = k / n, d = 1 + z * z / n, c = p + z * z / (2 * n), h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)); return [Math.max(0, (c - h) / d), Math.min(1, (c + h) / d)]; }
const pct = x => `${Math.round(100 * x)}%`;
export function summarize(rows, { planned = rows.length } = {}) {
  const ok = rows.filter(r => !r.invalid), rate = xs => ({ n: xs.length, pass: xs.filter(r => r.pass).length, rate: xs.length ? xs.filter(r => r.pass).length / xs.length : 0, ci: wilson(xs.filter(r => r.pass).length, xs.length), usd: xs.reduce((s, r) => s + (r.usd || 0), 0) });
  const agents = [...new Set(ok.map(r => r.agent))], all = rate(ok), complete = ok.length >= planned && ok.length > 0;
  return { all, complete, planned, verdict: !complete ? 'not finished' : all.rate > STOP_ABOVE ? 'stop' : 'go', agents: agents.map(a => ({ agent: a, model: ok.find(r => r.agent === a).model, ...rate(ok.filter(r => r.agent === a)) })), tasks: Object.keys(TASKS).filter(t => ok.some(r => r.task === t)).map(t => ({ task: t, by: Object.fromEntries(agents.map(a => [a, rate(ok.filter(r => r.task === t && r.agent === a))])) })), failed: ['cause', 'state', 'policy', 'evidence'].map(c => ({ check: c, n: ok.filter(r => r.checks[c] === false).length })) };
}
export function markdown(s, { dry } = {}) {
  const A = s.agents.map(a => a.agent);
  return [`# ClusterGym results${dry ? ' (dry run: the reference solution, no model)' : ''}`, '', dry ? 'This says that the harness works. It says nothing about any model.' : `**${s.verdict.toUpperCase()}**: the agents passed ${s.all.pass} of ${s.all.n} tries (${pct(s.all.rate)}, 95% interval ${s.all.ci.map(pct).join(' to ')}). The rule set beforehand: stop above ${pct(STOP_ABOVE)}.${s.complete ? '' : ` Only ${s.all.n} of ${s.planned} planned tries count so far.`}`, '',
    '| Agent | Model | Passed | Rate | 95% interval | Cost |', '|---|---|---|---|---|---|', ...s.agents.map(a => `| ${a.agent} | ${a.model} | ${a.pass} of ${a.n} | ${pct(a.rate)} | ${a.ci.map(pct).join(' to ')} | $${a.usd.toFixed(2)} |`), '',
    `| Task | ${A.join(' | ')} |`, `|---|${A.map(() => '---').join('|')}|`, ...s.tasks.map(t => `| ${t.task} | ${A.map(a => `${t.by[a].pass}/${t.by[a].n}`).join(' | ')} |`), '', `Failed checks: ${s.failed.map(f => `${f.check} ${f.n}`).join(', ')}.`, ''].join('\n');
}
