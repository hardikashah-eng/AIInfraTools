// The quality gate: real tasks on both endpoints, paired by task, non-inferiority on the success rate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Q from '../src/shadow-quality.mjs';
import * as S from '../src/shadow.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'fleetops.mjs');
const runCli = (...a) => new Promise(res => { const p = spawn(process.execPath, [CLI, ...a], { stdio: ['ignore', 'pipe', 'pipe'] }); let out = '', err = ''; p.stdout.on('data', d => (out += d)); p.stderr.on('data', d => (err += d)); p.on('close', status => res({ status, stdout: out, stderr: err })); });

// an OpenAI-compatible server that answers "the answer is <n>" for "task <n>", except for the task numbers `wrong` picks
function server(wrong = () => false, { fail = () => false } = {}) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = ''; req.on('data', c => (body += c)); req.on('end', () => {
      const j = JSON.parse(body); seen.push({ url: req.url, j });
      const prompt = j.prompt ?? j.messages.map(m => m.content).join(' '), n = Number((prompt.match(/task (\d+)/) || [])[1]);
      if (fail(n)) { res.statusCode = 503; return res.end('busy'); }
      const text = `the answer is ${wrong(n) ? n + 1 : n}`;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [req.url.endsWith('/chat/completions') ? { message: { role: 'assistant', content: text } } : { text }] }));
    });
  });
  return new Promise(r => srv.listen(0, '127.0.0.1', () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}` })));
}
const tasks = n => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, prompt: `task ${i}`, check: { type: 'number', value: i } }));

test('checks: contains, not-contains, regex, exact, number, json', () => {
  assert.ok(Q.check('Paris is the capital', { type: 'contains', value: 'paris' }));
  assert.ok(!Q.check('Paris', { type: 'contains', value: 'paris', case: true }));
  assert.ok(Q.check('no errors', { type: 'not-contains', value: 'traceback' }));
  assert.ok(Q.check('ZIP 92064-1234', { type: 'regex', value: '\\d{5}(-\\d{4})?' }));
  assert.ok(Q.check('  42 \n', { type: 'exact', value: '42' }));
  assert.ok(Q.check('so it is 1,234.5 in total', { type: 'number', value: 1234.5 }));
  assert.ok(Q.check('about 3.14', { type: 'number', value: Math.PI, tol: 0.01 }) && !Q.check('none', { type: 'number', value: 1 }));
  assert.ok(Q.check('here: {"id": 7, "status": {"code": "shipped"}} done', { type: 'json', value: { status: { code: 'shipped' } } }));
  assert.ok(Q.check('{"a":1}', { type: 'json' }) && !Q.check('nope', { type: 'json' }) && !Q.check('{bad', { type: 'json' }) && !Q.check('x {bad} y', { type: 'json' }));
  assert.ok(!Q.check('{"status":"open"}', { type: 'json', value: { status: 'shipped' } }));
  assert.ok(!Q.check(null, { type: 'contains', value: 'x' }));
});

test('loadTasks: prompts or messages, a known check, unique ids; comments skipped', () => {
  const t = Q.loadTasks('# eval set\n{"id":"a","prompt":"x","check":{"type":"contains","value":"y"}}\n\n{"messages":[{"role":"user","content":"q"}],"check":{"type":"exact","value":"z"}}\n');
  assert.deepEqual(t.map(x => x.id), ['a', 'task-4']);
  assert.throws(() => Q.loadTasks('{"prompt":"x"}'), /check.type/);
  assert.throws(() => Q.loadTasks('{"check":{"type":"exact"}}'), /prompt/);
  assert.throws(() => Q.loadTasks('not json'), /not JSON/);
  assert.throws(() => Q.loadTasks('{"id":"a","prompt":"x","check":{"type":"exact"}}\n{"id":"a","prompt":"y","check":{"type":"exact"}}'), /duplicate/);
});

test('paired verdicts: same, worse, better, inconclusive (too few, or too wide)', () => {
  // the first `lost` tasks only the baseline solves, the next `gained` only the candidate; both solve the rest
  const rows = (n, lost, gained) => Array.from({ length: n }, (_, i) => ({ id: i, baseline: !(i >= lost && i < lost + gained), candidate: i >= lost }));
  const same = Q.pairedQuality(rows(400, 0, 0)); assert.equal(same.verdict, 'same'); assert.ok(same.lo < 0 && same.lo > -0.02);
  const worse = Q.pairedQuality(rows(400, 40, 0)); assert.equal(worse.verdict, 'worse'); assert.equal(worse.lost, 40); assert.ok(worse.diff < -0.09);
  const better = Q.pairedQuality(rows(400, 0, 40)); assert.equal(better.verdict, 'better');
  const few = Q.pairedQuality(rows(10, 0, 0)); assert.equal(few.verdict, 'inconclusive'); assert.equal(few.more, 10);
  const wide = Q.pairedQuality(rows(40, 2, 1)); assert.equal(wide.verdict, 'inconclusive'); assert.ok(wide.more > 0);
  const loose = Q.pairedQuality(rows(40, 2, 1), { maxDrop: 0.2 }); assert.equal(loose.verdict, 'same');
});

test('runQuality: dry run sends nothing; live compares both endpoints; errors count as failures', async () => {
  let calls = 0;
  const dry = await Q.runQuality(tasks(5), [{ name: 'baseline', url: 'http://x' }, { name: 'candidate', url: 'http://y' }], { fetchImpl: () => { calls++; } });
  assert.equal(dry.dryRun, true); assert.equal(calls, 0); assert.match(Q.qualityText(dry), /dry run/);
  await assert.rejects(Q.runQuality([], [{ name: 'a', url: 'x' }]), /two endpoints/);
  const A = await server(), B = await server(n => n % 5 === 0, { fail: n => n === 1 });
  try {
    const r = await Q.runQuality(tasks(100), [{ name: 'baseline', url: A.url, apiKey: 'k' }, { name: 'candidate', url: B.url + '/' }], { live: true, model: 'm', concurrency: 4 });
    assert.equal(r.n, 100); assert.equal(r.baseline.passed, 100); assert.equal(r.candidate.passed, 79); assert.equal(r.candidate.errors, 1);
    assert.equal(r.verdict, 'worse'); assert.equal(r.changed.length, 21); assert.ok(r.changed.every(x => x.baseline && !x.candidate));
    assert.equal(A.seen[0].url, '/v1/chat/completions'); assert.equal(A.seen[0].j.temperature, 0); assert.equal(A.seen[0].j.messages[0].content, 'task 0');
    const t = Q.qualityText(r); assert.match(t, /WORSE/); assert.match(t, /endpoint errors/); assert.match(t, /t0 lost/);
    assert.ok(!JSON.stringify(r).includes('the answer is'), 'no answers kept');
    const c = await Q.runQuality([{ id: 'm', messages: [{ role: 'user', content: 'task 3' }], check: { type: 'number', value: 3 } }], [{ name: 'b', url: A.url }, { name: 'c', url: A.url }], { live: true, completions: true, minTasks: 1 });
    assert.equal(c.candidate.passed, 1); assert.equal(c.verdict, 'inconclusive', 'one task settles nothing'); assert.equal(A.seen.at(-1).url, '/v1/completions'); assert.match(A.seen.at(-1).j.prompt, /user: task 3/);
    const down = await Q.ask({ url: 'http://127.0.0.1:9' }, tasks(1)[0], { timeoutS: 5 }); assert.ok(down.error);
    const slow = await Q.ask({ url: A.url }, tasks(1)[0], { fetchImpl: (u, o) => new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(Object.assign(new Error('x'), { name: 'AbortError' })))), timeoutS: 0.05 });
    assert.equal(slow.error, 'timeout');
  } finally { A.srv.close(); B.srv.close(); }
});

test('compare: a quality drop rolls back however fast; an unsettled one extends the test', () => {
  const d = S.synth(), fast = { ...d, candidate: d.baseline.map(r => ({ ...r, variant: 'candidate' })) };
  const same = S.compare(fast.baseline, fast.candidate, { boot: 100 });
  const worse = S.compare(fast.baseline, fast.candidate, { boot: 100, quality: { n: 200, verdict: 'worse', why: 'fewer tasks', baseline: {}, candidate: {} } });
  assert.equal(worse.decision, 'roll back'); assert.match(worse.why, /quality/); assert.equal(worse.quality.verdict, 'worse');
  const open = S.decide({ ttft: { verdict: 'same' }, tpot: { verdict: 'same' } }, null, null, { quality: { verdict: 'inconclusive', why: 'too few' } });
  assert.equal(open.decision, 'extend the test');
  const ok = S.decide({ ttft: { verdict: 'same' } }, null, null, { quality: { verdict: 'same', n: 50 } });
  assert.equal(ok.decision, 'promote'); assert.match(ok.why, /quality same on 50 tasks/);
  assert.equal(S.compare(fast.baseline, fast.candidate, { boot: 100, quality: { dryRun: true } }).quality, undefined);
  assert.equal(same.quality, undefined);
});

test('CLI: shadow quality dry run, live run writing quality.json, and compare --quality', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-')), tf = path.join(d, 'tasks.jsonl');
  fs.writeFileSync(tf, tasks(60).map(t => JSON.stringify(t)).join('\n') + '\n');
  let p = await runCli('shadow', 'quality', '--tasks', tf, '--baseline', 'http://x', '--candidate', 'http://y', '--store', d);
  assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /dry run: 60 tasks/);
  p = await runCli('shadow', 'quality', '--tasks', tf, '--store', d); assert.notEqual(p.status, 0); assert.match(p.stderr, /--tasks FILE/);
  const A = await server(), B = await server(n => n % 4 === 0);
  try {
    p = await runCli('shadow', 'quality', '--tasks', tf, '--baseline', A.url, '--candidate', B.url, '--model', 'm', '--live', '--store', d);
    assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /quality: WORSE/);
    const qf = path.join(d, 'shadow', 'quality.json'); assert.equal(JSON.parse(fs.readFileSync(qf, 'utf8')).verdict, 'worse');
    p = await runCli('shadow', 'demo', '--store', d); assert.equal(p.status, 0, p.stderr);
    p = await runCli('shadow', 'compare', '--baseline', 'variant=baseline', '--candidate', 'variant=candidate', '--quality', qf, '--store', d);
    assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /quality .* worse/);
    p = await runCli('shadow', 'quality', '--tasks', tf, '--baseline', A.url, '--candidate', A.url, '--max-drop', '5', '--live', '--json', '--store', d, '--out', path.join(d, 'q2.json'));
    assert.equal(p.status, 0, p.stderr); assert.equal(JSON.parse(p.stdout).quality.verdict, 'same'); assert.ok(fs.existsSync(path.join(d, 'q2.json')));
  } finally { A.srv.close(); B.srv.close(); }
});
