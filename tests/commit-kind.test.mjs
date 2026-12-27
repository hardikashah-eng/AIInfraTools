// scripts/commit-kind.mjs: whether a commit is a bug fix, from several signals, with an optional Kev decision model.
// Kev is never contacted here: a fake fetch stands in for the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { FORGE_KEYWORD, KEV_KINDS, classify, decide, kevState, labelWithKev, readKevAnswer, readLabels, writeLabels } from '../scripts/commit-kind.mjs';
import { changelogFixes, check, main, pullRequests } from '../scripts/check-risk-profile.mjs';

const fix = s => classify({ subject: s });

test('the author\'s own label decides: conventional types and leading verbs', () => {
  for (const s of ['fix(gpu-health): refuse a 0 entry', 'fix: util', 'Fix harness-ledger cutting an id short', 'Fixes #12', 'hotfix: drain loop', 'Revert "add a tool"'])
    assert.equal(fix(s).bug, true, s);
  assert.equal(fix('fix(a): b').confidence, 'high');
  assert.equal(fix('Revert "add a tool"').kind, 'revert');
  for (const s of ['docs: fix a typo', 'docs(changelog): move the trajectory error fix entry', 'test: fix the flaky fixture', 'feat: add a fix-up command', 'chore: fix lint'])
    assert.equal(fix(s).bug, false, s);
  assert.equal(fix('docs: fix a typo').kind, 'docs');
});

