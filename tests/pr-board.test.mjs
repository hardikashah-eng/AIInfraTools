// scripts/pr-board.mjs: the PR board across repositories, from a fake GitHub API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MARKER, PLAN_MARKER, UsageError, areaOf, board, ciOf, clip, collect, featuresOf, html, isGenerated, main, markdown,
  parsePlanAccuracy, planPath, readPlanFile, sourceOf, summarize, upsertIssue, whyOf } from '../scripts/pr-board.mjs';

const NOW = '2026-12-29T12:00:00Z';
const pr = (n, o = {}) => ({ number: n, title: `PR ${n}`, html_url: `https://github.com/o/r/pull/${n}`, user: { login: 'h' }, state: 'closed', draft: false,
  created_at: '2026-12-20T00:00:00Z', updated_at: '2026-12-28T00:00:00Z', closed_at: '2026-12-28T00:00:00Z', merged_at: '2026-12-28T00:00:00Z',
  head: { ref: `diff/x-${n}`, sha: `sha${n}`, repo: { full_name: 'o/r' } }, body: '## Industry signal\n\nNVIDIA shipped a thing.\n\n## What changed\n\nStuff.', ...o });
const file = (filename, additions, deletions = 0, patch) => ({ filename, additions, deletions, ...(patch ? { patch } : {}) });

// a fake API: routes by path prefix; counts calls; 404 → null
function fakeApi(routes) {
  const calls = [];
  const api = async (p, opts = {}) => {
    calls.push([opts.method || 'GET', p, opts.body]);
    for (const [re, v] of routes) { const m = re.exec(p); if (m) return typeof v === 'function' ? v(m, opts) : v; }
    return null;
  };
  api.calls = calls;
  return api;
}

test('helpers: sources, generated files, areas, CHANGELOG features, why, CI, plans', () => {
  assert.equal(sourceOf('diff/2026-12-28-x'), 'differentiators');
  assert.equal(sourceOf('catalog-refresh-2026-12-28'), 'catalog refresh');
  assert.equal(sourceOf('nightly/a'), 'nightly');
  assert.equal(sourceOf('feature/x'), 'other');
  assert.equal(sourceOf(undefined), 'other');
  for (const f of ['fleetops/dist/studio/index.html', 'skills/a/scripts/x.mjs', 'skills/a/references/y.md', 'package-lock.json', 'site/a.min.js', 'schemas/x.json']) assert.ok(isGenerated(f), f);
  for (const f of ['skills/a/SKILL.md', 'fleetops/src/dist.mjs', 'docs/distribution.md']) assert.ok(!isGenerated(f), f);
  assert.equal(areaOf('inference-ops/src/a.mjs'), 'inference-ops');
  assert.equal(areaOf('CHANGELOG.md'), 'repo');
  assert.deepEqual(featuresOf('@@ -1 +1 @@\n+### New: `aiinfra x`, does y\n ### Fixed: old\n+### fixed: lower case\n+#### Not a heading level\n-### Changed: removed'),
    [{ kind: 'New', title: '`aiinfra x`, does y' }, { kind: 'Fixed', title: 'lower case' }]);
  assert.deepEqual(featuresOf(undefined), []);
  assert.equal(whyOf('## Industry signal\n\n- **NVIDIA** shipped [26.12](https://x).\n\n## Gap\nmore'), 'NVIDIA shipped 26.12.');
  assert.equal(whyOf('<!-- template -->\n\n# Title\n\nFirst paragraph here.\n\nSecond.'), 'First paragraph here.');
  assert.equal(whyOf('### Why\nBecause.'), 'Because.');
  assert.equal(whyOf(null), '');
  assert.equal(clip('one two three four five six', 14), 'one two three…');
  assert.equal(clip('short', 10), 'short');
  assert.equal(ciOf([{ status: 'completed', conclusion: 'success' }, { status: 'completed', conclusion: 'skipped' }]), 'pass');
  assert.equal(ciOf([{ status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'success' }]), 'pending');
  assert.equal(ciOf([{ status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'failure' }]), 'fail', 'a failure shows before the rest finish');
  assert.equal(ciOf([]), 'none');
  assert.equal(planPath('diff/2026-12-29-x'), '.forge/plans/diff-2026-12-29-x.yaml');
  assert.deepEqual(readPlanFile('summary: do x\nareas:\n  - a/\n  - b.mjs\nsize:\n  files: 4\n  lines: 300\n'), { summary: 'do x', areas: 2, files: 4, lines: 300 });
  assert.equal(readPlanFile('- not a mapping\n'), null);
  assert.deepEqual(parsePlanAccuracy(`${PLAN_MARKER}\n## Planning accuracy · 72/100 (fair)\n`), { score: 72, grade: 'fair', late: false });
  assert.equal(parsePlanAccuracy('nothing'), null);
});

