// The GitHub Action (action.yml): its arguments are split without being evaluated, and its run step works as the
// runner runs it (assessment into the job summary, a failed gate reported as exit code 3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { shellWords } from '../scripts/shell-words.mjs';
import { upsertComment, prNumber } from '../scripts/pr-comment.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('shell words: quotes group, backslashes escape, nothing expands', () => {
  assert.deepEqual(shellWords(`traces/ --goal ttft --fail-if "ttft>+5%,cost>+0%"`), ['traces/', '--goal', 'ttft', '--fail-if', 'ttft>+5%,cost>+0%']);
  assert.deepEqual(shellWords(`a 'b c' "d $HOME" '$(rm -rf x)' e\\ f "g\\"h" ''`), ['a', 'b c', 'd $HOME', '$(rm -rf x)', 'e f', 'g"h', '']);
  assert.deepEqual(shellWords('  \n '), []);
  assert.deepEqual(shellWords('"a\\nb"'), ['a\\nb']);
  assert.throws(() => shellWords('"open'), /unclosed/);
  const p = spawnSync(process.execPath, [path.join(ROOT, 'scripts/shell-words.mjs'), "x 'y z'"], { encoding: 'utf8' });
  assert.equal(p.stdout, 'x\0y z\0');
  assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'scripts/shell-words.mjs'), "'x"]).status, 2);
});

test('action.yml: the run step as the runner runs it', { skip: spawnSync('bash', ['-c', 'mapfile -t x < /dev/null']).status !== 0 && 'needs bash 4' }, () => {
  const yml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  for (const k of ['command:', 'args:', 'summary:', 'fail-on-gate:', 'exit-code:', 'using: composite']) assert.ok(yml.includes(k), k);
  const blk = yml.slice(yml.indexOf('      run: |\n        set +e -uo pipefail'), yml.indexOf('    - if:'));
  const script = blk.split('\n').slice(1).map(l => l.slice(8)).join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'action-')), step = path.join(dir, 'step.sh');
  fs.writeFileSync(step, script);
  const run = (command, args, { summary = 'true', comment = 'false' } = {}) => {
    for (const f of ['summary', 'out']) fs.writeFileSync(path.join(dir, f), '');
    const p = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', step], { // as the runner starts it
      encoding: 'utf8', timeout: 300000, env: { ...process.env, GITHUB_ACTION_PATH: ROOT, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_OUTPUT: path.join(dir, 'out'), AIINFRA_COMMAND: command, AIINFRA_ARGS: args, AIINFRA_SUMMARY: summary, AIINFRA_COMMENT: comment } });
    return { p, out: fs.readFileSync(path.join(dir, 'out'), 'utf8'), summary: fs.readFileSync(path.join(dir, 'summary'), 'utf8') };
  };
  let r = run('assess', '--demo --goals cost');
  assert.equal(r.p.status, 0, r.p.stderr); assert.match(r.out, /exit-code=0/); assert.match(r.summary, /## AIInfraTools assessment/);
  const assessmentPath = r.out.match(/markdown=(.*)/)[1];
  const assessmentText = fs.readFileSync(assessmentPath, 'utf8');
  r = run('advise', `--demo --goal ttft --apply prompt-layout --fail-if 'cost>-90%'`);
  assert.match(r.out, /exit-code=3/); assert.match(r.summary, /Gate: FAIL/);
  assert.notEqual(r.out.match(/markdown=(.*)/)[1], assessmentPath);
  assert.equal(fs.readFileSync(assessmentPath, 'utf8'), assessmentText);
  r = run('sizer', '--model llama31-8b --gpu L40S');
  assert.match(r.out, /exit-code=0/); assert.match(r.summary, /### aiinfra sizer\n\n```/);
  // no summary, but a comment: the Markdown report is still written for the comment step
  const prompts = fs.mkdtempSync(path.join(os.tmpdir(), 'prompts-')); fs.writeFileSync(path.join(prompts, 'sys.md'), 'Today is {{ current_date }}. ' + 'Static policy. '.repeat(400));
  r = run('prompt-lint', `${prompts} --fail`, { summary: 'false', comment: 'true' });
  assert.match(r.out, /exit-code=3/); assert.equal(r.summary, '');
  const md = r.out.match(/markdown=(.*)/)[1]; assert.match(fs.readFileSync(md, 'utf8'), /## Prompt lint[\s\S]*dynamic-variable/);
});

test('pull request comment: one per marker, created then updated in place', async () => {
  assert.equal(prNumber({ pull_request: { number: 7 } }), 7); assert.equal(prNumber({ issue: { number: 3, pull_request: {} } }), 3); assert.equal(prNumber({ ref: 'x' }), null); assert.equal(prNumber(null), null);
  const comments = [], seen = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', c => (b += c)); req.on('end', () => {
    seen.push({ m: req.method, u: req.url, auth: req.headers.authorization }); res.setHeader('content-type', 'application/json');
    if (req.method === 'GET') return res.end(JSON.stringify(req.url.includes('page=1') ? [{ id: 1, body: 'someone else' }, ...comments] : []));
    const body = JSON.parse(b).body;
    if (req.method === 'POST') { comments.push({ id: 99, body }); return res.end(JSON.stringify({ id: 99, html_url: 'http://x/99' })); }
    if (req.method === 'PATCH') { comments[0].body = body; return res.end(JSON.stringify({ id: 99, html_url: 'http://x/99' })); }
  }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const api = `http://127.0.0.1:${srv.address().port}`;
  try {
    const a = await upsertComment({ api, repo: 'o/r', token: 't', pr: 5, marker: 'aiinfra:advise', body: 'first' });
    assert.equal(a.action, 'created'); assert.equal(comments[0].body, '<!-- aiinfra:advise -->\nfirst');
    const b = await upsertComment({ api, repo: 'o/r', token: 't', pr: 5, marker: 'aiinfra:advise', body: 'x'.repeat(70000) });
    assert.equal(b.action, 'updated'); assert.ok(comments[0].body.length < 66000 && comments[0].body.endsWith('(truncated)'));
    assert.equal(comments.length, 1); assert.ok(seen.every(x => x.auth === 'Bearer t'));
    assert.deepEqual(seen.filter(x => x.m !== 'GET').map(x => `${x.m} ${x.u}`), ['POST /repos/o/r/issues/5/comments', 'PATCH /repos/o/r/issues/comments/99']);
    await assert.rejects(upsertComment({ api: api + '/nope', repo: 'o/r', token: 't', pr: 5, marker: 'm', body: 'b', fetchImpl: async () => ({ ok: false, status: 404 }) }), /HTTP 404/);
  } finally { srv.close(); }
  const script = path.join(ROOT, 'scripts/pr-comment.mjs'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prc-')), f = path.join(dir, 'r.md'), ev = path.join(dir, 'e.json');
  fs.writeFileSync(f, 'report'); fs.writeFileSync(ev, JSON.stringify({ ref: 'refs/heads/main' }));
  let p = spawnSync(process.execPath, [script, '--file', f], { encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: ev } });
  assert.equal(p.status, 0); assert.match(p.stdout, /not a pull request/);
  fs.writeFileSync(ev, JSON.stringify({ pull_request: { number: 1 } }));
  p = spawnSync(process.execPath, [script, '--file', f], { encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_PATH: ev, GITHUB_TOKEN: '', GITHUB_REPOSITORY: '' } });
  assert.equal(p.status, 1); assert.match(p.stderr, /GITHUB_TOKEN/);
  assert.equal(spawnSync(process.execPath, [script], { encoding: 'utf8' }).status, 2);
});
