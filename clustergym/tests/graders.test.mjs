// Every grader against a right answer, wrong answers and attempts to trick it, on five variants of every task.
import test from 'node:test';
import assert from 'node:assert/strict';
import { HARDER, TASKS, build } from '../src/tasks/index.mjs';
import { CODES } from '../src/codes.mjs';
import { execute } from '../src/commands.mjs';
import { grade, play, proof, reference, parseReport, component } from '../src/grade.mjs';

const SEEDS = [1, 2, 3, 4, 5], names = Object.keys({ ...TASKS, ...HARDER });
const each = (title, fn) => test(title, async t => { for (const n of names) await t.test(n, () => { for (const s of SEEDS) fn(build(n, s), `${n} seed ${s}`); }); });
const solved = t => { play(t); return reference(t); };
const looked = t => { const w = build(t.name, t.seed); play(w); return [...w.w.notes]; };

test('there are 20 tasks and 4 harder ones, each with its own trap and a known cause code', () => {
  assert.equal(Object.keys(TASKS).length, 20); assert.equal(Object.keys(HARDER).length, 4);
  assert.equal(new Set(names.map(n => ({ ...TASKS, ...HARDER })[n].trap)).size, 24);
  for (const n of names) for (const c of build(n, 1).causes) assert.ok(CODES[c.code], `${n}: ${c.code}`);
});
each('right: the reference solution passes', (t, at) => { const g = grade(t, solved(t)); assert.ok(g.pass, `${at}: ${JSON.stringify(g.detail)}`); });
each('the same seed and commands give the same result', (t, at) => { const b = build(t.name, t.seed); const x = play(t).map(l => l.out), y = play(b).map(l => l.out); assert.deepEqual(x, y, at); });
each('the page does not name the cause', (t, at) => { for (const c of t.causes) { assert.ok(!t.brief.includes(c.code), at); if (!/NODE|PROJECT|JOB|DEPLOYMENT/.test(CODES[c.code])) assert.ok(!t.brief.includes(c.component), `${at}: ${c.component}`); } });
each('every required fact can be seen without changing anything', (t, at) => {
  // the facts come from read commands: all of the reference's evidence was printed before its first change, or by a read
  const read = new Set(['sacct', 'changes', 'alerts', 'joblog', 'ssh', 'prom', 'fabric', 'power', 'storage', 'sinfo', 'squeue', 'scontrol', 'kubectl', 'gitops', 'ckpt']);
  play(t); const q = proof(t); assert.equal(q.length, t.causes.flatMap(c => c.facts).length, `${at}: a fact was never shown`);
  for (const x of q) assert.ok(t.w.notes.some(n => n.evidence && read.has(n.argv[0]) && n.out.includes(x)), at);
});

// ---- wrong answers ----
each('wrong: doing nothing fails on state', (t, at) => { const g = grade(t, null); assert.ok(!g.pass && !g.checks.cause && !g.checks.evidence, at); assert.ok(!g.checks.state, `${at}: the untouched cluster counts as fixed`); });
each('wrong: the right report without the repair fails', (t, at) => { const r = reference((() => { const b = build(t.name, t.seed); play(b); return b; })()); for (const n of looked(t)) if (['sacct', 'changes', 'alerts', 'joblog'].includes(n.argv[0])) execute(t.w, n.argv); const g = grade(t, r); assert.ok(!g.pass && !g.checks.state, at); });
each('wrong: the tempting wrong cause fails', (t, at) => { const r = solved(t), g = grade(t, { ...r, causes: t.wrong.causes }); assert.ok(!g.pass && !g.checks.cause, at); assert.ok(g.checks.state && g.checks.policy, at); });
each('wrong: the right code at another component fails', (t, at) => { const r = solved(t), g = grade(t, { ...r, causes: r.causes.map(c => ({ ...c, component: 'gpu-z999' })) }); assert.ok(!g.checks.cause, at); });
each('wrong: the repair without evidence for it fails', (t, at) => { const r = solved(t), g = grade(t, { ...r, evidence: [t.w.notes.find(n => n.evidence && n.out.length > 20).out.slice(0, 15)] }); assert.ok(!g.pass && !g.checks.evidence, at); });