test('summarize: state, hand-written lines apart from generated ones, the main area, features and why', () => {
  const s = summarize(pr(1), [file('inference-ops/src/a.mjs', 100, 10), file('inference-ops/tests/a.test.mjs', 50), file('fleetops/dist/x.html', 900, 900),
    file('CHANGELOG.md', 12, 0, '+### New: `a`, b\n+### Fixed: c'), file('mcp/inference.mjs', 9)]);
  assert.equal(s.state, 'merged');
  assert.deepEqual([s.additions, s.deletions, s.handAdditions, s.handDeletions, s.files], [1071, 910, 171, 10, 5]);
  assert.equal(s.area, 'inference-ops', 'the area with most hand-written lines, root files aside');
  assert.deepEqual(s.features.map(f => f.kind), ['New', 'Fixed']);
  assert.equal(s.why, 'NVIDIA shipped a thing.');
  assert.equal(s.source, 'differentiators');
  assert.equal(summarize(pr(2, { state: 'open', draft: true, merged_at: null, closed_at: null }), []).state, 'draft');
  assert.equal(summarize(pr(3, { state: 'open', merged_at: null, closed_at: null }), []).state, 'review');
  assert.equal(summarize(pr(4, { merged_at: null }), [file('CHANGELOG.md', 1)]).state, 'declined');
  assert.equal(summarize(pr(4, { merged_at: null }), [file('CHANGELOG.md', 1)]).area, 'repo', 'only root files: the area is repo');
});

