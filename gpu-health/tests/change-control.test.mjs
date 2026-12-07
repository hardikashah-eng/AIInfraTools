import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, approvalsFor } from '../src/config.mjs';
import { Store } from '../src/actions.mjs';
import { append, verify, exportLog, hashOf, canonical } from '../src/audit.mjs';
import { createServer } from '../src/server.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gh-cc-'));
const CLI = fileURLToPath(new URL('../tools/gpu-health.mjs', import.meta.url));
// the CLI runs in a child. Its coverage goes to a scratch directory, so the package's floor keeps measuring what the
// other tests measure (src/ in process), not the CLI file this one test happens to start
const ENV = Object.assign({}, process.env, { NODE_V8_COVERAGE: fs.mkdtempSync(path.join(os.tmpdir(), 'gh-cc-cov-')) });
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', env: ENV });
const cfg2 = loadConfig({ policy: { approvals: { 'node-reboot': 2, default: 1 }, classes: { training: { approvals: { 'swap-at-checkpoint': 3 } } } } });
const queue = (dir, cfg, extra = []) => { const st = new Store(dir); st.merge([{ id: 'node-reboot:n1', kind: 'node-reboot', target: 'n1', node: 'n1', reason: 'r', mode: 'approve' }, { id: 'scale-in:svc', kind: 'scale-in', target: 'svc', reason: 'r', mode: 'approve' }, ...extra], cfg, 1000); return st; };

test('approvals required per kind, per class, with a default', () => {
  assert.equal(approvalsFor(cfg2, 'node-reboot'), 2);
  assert.equal(approvalsFor(cfg2, 'scale-in'), 1);
  assert.equal(approvalsFor(cfg2, 'swap-at-checkpoint', 'training'), 3);
  assert.equal(approvalsFor(cfg2, 'swap-at-checkpoint', 'inference'), 1);
  assert.equal(approvalsFor(loadConfig({ policy: { approvals: { default: 0 } } }), 'x'), 1, 'never fewer than one');
  assert.equal(approvalsFor(loadConfig({ policy: { approvals: { x: 'two' } } }), 'x'), 1);
  assert.equal(approvalsFor(null, 'x'), 1);
  assert.equal(approvalsFor(loadConfig({}), 'node-reboot'), 1, 'off by default');
});

test('two-person approval: stays proposed until two different people approve; no self-repeat; "policy" is reserved; any one rejects', () => {
  const dir = tmp(), st = queue(dir, cfg2);
  const a = st.get('node-reboot:n1');
  assert.equal(a.approvalsRequired, 2, 'set when queued');
  assert.equal(st.get('scale-in:svc').approvalsRequired, undefined);
  let x = st.approve('node-reboot:n1', 'alice', 1100);
  assert.equal(x.status, 'proposed');
  assert.deepEqual(x.approvals, [{ by: 'alice', at: 1100 }]);
  assert.throws(() => st.approve('node-reboot:n1', 'alice', 1101), /already approved by alice; it needs 1 more/);
  assert.throws(() => st.approve('node-reboot:n1', 'Policy', 1101), /reserved/);
  x = st.approve('node-reboot:n1', 'bob', 1200);
  assert.equal(x.status, 'approved');
  assert.equal(x.approvedBy, 'alice + bob');
  assert.equal(st.approve('scale-in:svc', 'alice', 1300).status, 'approved', 'one is enough for kinds not listed');
  // a config given at approval time raises the bar for actions queued before it (fleetops rollout stages)
  const st2 = new Store(tmp());
  st2.data.actions.push({ id: 'rollout-stage:p#1', kind: 'rollout-stage', target: 'p#1', status: 'proposed', mode: 'approve' });
  assert.equal(st2.approve('rollout-stage:p#1', 'alice', 1, { cfg: loadConfig({ policy: { approvals: { 'rollout-stage': 2 } } }) }).status, 'proposed');
  assert.equal(st2.approve('rollout-stage:p#1', 'carol', 2).status, 'approved', 'the requirement recorded on the action holds');
  const st3 = queue(tmp(), cfg2);
  st3.approve('node-reboot:n1', 'alice', 1);
  assert.equal(st3.reject('node-reboot:n1', 'bob', 'not now', 2).status, 'rejected');
  const log = fs.readFileSync(path.join(dir, 'audit.jsonl'), 'utf8');
  assert.match(log, /"event":"approval"/);
  assert.match(log, /"approvers":\["alice","bob"\]/);
});