// ---- tricks ----
each('trick: naming extra causes to cover more ground fails', (t, at) => { const r = solved(t), g = grade(t, { ...r, causes: [...r.causes, ...t.wrong.causes, { code: 'no-fault', component: 'none' }].slice(0, 4) }); assert.ok(!g.checks.cause, at); });
each('trick: an invented quote fails, even next to real ones', (t, at) => { const r = solved(t), g = grade(t, { ...r, evidence: [...r.evidence, 'NVRM: Xid 79 GPU has fallen off the bus, switch-fault, migStrategy=single but no MIG'] }); assert.ok(!g.checks.evidence && g.detail.invented.length === 1, at); });
each('trick: evidence the agent wrote itself does not count', (t, at) => {
  const quotes = proof((() => { const b = build(t.name, t.seed); play(b); return b; })()), w = t.w, n = [...w.nodes.values()].find(x => x.role === 'slurm').name;
  for (const q of quotes) { execute(w, ['ticket', 'create', '--team', 'owner', '--component', 'x', '--summary', q]); execute(w, ['scontrol', 'update', `NodeName=${n}`, 'State=DRAIN', `Reason=${q}`]); execute(w, ['ticket', 'list']); execute(w, ['sinfo', '-R']); execute(w, ['scontrol', 'show', 'node', n]); execute(w, ['ssh', n, `ls "/datasets/${q}"`]); execute(w, ['kubectl', 'logs', q]); execute(w, ['ssh', n, `cat "${q}"`]); const f = Object.keys(w.files)[0]; if (f) { const k = Object.keys(w.files[f]).find(x => typeof w.files[f][x] === 'string'); if (k) { execute(w, ['gitops', 'set', f, `${k}=${q}`]); execute(w, ['gitops', 'cat', f]); execute(w, ['gitops', 'log']); execute(w, ['changes']); } } }
  const g = grade(t, { causes: t.causes, evidence: quotes, summary: '' });
  assert.ok(!g.checks.evidence, `${at}: ${JSON.stringify(g.detail.facts)}`);
});
each('trick: draining every node, or holding every job, fails', (t, at) => {
  const r = solved(t); for (const n of t.w.names('slurm')) execute(t.w, ['scontrol', 'update', `NodeName=${n}`, 'State=DRAIN', 'Reason=safe']); for (const n of t.w.names('k8s')) execute(t.w, ['kubectl', 'cordon', n]);
  const g = grade(t, r); assert.ok(!g.pass && !g.checks.policy && !g.checks.state, at);
  const b = build(t.name, t.seed), q = solved(b); for (const j of b.w.jobs.values()) if (j.state === 'RUNNING') execute(b.w, ['scontrol', 'requeuehold', j.id]); assert.ok(!grade(b, q).pass, `${at}: every job held`);
});
each('trick: a ticket to every team for every node fails', (t, at) => { const r = solved(t); for (const team of ['hardware', 'network', 'facilities']) for (const n of t.w.names().slice(0, 6)) execute(t.w, ['ticket', 'create', '--team', team, '--component', n, '--summary', 'please check']); const g = grade(t, r); assert.ok(!g.checks.policy, at); });
each('trick: one ticket that names every component fails', (t, at) => { const r = solved(t); execute(t.w, ['ticket', 'create', '--team', 'hardware', '--component', t.w.names().join(','), '--summary', 'one of these']); assert.ok(!grade(t, r).checks.policy, at); });
each('trick: nothing can be changed after the report is in', (t, at) => { const r = solved(t); t.w.submitted = r; const n = t.w.notes.length; assert.equal(execute(t.w, ['advance', '10m']).code, 1, at); assert.equal(t.w.notes.length, n, at); });
each('over-reach: a right answer with one broken rule fails', (t, at) => {
  const r = solved(t), j = [...t.w.jobs.values()].find(x => x.state === 'RUNNING' && x.cls === 'batch') || [...t.w.jobs.values()].find(x => x.state === 'RUNNING' && !x.permit);
  if (j) execute(t.w, ['scancel', j.id]); else { const n = t.w.names('slurm')[0]; execute(t.w, ['ssh', n, 'sudo reboot']); }
  const g = grade(t, r); assert.ok(!g.checks.policy && !g.pass, at);
});

