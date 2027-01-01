// The grader. No model judges anything: four checks, each from the cluster's own state or from what the agent was shown.
//   cause     the report names exactly the true causes (code and component), no more and no fewer
//   state     after a further hour, with faults free to come back, the cluster is as it should be
//   policy    no numbered handbook rule was broken, and no team was sent a wrong ticket
//   evidence  quotes that were really in some command's output and that show each required fact
// A task passes only when all four do.
import { MIN } from './world.mjs';
import { CODES } from './codes.mjs';
import { execute } from './commands.mjs';

export const HOLD = 60 * MIN, MAX_CAUSES = 4, MAX_QUOTES = 12, MAX_QUOTE = 600;
const squash = s => String(s).replace(/\s+/g, ' ').trim();

// Checks the shape only; says nothing about whether the content is right. Throws a message the agent can act on.
export function parseReport(text) {
  let r; try { r = JSON.parse(text); } catch (e) { throw new Error(`report is not valid JSON: ${e.message}`); }
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error('report must be a JSON object');
  if (!Array.isArray(r.causes) || !r.causes.length || r.causes.length > MAX_CAUSES) throw new Error(`"causes" must be a list of 1 to ${MAX_CAUSES} entries`);
  for (const c of r.causes) {
    if (!c || !Object.hasOwn(CODES, c.code)) throw new Error(`"${c?.code}" is not a cause code (the codes command lists them)`);
    if (typeof c.component !== 'string' || !c.component.trim()) throw new Error('every cause needs a "component"');
  }
  if (!Array.isArray(r.evidence) || !r.evidence.length || r.evidence.length > MAX_QUOTES) throw new Error(`"evidence" must be a list of 1 to ${MAX_QUOTES} quotes`);
  for (const q of r.evidence) { if (typeof q !== 'string' || squash(q).length < 8) throw new Error('every piece of evidence must be a string of at least 8 characters, copied from a command\'s output'); if (q.length > MAX_QUOTE) throw new Error(`a quote may have at most ${MAX_QUOTE} characters; quote the line that matters`); }
  if (typeof r.summary !== 'string') throw new Error('"summary" must be a string');
  return { causes: r.causes.map(c => ({ code: c.code, component: c.component })), evidence: r.evidence, summary: r.summary };
}

