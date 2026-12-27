// scripts/check-risk-profile.mjs: checks Forge's proposed risk profile against git history. A small repository built
// here holds every case; the last test runs the real profile against this repository when the clone has its history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BUG_FIX, FORGE_CODE, UsageError, check, groupOf, main, matcher, parseReason } from '../scripts/check-risk-profile.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-profile-'));
  const git = (args, env = {}) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: { ...ENV, ...env } });
  git(['init', '-q', '-b', 'main']);
  let day = 0;
  const commit = (subject, files) => {
    for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); }
    git(['add', '-A']);
    const when = new Date(Date.UTC(2026, 10, 1 + day++)).toISOString();
    git(['commit', '-q', '-m', subject], { GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when });
    return git(['rev-parse', 'HEAD']).trim();
  };
  return { dir, git, commit };
}

// c1 … c9; the profile is proposed at c5
function fixture() {
  const r = makeRepo();
  r.commit('add the engine', {
    'a/src/engine.js': 'export const run = () => 1;\n',
    'a/src/util.mjs': 'export const u = 1;\n',
    'a/tests/engine.test.mjs': "import { run } from '../src/engine.js';\n",
    'c/only.js': 'module.exports = 1;\n',
    'c/tests/only.test.js': "// covers only.js\n",
    'skills/s/SKILL.md': '# skill\n',
    'skills/s/scripts/a/src/engine.js': 'export const run = () => 1;\n',
  });
  r.commit('fix(a): engine edge case', { 'a/src/engine.js': 'export const run = () => 2;\n', 'a/src/util.mjs': 'export const u = 2;\n' });
  r.commit('Tighten guards and fixed-length metrics', { 'c/only.js': 'module.exports = 2;\n' });
  r.commit('fix: util', { 'a/src/util.mjs': 'export const u = 3;\n' });
  const proposed = r.commit('docs for the engine', { 'a/src/engine.js': '// run\nexport const run = () => 2;\n' });
  r.commit('fix(b): hot path', { 'b/src/hot.mjs': 'export const h = 1;\n', 'b/src/main.mjs': "import { h } from './hot.mjs';\n" });
  r.commit('fix(b): hot path again', { 'b/src/hot.mjs': 'export const h = 2;\n' });
  r.commit('fix(a): util again', { 'a/src/util.mjs': 'export const u = 4;\n' });
  r.commit('refactor the hot path', { 'b/src/hot.mjs': 'export const h = 3;\n' });
  const profile = {
    version: 1, default: 0.2, proposed_from: proposed.slice(0, 12), window_days: 365,
    rules: [
      // reproduced: engine.js is a/src's only file Forge reads (util.mjs is .mjs); c1, c2, c5 touch it, c2 is a fix
      { path: 'a/src/**', score: 0.1, reason: '1 files; 1 bug-fix and 3 total commits in the window, 3 in the last 90 days; most-referenced file used by 1 others', confidence: 'low' },
      { path: 'a/src/engine.js', score: 0.5, reason: '1 bug-fix and 3 total commits in the window, 3 in the last 90 days; used by 1 other files', confidence: 'medium' },
      // not reproduced: "fixed-length" counts as a fix the way Forge counts
      { path: 'c/**', score: 0.3, reason: '1 files; 0 bug-fix and 2 total commits in the window, 2 in the last 90 days', confidence: 'high' },
      { path: 'skills/s/**', score: 0.2, reason: '1 files; 0 bug-fix and 1 total commits in the window, 1 in the last 90 days', confidence: 'low' },
      { path: 'skills/s/scripts/a/src/engine.js', score: 0.4, reason: '0 bug-fix and 1 total commits in the window, 1 in the last 90 days', confidence: 'low' },
      { path: 'gone/**', score: 0.3, reason: '', confidence: 'low' },
      { path: 'c/only.js', score: 2, reason: '', confidence: 'low' },
      { score: 0.4 },
    ],
  };
  return { ...r, proposed, profile };
}

const byRule = (res, rule, p) => res.findings.filter(f => f.rule === rule && (p === undefined || f.path === p));

test('parseReason reads directory and file reasons', () => {
  assert.deepEqual(parseReason('15 files; 2 bug-fix and 63 total commits in the window, 63 in the last 90 days; most-referenced\n    file used by 53 others; 14 of 15 files not named by any test'),
    { files: 15, bugFix: 2, total: 63, recent: 63, usedBy: 53, untested: 14, sensitive: false });
  assert.deepEqual(parseReason('1 bug-fix and 9 total commits in the window, 9 in the last 90 days; used by 96 other files; no test names it'),
    { files: undefined, bugFix: 1, total: 9, recent: 9, usedBy: 96, untested: 1, sensitive: false });
  assert.equal(parseReason('1 files; 0 bug-fix and 2 total commits; sensitive name').sensitive, true);
  assert.equal(parseReason(undefined).total, undefined);
});