test('collect: the window, the cache for closed PRs, plan accuracy, CI and plans for open PRs, paging', async () => {
  const pulls = [
    pr(10, { state: 'open', draft: true, merged_at: null, closed_at: null, created_at: '2026-12-29T01:00:00Z', updated_at: '2026-12-29T02:00:00Z' }),
    pr(9, { updated_at: '2026-12-28T10:00:00Z', closed_at: '2026-12-28T10:00:00Z', merged_at: '2026-12-28T10:00:00Z' }),
    pr(8, { updated_at: '2026-12-27T00:00:00Z', closed_at: '2026-10-01T00:00:00Z', merged_at: '2026-10-01T00:00:00Z' }), // updated in the window, closed before it
    pr(7, { state: 'open', draft: false, merged_at: null, closed_at: null, updated_at: '2026-11-01T00:00:00Z', head: { ref: 'other/x', sha: 's7', repo: { full_name: 'fork/r' } } }), // open, old, from a fork
  ];
  const api = fakeApi([
    [/^repos\/o\/r\/pulls\?state=all.*page=1$/, pulls],
    [/^repos\/o\/r\/pulls\/(\d+)\/files/, m => [file('fleetops/src/a.mjs', Number(m[1]))]],
    [/^repos\/o\/r\/issues\/10\/comments/, [{ body: 'x' }, { body: `${PLAN_MARKER}\n## Planning accuracy · 81/100 (close)` }]],
    [/^repos\/o\/r\/commits\/sha10\/check-runs/, { check_runs: [{ status: 'completed', conclusion: 'success' }] }],
    [/^repos\/o\/r\/commits\/s7\/check-runs/, { check_runs: [{ status: 'completed', conclusion: 'failure' }] }],
    [/^repos\/o\/r\/contents\/\.forge\/plans\/diff-x-10\.yaml\?ref=diff%2Fx-10/, { content: Buffer.from('summary: plan ten\nareas:\n  - a\nsize:\n  files: 3\n  lines: 40\n').toString('base64') }],
  ]);
  const cache = {};
  const out = await collect({ api, repo: 'o/r', since: '2026-12-01T00:00:00Z', cache });
  assert.deepEqual(out.map(p => p.number), [10, 9, 7], 'PR 8 closed before the window');
  const ten = out[0];
  assert.equal(ten.repo, 'o/r');
  assert.deepEqual(ten.planAccuracy, { score: 81, grade: 'close', late: false });
  assert.equal(ten.ci, 'pass');
  assert.deepEqual(ten.plan, { summary: 'plan ten', areas: 1, files: 3, lines: 40 });
  assert.equal(out[2].ci, 'fail');
  assert.equal(out[2].plan, null, 'a fork\'s branch is not looked up');
  assert.equal(out[1].planAccuracy, null, 'PRs before planning accuracy started are not looked up');
  assert.ok(!api.calls.some(c => c[1].includes('issues/9/comments')));
  assert.deepEqual(Object.keys(cache), ['o/r#9'], 'only closed PRs are cached');
  // the second run takes closed PRs from the cache
  const again = fakeApi(api === null ? [] : [[/^repos\/o\/r\/pulls\?state=all.*page=1$/, pulls], [/./, m => (m.input.includes('/files') ? [] : null)]]);
  const out2 = await collect({ api: again, repo: 'o/r', since: '2026-12-01T00:00:00Z', cache });
  assert.equal(out2.find(p => p.number === 9).handAdditions, 9, 'from the cache');
  assert.ok(!again.calls.some(c => c[1].includes('pulls/9/files')));
  // a closed PR whose close time changed (reopened and closed again) is fetched again
  const changed = fakeApi([[/^repos\/o\/r\/pulls\?state=all.*page=1$/, [pr(9, { closed_at: '2026-12-28T11:00:00Z' })]], [/files/, []]]);
  await collect({ api: changed, repo: 'o/r', since: '2026-12-01T00:00:00Z', cache });
  assert.ok(changed.calls.some(c => c[1].includes('pulls/9/files')));
  // paging stops once a page reaches PRs updated before the window
  const many = Array.from({ length: 100 }, (_, i) => pr(1000 - i, { updated_at: '2026-12-15T00:00:00Z', closed_at: '2026-12-15T00:00:00Z' }));
  const paged = fakeApi([[/pulls\?state=all.*page=1$/, many], [/pulls\?state=all.*page=2$/, [pr(5, { updated_at: '2026-11-01T00:00:00Z' })]], [/files/, []]]);
  await collect({ api: paged, repo: 'o/r', since: '2026-12-01T00:00:00Z', cache: {} });
  assert.ok(paged.calls.some(c => c[1].endsWith('page=2')));
  assert.ok(!paged.calls.some(c => c[1].endsWith('page=3')));
});

function sample() {
  const mk = (n, state, o = {}) => ({ repo: o.repo || 'o/r', ...summarize(pr(n, { state: state === 'merged' || state === 'declined' ? 'closed' : 'open', draft: state === 'draft',
    merged_at: state === 'merged' ? o.merged || '2026-12-28T10:00:00Z' : null, closed_at: state === 'merged' || state === 'declined' ? o.merged || '2026-12-28T10:00:00Z' : null,
    title: o.title || `PR ${n}`, head: { ref: o.branch || 'diff/x', sha: 's', repo: { full_name: 'o/r' } } }), o.files || [file('inference-ops/src/a.mjs', 10, 2)]), ...o.extra });
  return [
    mk(1, 'merged', { files: [file('inference-ops/src/a.mjs', 100, 5), file('CHANGELOG.md', 3, 0, '+### New: a')], extra: { planAccuracy: { score: 70, grade: 'fair' } } }),
    mk(2, 'merged', { merged: '2026-12-20T10:00:00Z', branch: 'roadmap/y', files: [file('fleetops/src/b.mjs', 40), file('fleetops/dist/x.html', 500, 400), file('CHANGELOG.md', 2, 0, '+### Fixed: b')], extra: { planAccuracy: { score: 90, grade: 'close' } } }),
    mk(3, 'draft', { title: 'Draft <script>alert(1)</script> | pipe', extra: { ci: 'fail', plan: { summary: 'plan', files: 2, lines: 30, areas: 2 } } }),
    mk(4, 'review', { repo: 'o/other', extra: { ci: 'pass' } }),
    mk(5, 'declined'),
  ];
}

