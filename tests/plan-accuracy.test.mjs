// scripts/plan-accuracy.mjs: a PR's plan, committed before its code, against what the PR did. Small repositories built
// here hold each case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { UsageError, analyze, globRegex, main, markdown, readPlan, readScorecard, score, text } from '../scripts/plan-accuracy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-accuracy-'));
  const git = (...args) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: ENV });
  git('init', '-q', '-b', 'main');
  const commit = (subject, files) => {
    for (const [f, body] of Object.entries(files)) {
      const p = path.join(dir, f);
      if (body === null) { fs.rmSync(p); continue; }
      fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body);
    }
    git('add', '-A'); git('commit', '-q', '-m', subject);
    return git('rev-parse', 'HEAD').trim();
  };
  commit('base', { 'tool/src/a.mjs': 'a\n', 'tool/docs/a.md': '# a\n', 'CHANGELOG.md': '# Changelog\n', '.forge/plans/TEMPLATE.yaml': 'areas: [x]\n' });
  git('checkout', '-q', '-b', 'feature');
  return { dir, git, commit };
}

const PLAN = `summary: add b
areas:
  - tool/src/b.mjs
  - tool/tests/
  - tool/docs/b.md
  - CHANGELOG.md
size:
  files: 4
  lines: 20
scores:
  Risk: 10
  Complexity: n/a
`;
const lines = n => Array.from({ length: n }, (_, i) => `l${i}`).join('\n') + '\n';

test('globRegex: ** any depth, * one segment, ? one character, a trailing / everything under it', () => {
  const m = (g, p) => globRegex(g).test(p);
  assert.ok(m('tool/src/**', 'tool/src/a/b.mjs'));
  assert.ok(m('tool/**/x.mjs', 'tool/x.mjs'), '**/ matches no directory too');
  assert.ok(m('tool/**/x.mjs', 'tool/a/b/x.mjs'));
  assert.ok(m('tool/*.mjs', 'tool/a.mjs'));
  assert.ok(!m('tool/*.mjs', 'tool/sub/a.mjs'), '* stays inside one segment');
  assert.ok(m('tool/tests/', 'tool/tests/a.test.mjs'));
  assert.ok(m('./CHANGELOG.md', 'CHANGELOG.md'));
  assert.ok(m('a?.md', 'ab.md') && !m('a?.md', 'a/.md'));
  assert.ok(!m('tool/src/a.mjs', 'tool/src/a.mjs.bak'), 'anchored');
  assert.ok(m('docs/a+b(1).md', 'docs/a+b(1).md'), 'regex characters are literal');
});

test('readPlan: areas required, sizes checked, n/a scores are null', () => {
  const p = readPlan(PLAN);
  assert.deepEqual(p, { summary: 'add b', areas: ['tool/src/b.mjs', 'tool/tests/', 'tool/docs/b.md', 'CHANGELOG.md'], size: { files: 4, lines: 20 }, scores: { Risk: 10, Complexity: null } });
  assert.deepEqual(readPlan('areas:\n  - x\n'), { summary: null, areas: ['x'], size: {}, scores: {} });
  assert.throws(() => readPlan('summary: no areas\n', 'p.yaml'), /p\.yaml: "areas" must list/);
  assert.throws(() => readPlan('areas: []\n'), UsageError);
  assert.throws(() => readPlan('- a\n- b\n'), /expected a mapping/);
  assert.throws(() => readPlan('areas:\n  - x\nsize:\n  files: -1\n'), /size\.files must be 0 or more/);
  assert.deepEqual(readPlan('areas:\n  - x\nsize:\n  files: "7"\n  lines: lots\n').size, { files: 7 }, 'a non-number size is ignored');
});