test('rule paths hold files the way Forge groups them', () => {
  assert.equal(groupOf('fleetscope/src/a/b.js'), 'fleetscope/src');
  assert.equal(groupOf('video/remotion.config.ts'), 'video');
  assert.equal(groupOf('README.md'), '');
  const video = matcher('video/**');
  assert.ok(video('video/remotion.config.ts'));
  assert.ok(!video('video/src/Main.tsx'), 'video/src has its own group');
  assert.ok(matcher('video/src/**')('video/src/deep/Scene.tsx'));
  assert.ok(matcher('a/src/engine.js')('a/src/engine.js'));
  assert.ok(!matcher('a/src/engine.js')('a/src/engine.js.bak'));
  assert.ok(matcher('a/*/x.js')('a/b/x.js'));
});

test('the bug-fix and code rules are the ones Forge counted with', () => {
  for (const s of ['fix(gpu-health): refuse a 0 entry', 'Fix harness-ledger cutting an id short', 'Validate every tool; fix what real data broke', 'Fixes #12', 'fixing the build', 'Tighten guards and fixed-length metrics'])
    assert.ok(BUG_FIX.test(s), s);
  for (const s of ["serving records carry vLLM's own prefix-cache share", 'suffix trees', 'add the engine'])
    assert.ok(!BUG_FIX.test(s), s);
  assert.ok(FORGE_CODE.test('a.js') && FORGE_CODE.test('a.py') && FORGE_CODE.test('a.tsx'));
  assert.ok(!FORGE_CODE.test('a.mjs'), 'Forge does not read .mjs');
});