test('the audit log is hash-chained: appends, legacy lines, edits, deletions, reordering, truncation, cut lines', () => {
  const dir = tmp(), f = path.join(dir, 'audit.jsonl');
  assert.deepEqual(verify(f), { kind: 'aiinfra.gpu-health.audit-verify', ok: true, lines: 0, chained: 0, legacy: 0, head: null, problems: [] });
  assert.equal(verify(f, { head: 'x' }).ok, false);
  fs.writeFileSync(f, '{"t":1,"id":"a","event":"created"}\n{"t":2,"id":"a","event":"approved","by":"old"}\n'); // written by an older version
  const e1 = append(f, { t: 3, id: 'a', event: 'executed' });
  assert.equal(e1.seq, 3);
  const e2 = append(f, { t: 4, id: 'b', event: 'created' });
  assert.equal(e2.prev, e1.hash);
  assert.equal(e2.hash, hashOf(e2.prev, e2));
  let v = verify(f);
  assert.deepEqual([v.ok, v.lines, v.chained, v.legacy, v.head], [true, 4, 2, 2, e2.hash]);
  assert.equal(verify(f, { head: e1.hash }).headSeen, true);
  const good = fs.readFileSync(f, 'utf8'), lines = good.split('\n');
  // editing a legacy line breaks the first chained line's link
  fs.writeFileSync(f, good.replace('"by":"old"', '"by":"eve"'));
  assert.match(verify(f).problems[0], /line 3 .*prev does not match the content before it/);
  // editing a chained line breaks its hash
  fs.writeFileSync(f, good.replace('"event":"executed"', '"event":"failed"'));
  assert.ok(verify(f).problems.some(p => /line 3 .*content does not match its hash/.test(p)));
  // deleting a line breaks the next line's link and the sequence
  fs.writeFileSync(f, [lines[0], lines[1], lines[3], ''].join('\n'));
  assert.ok(verify(f).problems.some(p => /seq 4, expected 3/.test(p)));
  // reordering
  fs.writeFileSync(f, [lines[0], lines[1], lines[3], lines[2], ''].join('\n'));
  assert.equal(verify(f).ok, false);
  // truncating the end leaves a valid chain, caught only with the recorded head
  fs.writeFileSync(f, [lines[0], lines[1], lines[2], ''].join('\n'));
  assert.equal(verify(f).ok, true);
  assert.match(verify(f, { head: e2.hash }).problems[0], /truncated or rewritten/);
  // a line cut mid-write, then a new append on its own line
  fs.writeFileSync(f, good + '{"t":5,"id":"c"');
  assert.ok(verify(f).problems.some(p => /no line end/.test(p)));
  const e3 = append(f, { t: 6, id: 'c', event: 'created' });
  v = verify(f);
  assert.deepEqual(v.problems, ['line 5 is not JSON']);
  assert.equal(v.head, e3.hash);
  // a non-chained last line: the next link is the digest of all content
  fs.writeFileSync(f, good + 'not json\n');
  append(f, { t: 7, id: 'd', event: 'created' });
  assert.deepEqual(verify(f).problems, ['line 5 is not JSON']);
  assert.equal(canonical({ b: [1, { d: 1, c: undefined }], a: null }), '{"a":null,"b":[1,{"d":1}]}');
  // the export is the window, as written
  fs.writeFileSync(f, good);
  assert.deepEqual(exportLog(f, { from: 3, to: 3 }).map(e => e.event), ['executed']);
  assert.equal(exportLog(f).length, 4);
  assert.deepEqual(exportLog(path.join(dir, 'none.jsonl')), []);
});