test('readScorecard: the Markdown table Forge posts, and JSON shapes', () => {
  const md = '## Forge scorecard · ⚠️ REVIEW\n\n| Dimension | Score | Better | Gate | Why |\n|---|---|---|---|---|\n| Risk | 9 | lower | ✅ PASS | partial |\n| Complexity | n/a | lower | ✅ PASS |  |\n| Compliance | n/a | higher | ⚠️ REVIEW | x |\n\n| Signal | Measured |\n|---|---|\n| Other | 5 |\n';
  assert.deepEqual(readScorecard(md), { Risk: 9, Complexity: null, Compliance: null }, 'only the first table');
  assert.deepEqual(readScorecard('{"dimensions":[{"name":"risk","score":12},{"name":"Readability","score":null}]}'), { Risk: 12, Readability: null });
  assert.deepEqual(readScorecard('{"scores":{"Risk":{"score":7},"Scope":{"score":"80"}}}'), { Risk: 7, Scope: 80 });
  assert.deepEqual(readScorecard('no table here'), {});
});

test('score: areas by precision and recall, size by relative error, Forge scores by mean absolute difference', () => {
  const plan = readPlan(PLAN);
  const exact = score(plan, { files: [{ path: 'tool/src/b.mjs', lines: 5 }, { path: 'tool/tests/b.test.mjs', lines: 5 }, { path: 'tool/docs/b.md', lines: 5 }, { path: 'CHANGELOG.md', lines: 5 }] }, { Risk: 10, Complexity: null });
  assert.equal(exact.accuracy, 100);
  assert.equal(exact.grade, 'close');
  assert.equal(exact.parts.scores.compared, 1, 'n/a on either side is not compared');
  // twice the files, one outside the plan, half the planned areas untouched
  const off = score(plan, { files: [{ path: 'tool/src/b.mjs', lines: 30 }, { path: 'tool/src/a.mjs', lines: 30 }, { path: 'CHANGELOG.md', lines: 20 }] }, { Risk: 40 });
  assert.equal(off.parts.areas.precision, 50);
  assert.equal(off.parts.areas.recall, 67);
  assert.deepEqual(off.parts.areas.outside, ['tool/src/a.mjs']);
  assert.deepEqual(off.parts.areas.untouched, ['tool/tests/', 'tool/docs/b.md']);
  assert.equal(off.parts.size.accuracy, 50, 'files 3 vs 4 (25% off) and lines 80 vs 20 (75% off)');
  assert.equal(off.parts.scores.accuracy, 70);
  assert.equal(off.accuracy, Math.round(0.5 * off.parts.areas.accuracy + 0.25 * 50 + 0.25 * 70));
  assert.equal(off.accuracy, 59);
  assert.equal(off.grade, 'off', 'areas F1 57, size 50, scores 70 → 59, under the 60 for fair');
  // nothing to compare in a part: it drops out and the rest are renormalised
  const noScores = score(readPlan('areas:\n  - x/\n'), { files: [{ path: 'x/a', lines: 1 }] });
  assert.equal(noScores.parts.size.accuracy, null);
  assert.equal(noScores.parts.scores.note, 'the plan gives no Forge scores');
  assert.equal(noScores.accuracy, 100);
  assert.equal(score(plan, { files: [] }).parts.scores.note, 'no scorecard given');
  assert.equal(score(plan, { files: [] }, { Scope: 3 }).parts.scores.note, 'Forge measured none of the planned dimensions');
  // a far-off plan grades off; scores never go below 0
  const far = score(readPlan('areas:\n  - a/\nsize:\n  files: 1\nscores:\n  Risk: 0\n'), { files: Array.from({ length: 20 }, (_, i) => ({ path: `b/${i}`, lines: 1 })) }, { Risk: 100 });
  assert.equal(far.parts.scores.accuracy, 0);
  assert.equal(far.grade, 'off');
});