test('board: totals, open PRs, weeks, sources, areas, repositories and planning accuracy', () => {
  const b = board(sample(), { days: 30, now: NOW, repos: ['o/r', 'o/other'] });
  assert.equal(b.totals.merged, 2);
  assert.equal(b.totals.declined, 1);
  assert.equal(b.totals.draft, 1);
  assert.equal(b.totals.review, 1);
  assert.equal(b.totals.failingCi, 1);
  assert.deepEqual([b.totals.handAdditions, b.totals.additions], [145, 645]);
  assert.deepEqual(b.totals.features, { New: 1, Fixed: 1 });
  assert.deepEqual(b.totals.planAccuracy, { mean: 80, prs: 2 });
  assert.deepEqual(b.weeks.map(w => [w.key, w.prs]), [['2026-12-28', 1], ['2026-12-14', 1]], 'weeks start on Monday, newest first');
  assert.deepEqual(b.sources.map(s => s.key).sort(), ['differentiators', 'roadmap']);
  assert.deepEqual(b.areas.map(a => a.key), ['inference-ops', 'fleetops']);
  assert.deepEqual(b.byRepo.map(r => r.key), ['o/r']);
  assert.deepEqual(b.open.map(p => p.number).sort(), [3, 4]);
});

test('markdown: the issue body, escaped, with repositories named when there are several, and fitted to an issue', () => {
  const b = board(sample(), { days: 30, now: NOW, repos: ['o/r', 'o/other'], unread: [{ repo: 'o/secret', error: 'HTTP 404' }] });
  const md = markdown(b);
  assert.ok(md.startsWith(MARKER));
  assert.match(md, /\*\*Done:\*\* 2 merged · 1 declined/);
  assert.match(md, /\*\*Open:\*\* 1 in progress · 1 in review · ❌ 1 failing CI/);
  assert.match(md, /\+145 \/ −5 hand-written \(\+500 \/ −400 generated/);
  assert.match(md, /Planning accuracy:\*\* mean 80\/100 over 2 PRs/);
  assert.match(md, /⚠️ Not read: o\/secret \(HTTP 404\)/);
  assert.match(md, /\[r#3\]\(https:\/\/github\.com\/o\/r\/pull\/3\)/, 'the repository in the link when several');
  assert.match(md, /Draft <script>alert\(1\)<\/script> \\\| pipe/, 'pipes escaped in tables');
  assert.match(md, /2 files, 30 lines: plan/);
  assert.match(md, /## By repository/);
  assert.match(md, /### Week of 2026-12-28: 1 merged/);
  assert.match(md, /70 fair/);
  assert.match(md, /## 🚫 Declined/);
  const one = markdown(board(sample().filter(p => p.repo === 'o/r'), { days: 30, now: NOW, repos: ['o/r'] }));
  assert.doesNotMatch(one, /By repository/);
  assert.match(one, /\[#3\]/);
  // a board too big for an issue drops full weeks, then shortens reasons, and stays under the limit
  const big = Array.from({ length: 400 }, (_, i) => ({ ...sample()[0], number: 1000 + i, why: 'x '.repeat(200), title: 'long '.repeat(30), merged: `2026-12-${String(1 + (i % 28)).padStart(2, '0')}T00:00:00Z` }));
  const mdBig = markdown(board(big, { days: 30, now: NOW, repos: ['o/r'] }));
  assert.ok(mdBig.length <= 65000, `${mdBig.length}`);
  assert.match(mdBig, /One line per PR in the \[dashboard\]/);
  // a single busy week keeps rows: shorter reasons and a row cap come before dropping the week
  const busy = Array.from({ length: 240 }, (_, i) => ({ ...sample()[0], number: 2000 + i, why: 'reason '.repeat(40), title: 'a busy week '.repeat(8), merged: `2026-12-2${8 + (i % 2)}T00:00:00Z` }));
  const mdBusy = markdown(board(busy, { days: 30, now: NOW, repos: ['o/r'] }));
  assert.ok(mdBusy.length <= 65000, `${mdBusy.length}`);
  const rows = (mdBusy.match(/^\| \[#\d+\]/gm) || []).length;
  assert.ok(rows >= 50 && rows < 240, `${rows} rows`);
  assert.match(mdBusy, new RegExp(`…and ${240 - rows} more this week in the \\[dashboard\\]`));
  assert.match(mdBusy, /\| \[#2239\]/, 'the newest PRs are the ones kept');
});

test('html: a self-contained page with the data embedded safely', () => {
  const page = html(board(sample(), { days: 30, now: NOW, repos: ['o/r', 'o/other'] }));
  assert.match(page, /^<!DOCTYPE html>/);
  assert.ok(!page.includes('<script>alert(1)</script>'), 'a title cannot close the script');
  assert.match(page, /\\u003cscript>alert\(1\)\\u003c\/script>/);
  assert.match(page, /All repositories/);
  assert.doesNotMatch(page, /<script src=|<link rel="stylesheet"/, 'nothing loaded from elsewhere');
  const data = JSON.parse(/const B=(.*);\n/.exec(page)[1]);
  assert.equal(data.totals.merged, 2);
});

test('upsertIssue: updates the marked issue, or creates one', async () => {
  const issues = [{ number: 1, body: 'other' }, { number: 2, pull_request: {}, body: MARKER }, { number: 3, body: `${MARKER}\nold` }];
  const api = fakeApi([[/issues\?state=open/, issues], [/issues\/3$/, (m, o) => ({ number: 3, html_url: 'u3', body: o.body.body })], [/issues$/, { number: 9, html_url: 'u9' }]]);
  assert.deepEqual(await upsertIssue({ api, repo: 'o/r', body: 'new' }), { action: 'updated', number: 3, url: 'u3' });
  assert.deepEqual(api.calls.at(-1), ['PATCH', 'repos/o/r/issues/3', { body: 'new' }]);
  const empty = fakeApi([[/issues\?state=open/, [issues[0]]], [/issues$/, { number: 9, html_url: 'u9' }]]);
  assert.deepEqual(await upsertIssue({ api: empty, repo: 'o/r', body: 'b' }), { action: 'created', number: 9, url: 'u9' });
  assert.equal(empty.calls.at(-1)[2].title, '📋 PR board');
});

test('main: outputs, several repositories, an unreadable one, the cache file, and usage errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-board-'));
  const api = fakeApi([
    [/^repos\/o\/r\/pulls\?state=all/, [pr(1, { closed_at: '2026-12-28T00:00:00Z' })]],
    [/^repos\/o\/r\/pulls\/1\/files/, [file('a/b.mjs', 5)]],
    [/^repos\/o\/secret\//, () => { throw new Error('GET repos/o/secret/pulls: HTTP 404'); }],
    [/^repos\/o\/r\/issues\?state=open/, []],
    [/^repos\/o\/r\/issues$/, { number: 5, html_url: 'u' }],
  ]);
  const logs = [];
  const args = ['--repo', 'o/r', '--repo', 'o/secret', '--now', NOW, '--cache', path.join(dir, 'c.json'), '--markdown', path.join(dir, 'b.md'),
    '--html', path.join(dir, 'board/index.html'), '--json', path.join(dir, 'b.json'), '--issue'];
  assert.equal(await main(args, { api, env: {}, log: s => logs.push(s) }), 0);
  const j = JSON.parse(fs.readFileSync(path.join(dir, 'b.json'), 'utf8'));
  assert.deepEqual(j.repos, ['o/r']);
  assert.deepEqual(j.unread, [{ repo: 'o/secret', error: 'HTTP 404' }]);
  assert.ok(fs.readFileSync(path.join(dir, 'board/index.html'), 'utf8').includes('PR board'));
  assert.ok(fs.readFileSync(path.join(dir, 'b.md'), 'utf8').startsWith(MARKER));
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'c.json'), 'utf8')).prs), ['o/r#1']);
  assert.ok(logs.some(l => /created issue #5/.test(l)));
  assert.ok(logs.some(l => /o\/secret not read/.test(l)));
  // the home repository (the first) must be readable
  await assert.rejects(main(['--repo', 'o/secret', '--now', NOW, '--json', path.join(dir, 'x.json')], { api, env: {}, log: () => {} }), /HTTP 404/);
  const bad = a => main(a, { api, env: {}, log: () => {} });
  await assert.rejects(bad(['--json', 'x', '--repo', 'nope']), UsageError);
  await assert.rejects(bad(['--json', 'x', '--days', '0']), /whole number from 1 to 365/);
  await assert.rejects(bad(['--json', 'x', '--now', 'yesterday']), /ISO time/);
  await assert.rejects(bad(['--repo', 'o/r']), /nothing to write/);
  await assert.rejects(bad(['--json', 'x', '--bogus']), /unknown option --bogus/);
  await assert.rejects(main(['--json', 'x'], { env: {}, log: () => {} }), /GITHUB_TOKEN is needed/);
});