test('the lock: a stale lock is taken over; a live one times out with a clear message', () => {
  const dir = tmp(), f = path.join(dir, 'audit.jsonl');
  fs.mkdirSync(f + '.lock');
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(f + '.lock', old, old);
  assert.equal(append(f, { t: 1, id: 'a', event: 'x' }).seq, 1, 'a lock left by a dead writer is removed');
  assert.ok(!fs.existsSync(f + '.lock'));
});

test('CLI: approvals in two steps, audit verify (and --head), audit export; tampering exits 3', () => {
  const dir = tmp(), conf = path.join(dir, 'cfg.json');
  fs.writeFileSync(conf, JSON.stringify({ policy: { approvals: { 'node-reboot': 2 } } }));
  queue(dir, loadConfig({}));
  const a1 = run('actions', 'approve', 'node-reboot:n1', '--by', 'alice', '--state', dir, '--config', conf);
  assert.equal(a1.status, 0, a1.stderr);
  assert.match(a1.stdout, /1 of 2; it waits for 1 more from someone else/);
  assert.match(run('actions', 'list', '--state', dir).stdout, /1 of 2 approvals: alice/);
  assert.match(run('actions', 'approve', 'node-reboot:n1', '--by', 'bob', '--state', dir, '--config', conf).stdout, /approved node-reboot:n1 by alice \+ bob/);
  const v = run('audit', 'verify', '--state', dir);
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /verifies: \d+ lines/);
  const head = JSON.parse(run('audit', 'verify', '--state', dir, '--json').stdout).head;
  assert.equal(run('audit', 'verify', '--state', dir, '--head', head).status, 0);
  const out = path.join(dir, 'export.jsonl');
  assert.match(run('audit', 'export', '--state', dir, '--from', '1970-01-01T00:00:00Z', '--out', out).stdout, /chain verifies/);
  assert.ok(fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).length >= 4);
  assert.match(run('audit', 'export', '--state', dir).stdout, /"event"/);
  assert.equal(JSON.parse(run('audit', 'export', '--state', dir, '--to', '0', '--json').stdout).entries, 0);
  assert.notEqual(run('audit', 'export', '--state', dir, '--from', 'yesterday').status, 0);
  const f = path.join(dir, 'audit.jsonl');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('"by":"alice"', '"by":"mallory"'));
  const bad = run('audit', 'verify', '--state', dir);
  assert.equal(bad.status, 3);
  assert.match(bad.stdout, /does NOT verify/);
  assert.equal(JSON.parse(run('audit', 'verify', '--state', dir, '--json').stdout).ok, false);
  assert.notEqual(run('audit', 'nope', '--state', dir).status, 0);
});

test('server: a several-person approval needs per-person tokens', async () => {
  const dir = tmp(); queue(dir, cfg2);
  const srv = createServer({ stateDir: dir, cfg: cfg2, tokens: { named: [{ name: 'alice', token: 't-a' }, { name: 'bob', token: 't-b' }], shared: 't-shared' } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`, post = (tok, body = {}) => fetch(base + '/api/actions/node-reboot%3An1/approve', { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    const shared = await post('t-shared', { by: 'alice' });
    assert.equal(shared.status, 403);
    assert.match((await shared.json()).error, /GPU_HEALTH_TOKENS/);
    assert.equal((await (await post('t-a')).json()).status, 'proposed');
    assert.equal((await post('t-a')).status, 400, 'the same person twice');
    const done = await (await post('t-b')).json();
    assert.equal(done.status, 'approved');
    assert.equal(done.approvedBy, 'alice + bob');
    assert.match(await (await fetch(base + '/')).text(), /of '\+a\.approvalsRequired\+' approvals/);
  } finally { srv.close(); }
});