test('analyze: the plan committed first is the estimate; the diff and the plan file are kept apart', () => {
  const r = makeRepo();
  r.commit('plan', { '.forge/plans/feature.yaml': PLAN });
  const code = r.commit('add b', { 'tool/src/b.mjs': lines(4), 'tool/tests/b.test.mjs': lines(4), 'tool/docs/b.md': lines(4), 'CHANGELOG.md': '# Changelog\n' + lines(7) });
  const a = analyze({ repo: r.dir, base: 'main', head: 'HEAD', scorecard: { Risk: 12 } });
  assert.equal(a.status, 'scored');
  assert.equal(a.plan, '.forge/plans/feature.yaml');
  assert.equal(a.firstCodeCommit, code.slice(0, 12));
  assert.equal(a.late, false);
  assert.equal(a.trusted, true);
  assert.deepEqual(a.revisions, []);
  assert.equal(a.parts.areas.files, 4, 'the plan file is not part of the change');
  assert.deepEqual(a.parts.size.actual, { files: 4, lines: 19 });
  assert.equal(a.parts.areas.accuracy, 100);
  assert.equal(a.parts.scores.accuracy, 98);
  const md = markdown(a);
  assert.match(md, /^## Planning accuracy · \d+\/100 \(close\)/);
  assert.match(md, /as committed before the first code commit/);
  assert.match(md, /> add b/);
  assert.doesNotMatch(md, /Outside the plan/);
  assert.match(text(a), /areas {2}100 {2}precision 100% {2}recall 100%/);
});

test('analyze: a plan edited after coding started keeps the first estimate and lists the edit', () => {
  const r = makeRepo();
  r.commit('plan', { '.forge/plans/feature.yaml': PLAN });
  r.commit('code', { 'tool/src/b.mjs': lines(3), 'tool/src/a.mjs': lines(50) });
  const edit = r.commit('widen the plan', { '.forge/plans/feature.yaml': PLAN.replace('  - CHANGELOG.md', '  - CHANGELOG.md\n  - tool/src/a.mjs') });
  const a = analyze({ repo: r.dir, base: 'main' });
  assert.deepEqual(a.revisions, [edit.slice(0, 12)]);
  assert.deepEqual(a.parts.areas.outside, ['tool/src/a.mjs'], 'scored against the version from before coding');
  assert.equal(a.trusted, true);
  assert.match(markdown(a), /edited after coding started .*The score uses the version from before/);
  assert.match(markdown(a), /\*\*Outside the plan \(1\):\*\* `tool\/src\/a\.mjs`/);
  assert.match(markdown(a), /\*\*Planned but untouched \(3\):\*\*/);
});

test('analyze: a plan added after code is late and not trusted; edits before code are the estimate', () => {
  const r = makeRepo();
  r.commit('code first', { 'tool/src/b.mjs': lines(3) });
  r.commit('plan after', { '.forge/plans/feature.yaml': PLAN });
  const a = analyze({ repo: r.dir, base: 'main' });
  assert.equal(a.late, true);
  assert.equal(a.trusted, false);
  assert.match(markdown(a), /⚠️ The plan .* was added after the first code commit/);
  assert.match(text(a), /LATE: added after code/);

  const b = makeRepo();
  b.commit('plan', { '.forge/plans/feature.yaml': PLAN });
  const refined = b.commit('refine the plan before coding', { '.forge/plans/feature.yaml': PLAN.replace('lines: 20', 'lines: 3') });
  b.commit('code', { 'tool/src/b.mjs': lines(3) });
  const c = analyze({ repo: b.dir, base: 'main' });
  assert.equal(c.estimateAt, refined.slice(0, 12));
  assert.deepEqual(c.revisions, []);
  assert.deepEqual(c.parts.size.estimate, { files: 4, lines: 3 });
});

test('analyze: no plan, several plans, the template, merges from main, renames and deletes', () => {
  const r = makeRepo();
  r.commit('code', { 'tool/src/b.mjs': lines(2) });
  assert.equal(analyze({ repo: r.dir, base: 'main' }).status, 'no-plan');
  assert.equal(markdown(analyze({ repo: r.dir, base: 'main' })), '', 'nothing to post without a plan');
  assert.match(text(analyze({ repo: r.dir, base: 'main' })), /adds no plan/);
  r.commit('edit the template only', { '.forge/plans/TEMPLATE.yaml': 'areas: [y]\n' });
  assert.equal(analyze({ repo: r.dir, base: 'main' }).status, 'no-plan', 'the template is not a plan');

  const m = makeRepo();
  m.commit('plans', { '.forge/plans/b.yaml': PLAN, '.forge/plans/a.yaml': 'areas:\n  - tool/\n' });
  m.commit('code', { 'tool/src/b.mjs': lines(2), 'tool/docs/a.md': null });
  // main moves on, and is merged into the branch: its files are not the PR's
  m.git('checkout', '-q', 'main');
  m.commit('main moves', { 'other/x.mjs': 'x\n' });
  m.git('checkout', '-q', 'feature');
  m.git('-c', 'commit.gpgsign=false', 'merge', '-q', '--no-edit', 'main');
  const a = analyze({ repo: m.dir, base: 'main' });
  assert.equal(a.plan, '.forge/plans/a.yaml', 'the first by name');
  assert.deepEqual(a.otherPlans, ['.forge/plans/b.yaml']);
  assert.match(markdown(a), /other plan files too, not scored: `\.forge\/plans\/b\.yaml`/);
  assert.deepEqual(a.parts.areas.outside, []);
  assert.deepEqual(a.parts.size.actual, { files: 2, lines: 3 }, 'a deleted file counts its deleted lines; main\'s file is not counted');
  assert.equal(analyze({ repo: m.dir, base: 'main', plan: '.forge/plans/b.yaml' }).plan, '.forge/plans/b.yaml');
  assert.throws(() => analyze({ repo: m.dir, base: 'main', plan: '.forge/plans/none.yaml' }), /no commit between main and HEAD adds or changes it/);
  assert.throws(() => analyze({ repo: m.dir, base: 'no-such-branch' }), UsageError);
});

test('main: output formats, --scorecard, --fail-below and usage errors', () => {
  const r = makeRepo();
  r.commit('plan', { '.forge/plans/feature.yaml': PLAN });
  r.commit('code', { 'tool/src/zzz.mjs': lines(200) });
  const card = path.join(r.dir, '..', `card-${path.basename(r.dir)}.md`);
  fs.writeFileSync(card, '| Dimension | Score |\n|---|---|\n| Risk | 30 |\n');
  let out = '';
  const run = (...a) => { out = ''; return main(['--repo', r.dir, '--base', 'main', ...a], s => { out += s; }); };
  assert.equal(run('--json', '--scorecard', card), 0);
  const j = JSON.parse(out);
  assert.equal(j.parts.scores.dimensions[0].actual, 30);
  assert.equal(j.grade, 'off');
  assert.equal(run('--markdown'), 0);
  assert.match(out, /## Planning accuracy/);
  assert.equal(run(), 0);
  assert.match(out, /^plan-accuracy: \d+ \(off\)/);
  assert.equal(run('--fail-below', '50'), 1);
  assert.equal(run('--fail-below', '0'), 0);
  assert.throws(() => run('--fail-below', '101'), /0 to 100/);
  assert.throws(() => run('--nope'), /unknown option --nope/);
  assert.throws(() => run('--base'), /--base needs a value/);
  assert.throws(() => run('--scorecard', '/no/such/file'), /no such file/);
});

test('the CLI: exit 2 on a usage error; the template in this repository is a valid plan', () => {
  const r = spawn(['--base', 'no-such-revision-here', '--repo', ROOT]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /^plan-accuracy: git merge-base/);
  const t = readPlan(fs.readFileSync(path.join(ROOT, '.forge/plans/TEMPLATE.yaml'), 'utf8'), 'TEMPLATE.yaml');
  assert.ok(t.areas.length > 0 && t.size.files > 0 && 'Risk' in t.scores);
});

function spawn(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [path.join(ROOT, 'scripts/plan-accuracy.mjs'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (e) { return { status: e.status, stdout: String(e.stdout), stderr: String(e.stderr) }; }
}