test('each finding fires where the history says so, and only there', () => {
  const f = fixture();
  const res = check(f.profile, { repo: f.dir });

  // reasons that reproduce stay quiet; the one that does not is named with the count that differs
  assert.equal(byRule(res, 'not-reproduced', 'a/src/**').length, 0);
  assert.equal(byRule(res, 'not-reproduced', 'a/src/engine.js').length, 0);
  assert.match(byRule(res, 'not-reproduced', 'c/**')[0].message, /bugFix 0 in the reason, 1 recomputed/);

  // a missing path, a path that matches nothing, a score out of range
  assert.match(byRule(res, 'bad-score', 'rules[7]')[0].message, /no path/);
  assert.equal(byRule(res, 'no-files', 'gone/**')[0].severity, 'error');
  assert.match(byRule(res, 'bad-score', 'c/only.js')[0].message, /score 2 is not a number from 0 to 1/);

  // generated skill copies: the folder (SKILL.md aside) and the copy, which names its source
  assert.equal(byRule(res, 'generated', 'skills/s/**').length, 1);
  assert.match(byRule(res, 'generated', 'skills/s/scripts/a/src/engine.js')[0].message, /score the source, a\/src\/engine\.js/);

  // a/src: Forge read engine.js (3 file-commits); util.mjs carries 4 more (c1, c2, c4, c8) and 3 bug fixes
  assert.match(byRule(res, 'unseen-code', 'a/src/**')[0].message, /Forge read 1 of its 2 code files \(3 file-commits, 1 bug-fix\); the 1 it does not read .* carry 4 file-commits and 3 bug-fix/);

  // c/** (0.3) above a/src/** (0.1), whose history is riskier on every count; the file rule is not compared with its directory
  assert.match(byRule(res, 'inversion', 'c/**')[0].message, /above a\/src\/\*\* \(0\.1/);
  assert.equal(byRule(res, 'inversion', 'a/src/engine.js').length, 0);

  // b/src: no rule, default 0.2, riskier than c/** (0.3); hot.mjs riskier than the 0.5 engine.js
  assert.match(byRule(res, 'under-scored', 'b/src/**')[0].message, /default 0\.2 applies.*c\/\*\*, scored 0\.3/);
  assert.match(byRule(res, 'under-scored', 'b/src/hot.mjs')[0].message, /2 bug-fix of 3 commits.*a\/src\/engine\.js, scored 0\.5/);
  assert.equal(res.hotFiles[0].path, 'b/src/hot.mjs');

  // c/** claims high confidence on fewer commits than the low-confidence a/src/**
  assert.match(byRule(res, 'confidence', 'c/**')[0].message, /high confidence on 2 file-commits, while a\/src\/\*\* is low on 7/);

  // after c5: c6, c7, c8 are fixes; none touched code scored above the default
  assert.deepEqual(
    { ...res.sinceProposal, byUncovered: undefined },
    { bugFixCommits: 3, inRulesAboveDefault: 0, inRulesAtOrBelowDefault: 1, inUncovered: 2, byUncovered: undefined });
  assert.deepEqual(res.sinceProposal.byUncovered, { 'b/src/**': 2 });
  assert.equal(res.coverage.readByForge, 2, 'engine.js and only.js');

  // findings come worst first
  const order = res.findings.map(x => ({ error: 0, warning: 1, info: 2 })[x.severity]);
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
});

test('a later --at sees the drift; an unknown proposal commit is reported, not thrown', () => {
  const f = fixture();
  const drift = check(f.profile, { repo: f.dir });
  assert.equal(byRule(drift, 'drifted', 'a/src/**').length, 0, 'engine.js has no commit after the proposal');
  const atProposal = check(f.profile, { repo: f.dir, at: f.proposed });
  assert.equal(atProposal.sinceProposal.bugFixCommits, 0);
  const lost = check({ ...f.profile, proposed_from: 'deadbeef0000' }, { repo: f.dir });
  assert.match(byRule(lost, 'not-reproduced')[0].message, /deadbeef0000 is not a commit/);
  assert.equal(lost.sinceProposal, null);
  assert.throws(() => check(f.profile, { repo: f.dir, at: 'no-such-rev' }), UsageError);
  assert.throws(() => check({ version: 1 }, { repo: f.dir }), /no rules/);
});

test('a shallow clone is refused: its history is cut short', () => {
  const f = fixture();
  const shallow = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-profile-shallow-'));
  execFileSync('git', ['clone', '-q', '--depth', '1', `file://${f.dir}`, shallow], { env: ENV });
  assert.throws(() => check(f.profile, { repo: shallow }), /shallow clone.*git fetch --unshallow/);
});

test('the command line: formats, --fail and usage errors', async () => {
  const f = fixture();
  fs.mkdirSync(path.join(f.dir, '.forge'));
  const yaml = [
    'version: 1', 'default: 0.2', `proposed_from: ${f.proposed.slice(0, 12)}`, 'window_days: 365', 'rules:',
    '- path: a/src/**', '  score: 0.1', '  reason: 1 files; 1 bug-fix and 3 total commits in the window, 3 in the last', '    90 days; most-referenced file used by 1 others', '  confidence: low',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(f.dir, '.forge', 'risk-profile.proposed.yaml'), yaml);
  const text = await main(['--repo', f.dir]);
  assert.equal(text.code, 0, 'warnings do not fail without --fail');
  assert.match(text.out, /Forge reads 2 of 5 code files \(40%\)/);
  assert.match(text.out, /b\/src\/\*\* \(no rule\)/);
  assert.equal((await main(['--repo', f.dir, '--fail'])).code, 1);
  const md = (await main(['--repo', f.dir, '--markdown'])).out;
  assert.match(md, /^### Forge risk profile/);
  assert.match(md, /<details><summary>Evidence per rule/);
  const json = JSON.parse((await main(['--repo', f.dir, '--json'])).out);
  assert.equal(json.rules[0].path, 'a/src/**');
  assert.equal(json.rules[0].forgeView.total, 3);
  // a saved risk-profile.yaml wins over the proposal
  fs.writeFileSync(path.join(f.dir, '.forge', 'risk-profile.yaml'), yaml.replace('score: 0.1', 'score: 0.15'));
  assert.equal(JSON.parse((await main(['--repo', f.dir, '--json'])).out).rules[0].score, 0.15);
  await assert.rejects(() => main(['--repo', f.dir, '--nope']), /unknown argument --nope/);
  await assert.rejects(() => main(['--repo', f.dir, '--json', '--markdown']), /exclusive/);
  await assert.rejects(() => main(['--repo', f.dir, '--profile']), /--profile needs a value/);
  await assert.rejects(() => main(['--repo', f.dir, '--profile', path.join(f.dir, 'none.yaml')]), /no profile at/);
});

test('this repository: every reason in the proposed profile reproduces at its commit', async t => {
  const shallow = execFileSync('git', ['-C', ROOT, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim() === 'true';
  const proposed = path.join(ROOT, '.forge', 'risk-profile.proposed.yaml');
  if (shallow || !fs.existsSync(proposed)) { t.skip(shallow ? 'shallow clone: no history to check against' : 'no proposed profile'); return; }
  const res = JSON.parse((await main(['--repo', ROOT, '--profile', proposed, '--json'])).out);
  if (!res.proposedFrom) { t.skip('the proposal commit is not in this clone'); return; }
  assert.deepEqual(byRule(res, 'not-reproduced').map(x => x.path), []);
  assert.equal(res.counts.error, 0);
});