test('the word fix counts only when it is about a bug', () => {
  assert.equal(fix('Validate every tool; fix what real data broke').bug, true);
  assert.equal(fix('Validate every tool; fix what real data broke').confidence, 'medium');
  for (const s of ['Tighten guards and fixed-length benchmark metrics', 'hybrid-tracing: fix-skew reads --flag=value', 'a fixed-size buffer for traces', "serving records carry vLLM's own prefix-cache share"]) {
    assert.equal(fix(s).bug, false, s);
  }
  assert.ok(FORGE_KEYWORD.test('Tighten guards and fixed-length benchmark metrics'), "Forge's keyword does count it");
  assert.match(fix('Tighten guards and fixed-length benchmark metrics').evidence.map(e => e.signal).join(), /fixed-length" is not about a bug/);
});

test('weak signals alone are not enough; releases are never fixes', () => {
  assert.equal(fix('gpu-health: a regression in the scrape loop').bug, false, 'a bug word alone is low');
  assert.equal(fix('gpu-health: a regression in the scrape loop').confidence, 'low');
  assert.equal(classify({ subject: 'Product roadmap for H1', pr: { title: 'Fix trying it from npm', branch: 'fix-npm' } }).bug, false, 'a docs commit inside a fix PR');
  assert.equal(classify({ subject: 'Release 0.5.1', files: ['CHANGELOG.md', 'package.json'], changelogFixed: true }).bug, false);
  assert.equal(classify({ subject: 'Release 0.5.1', changelogFixed: true }).kind, 'release');
  assert.equal(fix('0.8.2').bug, false);
});

test('a CHANGELOG "Fixed" entry marks the commit that also changes code', () => {
  const withCode = classify({ subject: 'gpu-health: a 0 entry is refused', files: ['CHANGELOG.md', 'gpu-health/src/config.mjs'], changelogFixed: true });
  assert.deepEqual([withCode.bug, withCode.confidence, withCode.kind], [true, 'high', 'fix']);
  const docsOnly = classify({ subject: 'CHANGELOG: inputs past 125,000 items no longer crash', files: ['CHANGELOG.md'], changelogFixed: true });
  assert.equal(docsOnly.bug, false, 'it records a fix made elsewhere');
  assert.equal(classify({ subject: 'README: fix the install command', files: ['README.md'] }).bug, false, 'a docs-only commit changes no behaviour');
  assert.equal(classify({ subject: 'README: fix the install command' }).bug, true, 'without the file list, the word decides');
  assert.equal(classify({ subject: 'docs(changelog): move it', files: ['CHANGELOG.md', 'x.mjs'], changelogFixed: true }).bug, false, 'docs: still decides');
});

// ---- git: pull requests and CHANGELOG entries ------------------------------------------------------------------------
const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-kind-'));
  let day = 0;
  const git = (args, env = {}) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', dir, ...args], { encoding: 'utf8', env: { ...ENV, ...env } });
  const when = () => { const d = new Date(Date.UTC(2026, 10, 1 + day++)).toISOString(); return { GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d }; };
  const commit = (subject, files) => {
    for (const [f, body] of Object.entries(files)) { fs.mkdirSync(path.join(dir, path.dirname(f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), body); }
    git(['add', '-A']); git(['commit', '-q', '-m', subject], when());
    return git(['rev-parse', 'HEAD']).trim();
  };
  git(['init', '-q', '-b', 'main']);
  return { dir, git, commit, when };
}

function history() {
  const r = repo();
  r.commit('add the tool', { 'CHANGELOG.md': '# Changelog\n\n## Unreleased\n', 'tool/src/a.mjs': 'export const a = 1;\n' });
  r.git(['checkout', '-q', '-b', 'claude/zone-utc']);
  const code = r.commit('tool: a time with no zone is UTC', { 'tool/src/a.mjs': 'export const a = 2;\n', 'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n### Fixed: a time with no zone is UTC\n' });
  const tests = r.commit('tool: test the zone', { 'tool/tests/a.test.mjs': '// a\n' });
  r.git(['checkout', '-q', 'main']);
  r.git(['merge', '-q', '--no-ff', 'claude/zone-utc', '-m', 'Merge pull request #7 from owner/claude/zone-utc', '-m', 'tool: read a time with no zone as UTC'], r.when());
  const moved = r.commit('Release 0.1.0', { 'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n## 0.1.0\n\n### Fixed: a time with no zone is UTC\n', 'package.json': '{"version":"0.1.0"}\n' });
  const docsOnly = r.commit('CHANGELOG: note the crash fix', { 'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n### Fixed: no crash past 125,000 items\n\n## 0.1.0\n\n### Fixed: a time with no zone is UTC\n' });
  const later = r.commit('tool: a NaN is no value, not 0', { 'tool/src/a.mjs': 'export const a = 3;\n', 'CHANGELOG.md': '# Changelog\n\n## Unreleased\n\n### Fixed: a NaN is no value\n\n### Fixed: no crash past 125,000 items\n\n## 0.1.0\n\n### Fixed: a time with no zone is UTC\n' });
  return { ...r, code, tests, moved, docsOnly, later };
}

test('pull requests are found from GitHub merge commits; Fixed headings from CHANGELOG diffs', () => {
  const h = history();
  const prs = pullRequests(h.dir, 'HEAD');
  assert.deepEqual(prs.get(h.code), { number: 7, branch: 'claude/zone-utc', title: 'tool: read a time with no zone as UTC' });
  assert.equal(prs.get(h.tests).number, 7);
  assert.equal(prs.has(h.later), false, 'committed straight to main');
  const fixed = changelogFixes(h.dir, 'HEAD');
  assert.ok(fixed.has(h.code));
  assert.ok(!fixed.has(h.moved), 'a release moves the heading: removed and added the same');
  assert.ok(fixed.has(h.docsOnly), 'the heading is new; classify then sees the commit only changes docs');
  assert.ok(fixed.has(h.later));
});

test('the checker counts these fixes where Forge\'s keyword sees none', () => {
  const h = history();
  const profile = { version: 1, default: 0.2, window_days: 365, rules: [{ path: 'tool/src/**', score: 0.2, reason: '' }] };
  const res = check(profile, { repo: h.dir });
  assert.equal(res.classification.forgeKeyword, 1, 'only "CHANGELOG: note the crash fix" has the word');
  assert.equal(res.classification.thisScript, 2, 'the two code commits that add Fixed entries');
  assert.deepEqual(res.classification.onlyThisScript.map(c => c.subject).sort(), ['tool: a NaN is no value, not 0', 'tool: a time with no zone is UTC']);
  assert.deepEqual(res.classification.onlyForgeKeyword.map(c => c.subject), ['CHANGELOG: note the crash fix']);
  assert.equal(res.findings.find(f => f.rule === 'bug-fix-rule').severity, 'info');
  const forge = check(profile, { repo: h.dir, bugRule: 'forge' });
  assert.equal(forge.classification.thisScript, 1);
  assert.equal(forge.findings.some(f => f.rule === 'bug-fix-rule'), false);
  assert.throws(() => check(profile, { repo: h.dir, bugRule: 'kev' }), /--bug-rule takes rules or forge/);
});

// ---- Kev, optional ----------------------------------------------------------------------------------------------------
test('Kev answers are read in the shapes its README allows', () => {
  assert.deepEqual(readKevAnswer({ answers: [{ type: 'choice', choice: 'fix', confidence: 0.9, probabilities: { fix: 0.9, feature: 0.1 } }] }), { kind: 'fix', pFix: 0.9 });
  assert.deepEqual(readKevAnswer({ answers: [{ choice: 'docs', probabilities: [['fix', 0.2], ['docs', 0.8]] }] }), { kind: 'docs', pFix: 0.2 });
  assert.deepEqual(readKevAnswer({ answers: [{ choice: 'test', probabilities: [{ option: 'fix', probability: 0.05 }, { option: 'test', probability: 0.95 }] }] }), { kind: 'test', pFix: 0.05 });
  assert.deepEqual(readKevAnswer({ answers: [{ choice: 'fix', confidence: 0.7 }] }), { kind: 'fix', pFix: 0.7 });
  assert.throws(() => readKevAnswer({ answers: [] }), /no answer/);
  assert.throws(() => readKevAnswer({ answers: [{ choice: 'fix', probabilities: { fix: 3 } }] }), /no usable/);
});

test('Kev is asked only about commits the cache lacks for that model, with what it needs and no file contents', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    const fixy = /fix|not 0/.test(JSON.parse(init.body).state);
    return { ok: true, json: async () => ({ answers: [{ type: 'choice', choice: fixy ? 'fix' : 'feature', probabilities: { fix: fixy ? 0.8 : 0.1 } }] }) };
  };
  const commits = [
    { sha: 'a'.repeat(40), subject: 'tool: a NaN is no value, not 0', body: 'Before, NaN read as 0.', files: ['tool/src/a.mjs'], pr: { title: 'tool: NaN' } },
    { sha: 'b'.repeat(40), subject: 'tool: add a chart', files: ['tool/src/b.mjs'] },
  ];
  const cache = new Map([['b'.repeat(40), { sha: 'b'.repeat(40), model: 'kev-latest', kind: 'feature', pFix: 0.02 }]]);
  const run = await labelWithKev(commits, { url: 'http://kev.local:8009/', apiKey: 'k', cache, fetchImpl: fakeFetch });
  assert.equal(run.asked, 1, 'the cached commit is not asked again');
  assert.equal(calls[0].url, 'http://kev.local:8009/v1/systemone');
  assert.equal(calls[0].init.headers.authorization, 'Bearer k');
  assert.equal(calls[0].body.model, 'kev-latest');
  assert.deepEqual(Object.keys(calls[0].body.questions[0].criteria), Object.keys(KEV_KINDS));
  assert.equal(calls[0].body.questions[0].type, 'choice');
  assert.match(calls[0].body.state, /Commit subject: tool: a NaN is no value, not 0\nCommit message:\nBefore, NaN read as 0\.\nPull request: tool: NaN\nFiles changed \(1\): tool\/src\/a\.mjs/);
  assert.equal(run.labels.get('a'.repeat(40)).pFix, 0.8);
  assert.equal(cache.get('a'.repeat(40)).kind, 'fix', 'new labels go into the cache');
  // another model: asked again
  const again = await labelWithKev(commits, { url: 'http://kev.local:8009', model: 'kev-4b', cache, fetchImpl: fakeFetch });
  assert.equal(again.asked, 2);
  // a server that fails: counted, not thrown
  const errors = [];
  const down = await labelWithKev(commits.slice(0, 1), { url: 'http://kev.local', model: 'x', fetchImpl: async () => ({ ok: false, status: 503 }), onError: (c, e) => errors.push(e.message) });
  assert.deepEqual([down.failed, down.labels.size, errors[0]], [1, 0, 'HTTP 503']);
  await assert.rejects(() => labelWithKev(commits, {}), /no Kev server URL/);
  assert.doesNotMatch(kevState({ subject: 's', files: Array.from({ length: 50 }, (_, i) => `f${i}.mjs`) }), /f45\.mjs/, 'at most 40 file names');
});