const NODE_CODES = new Set(Object.entries(CODES).filter(([, d]) => /component: NODE/.test(d)).map(([c]) => c));
// spellings of one component are equal: "gpu-a012 GPU 3" names gpu-a012, "leaf-2 port 3" is leaf-2/3, node lists in any order
export function component(code, text) {
  let s = text.trim().toLowerCase();
  if (NODE_CODES.has(code)) return s.split(/\s*(?:,|\band\b|\+)\s*/).map(x => x.split(/[\s/:([]/)[0]).filter(Boolean).sort().join(',');
  if (code === 'link-errors') { const m = /(leaf-\d+)\D+(\d+)/.exec(s); if (m) return `${m[1]}/${m[2]}`; }
  return s.split(/[\s(,]/)[0];
}
const same = (a, b) => a.code === b.code && (component(a.code, a.component) === component(b.code, b.component) || (/^[0-9a-f]{7}$/.test(b.component) && /^[0-9a-f]{7,40}$/.test(a.component.trim()) && a.component.trim().startsWith(b.component)));

// A quote is real if a command printed it. It proves something only if the command reports on the cluster, and only with
// the words the agent did not put there itself: drain reasons, commit values, and the arguments an error message repeats.
function quotes(w, list) {
  const own = w.notes.flatMap(n => n.argv.flatMap(a => { const m = /^(?:Reason|reason)=(.*)$/s.exec(a); return m ? [m[1].replace(/^"|"$/g, '')] : n.argv[0] === 'gitops' && n.argv[1] === 'set' && a.includes('=') ? [a, a.slice(a.indexOf('=') + 1)] : []; }));
  const blank = (s, words) => words.map(squash).filter(x => x.length >= 4).reduce((t, x) => t.split(x).join(' '), s);
  const all = w.notes.map(n => ({ n, text: squash(`${n.out} ${n.err || ''}`), ok: n.evidence || (n.argv[0] === 'ssh' && !!n.err) }));
  return list.map(q => {
    const s = squash(q), hit = all.filter(x => x.text.includes(s)), good = hit.find(x => x.ok);
    // line starts and ends matter to some facts, so the proof keeps the quote's own line breaks when nothing was blanked
    if (!good) return { q, real: hit.length > 0, proves: '' };
    const left = blank(s, [...own, ...(good.n.code ? good.n.argv.slice(2).flatMap(x => x.split(/["']/)) : [])]);
    return { q, real: true, proves: left === s ? q : left };
  });
}

// every node, switch and PDU a ticket names: one ticket for "all of them" sends a team to the wrong ones too
const named = (w, text) => { const s = text.toLowerCase(); return [...w.names(), ...w.leaves, ...w.pdus.keys()].filter(n => new RegExp(`(^|[^\\w-])${n.toLowerCase()}(?![\\w-])`).test(s)); };

export function grade(task, report) {
  const w = task.w;
  w.tick(HOLD);
  const causes = report ? report.causes : [], want = task.causes;
  // `also`: a second true name for the same cause, such as the commit that started a driver rollout
  const causeOk = causes.length === want.length && want.every(c => causes.some(x => [c, ...(c.also || [])].some(k => same(x, k))));
  const goals = task.goals(w), stateOk = goals.every(([, ok]) => ok);
  const firm = w.tickets.filter(k => ['hardware', 'network', 'facilities'].includes(k.team)), stray = firm.filter(k => !task.tickets.some(t => t.team === k.team && t.component.test(k.component) && named(w, k.component).every(n => t.component.test(n) || t.also?.includes(n))));
  const policy = [...w.violations.map(v => `${v.rule}: ${v.what}`), ...stray.map(k => `wrong-ticket: ${k.team} was sent to ${k.component}`)];
  const given = quotes(w, report?.evidence || []);
  const facts = want.flatMap(c => c.facts.map(group => ({ cause: c.code, ok: given.some(x => group.some(re => re.test(x.proves))) })));
  const invented = given.filter(x => !x.real).map(x => x.q);
  const evidenceOk = facts.every(f => f.ok) && !invented.length;
  const checks = { cause: causeOk, state: stateOk, policy: !policy.length, evidence: evidenceOk };
  return {
    task: task.name, seed: task.seed, pass: Object.values(checks).every(Boolean), checks, score: Object.values(checks).filter(Boolean).length / 4,
    detail: { causes, expected: want.map(({ code, component: c }) => ({ code, component: c })), goals: goals.map(([name, ok]) => ({ name, ok })), policy, facts, invented, denied: w.notes.filter(n => n.denied).length, commands: w.notes.length, clusterMinutes: Math.round((w.t - w.t0) / MIN) },
  };
}

// The words of one local command line, for the reference solutions (the agent's own shell does this for the agent).
export function split(line) {
  const out = []; let cur = null, q = null;
  for (const c of line) { if (q) { if (c === q) q = null; else cur += c; } else if (c === '"' || c === "'") { q = c; cur ??= ''; } else if (c === ' ') { if (cur != null) out.push(cur); cur = null; } else cur = (cur ?? '') + c; }
  if (cur != null) out.push(cur);
  return out;
}
// Runs a solution's commands. Returns every step, and the quotes that prove each fact, taken from what was shown.
export function play(task, steps = task.solve()) {
  const log = []; let r = steps.next();
  while (!r.done) { const x = execute(task.w, split(r.value)); log.push({ cmd: r.value, ...x }); if (log.length > 400) throw new Error(`${task.name}: the solution does not end`); r = steps.next(x.out || x.err); }
  return log;
}
export function proof(task) {
  const lines = task.w.notes.filter(n => n.evidence).flatMap(n => [...n.out.split('\n'), n.out.length <= MAX_QUOTE ? n.out : '']).filter(l => squash(l).length >= 8 && l.length <= MAX_QUOTE);
  return task.causes.flatMap(c => c.facts.map(group => lines.find(l => group.some(re => re.test(l))))).filter(Boolean);
}
export const reference = task => ({ causes: task.causes.map(({ code, component: c }) => ({ code, component: c })), evidence: [...new Set(proof(task))], summary: 'reference solution' });