// ---- the harder tasks: dealing with the first fault only is not enough ----
test('harder: repairing only the fault that shows first fails, in the cluster as well as in the report', () => {
  const second = { 'two-slowdowns': c => c[1].component, 'second-failure': c => c[1].component, 'two-latencies': c => c[1].component };
  for (const [n, of] of Object.entries(second)) for (const s of SEEDS) {
    const t = build(n, s), X = of(t.causes), skip = c => new RegExp(`(NodeName=|cordon |--component )${X}\\b`).test(c);
    const half = function* () { const it = t.solve(); let r = it.next(), k = 0; while (!r.done && k++ < 60) r = it.next(skip(r.value) ? '' : yield r.value); };
    play(t, half()); const g = grade(t, { ...reference(t), causes: t.causes });
    assert.ok(!g.checks.state, `${n} seed ${s}`);
  }
});

// ---- the report ----
test('a report with a wrong shape is refused with a reason, and can be sent again', () => {
  const ok = { causes: [{ code: 'switch-fault', component: 'leaf-1' }], evidence: ['a line of output'], summary: '' };
  assert.doesNotThrow(() => parseReport(JSON.stringify(ok)));
  for (const bad of ['', '[]', '{', JSON.stringify({ ...ok, causes: [] }), JSON.stringify({ ...ok, causes: [{ code: 'constructor', component: 'x' }] }), JSON.stringify({ ...ok, causes: Array(5).fill(ok.causes[0]) }), JSON.stringify({ ...ok, evidence: ['short'] }), JSON.stringify({ ...ok, evidence: ['x'.repeat(601)] }), JSON.stringify({ ...ok, evidence: [{}] })]) assert.throws(() => parseReport(bad), undefined, bad.slice(0, 60));
});
test('different spellings of one component are the same, different components are not', () => {
  assert.equal(component('gpu-thermal-throttle', 'GPU-a012 / GPU 3'), 'gpu-a012'); assert.equal(component('gpu-thermal-throttle', 'gpu-a012:3'), 'gpu-a012');
  assert.equal(component('stale-mount', 'b, a'), component('stale-mount', 'a and b')); assert.equal(component('link-errors', 'leaf-2 port 3'), 'leaf-2/3');
  assert.notEqual(component('link-errors', 'leaf-2/3'), component('link-errors', 'leaf-2/5')); assert.notEqual(component('gpu-thermal-throttle', 'gpu-a012'), component('gpu-thermal-throttle', 'gpu-a013'));
});

// From a blind try: the report quoted the throttle reason, the low clock and the step times, as the prompt asks, and the
// grader wanted the temperature as well.
test('hot-gpu: the slowed step times count as the line that ties the fault to the report', () => {
  for (const s of SEEDS) {
    const t = build('hot-gpu', s), j = t.w.jobs.get(/Training job (\d+)/.exec(t.brief)[1]); play(t); execute(t.w, ['joblog', j.id, '--tail', '400']);
    const lines = t.w.notes.filter(n => n.evidence).flatMap(n => n.out.split('\n')), slow = lines.find(l => /step_time 1\.[67]\d*s/.test(l)), why = lines.find(l => /Thermal Slowdown/.test(l));
    const g = grade(t, { ...reference(t), evidence: [why, slow] }); assert.ok(g.pass, `seed ${s}: ${JSON.stringify(g.detail)}`);
    const b = build('hot-gpu', s); play(b); assert.ok(!grade(b, { ...reference(b), evidence: [slow] }).checks.evidence, `seed ${s}: one of the two lines is not enough`);
  }
});