test('a high rule signal outranks Kev; otherwise Kev decides', () => {
  assert.deepEqual(decide(fix('fix(a): b'), { pFix: 0.1 }), { bug: true, by: 'rules' });
  assert.deepEqual(decide(fix('Validate every tool; fix what real data broke'), { pFix: 0.2 }), { bug: false, by: 'kev' });
  assert.deepEqual(decide(fix('tool: a NaN is no value, not 0'), { pFix: 0.9 }), { bug: true, by: 'kev' });
  assert.deepEqual(decide(fix('tool: a NaN is no value, not 0'), null), { bug: false, by: 'rules' });
});

test('labels round-trip through JSON lines; a torn line is skipped', () => {
  const m = new Map([['b', { sha: 'b', model: 'm', kind: 'fix', pFix: 0.9 }], ['a', { sha: 'a', model: 'm', kind: 'docs', pFix: 0.1 }]]);
  const text = writeLabels(m);
  assert.equal(text.split('\n')[0], JSON.stringify(m.get('a')), 'sorted by sha');
  assert.deepEqual(readLabels(text + '{"sha":"c","pF'), m);
});

test('the command line: Kev labels once, then works offline from the labels file', async () => {
  const h = history();
  fs.mkdirSync(path.join(h.dir, '.forge'));
  fs.writeFileSync(path.join(h.dir, '.forge', 'risk-profile.proposed.yaml'), 'version: 1\ndefault: 0.2\nwindow_days: 365\nrules:\n- path: tool/src/**\n  score: 0.2\n');
  const labelsFile = path.join(h.dir, 'labels.jsonl');
  let asked = 0;
  const fakeFetch = async (url, init) => { asked++; const s = JSON.parse(init.body).state; return { ok: true, json: async () => ({ answers: [{ choice: /not 0|no zone|crash/.test(s) ? 'fix' : 'feature', probabilities: { fix: /not 0|no zone|crash/.test(s) ? 0.9 : 0.05 } }] }) }; };
  const logs = [];
  const first = JSON.parse((await main(['--repo', h.dir, '--kev', 'http://kev.local:8009', '--labels', labelsFile, '--json'], { fetchImpl: fakeFetch, log: m => logs.push(m) })).out);
  assert.equal(first.classification.kev.labelled, first.classification.kev.of);
  assert.match(logs[0], /asked about \d+ commits, 0 failed/);
  assert.ok(fs.readFileSync(labelsFile, 'utf8').trim().split('\n').length >= 5);
  const n = asked;
  const offline = JSON.parse((await main(['--repo', h.dir, '--labels', labelsFile, '--json'], { fetchImpl: () => { throw new Error('no network'); } })).out);
  assert.equal(asked, n, 'no request without --kev');
  assert.equal(offline.classification.kev.labelled, first.classification.kev.labelled);
  // where no rule signal is strong ("add the tool", "tool: test the zone"), Kev decides
  assert.ok(offline.classification.kev.decided >= 1);
  // a server that answers nothing is a usage error, and nothing is written
  fs.rmSync(labelsFile);
  await assert.rejects(() => main(['--repo', h.dir, '--kev', 'http://kev.local', '--labels', labelsFile], { fetchImpl: async () => ({ ok: false, status: 500 }) }), /answered none of/);
  assert.equal(fs.existsSync(labelsFile), false);
  await assert.rejects(() => main(['--repo', h.dir, '--kev', 'kev.local']), /--kev takes the server's http\(s\) URL/);
  await assert.rejects(() => main(['--repo', h.dir, '--labels', labelsFile]), /no labels at/);
  await assert.rejects(() => main(['--repo', h.dir, '--labels', labelsFile, '--bug-rule', 'forge']), /need --bug-rule rules/);
  await assert.rejects(() => main(['--repo', h.dir, '--bug-rule', 'keyword']), /--bug-rule takes rules or forge/);
  assert.match((await main(['--help'])).out, /KEV_API_KEY/);
});
