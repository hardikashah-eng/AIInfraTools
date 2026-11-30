// Public data sources: agent trajectories with full message lists, and Mooncake-format serving traces (in and out).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { detect, importAll, importText } from '../src/importers.mjs';
import { trajectories, rowsOf, messagesOf, looksLikeTrajectories } from '../src/trajectory.mjs';
import { rows, hitRate, reuseCurve, routing, mooncakeCalls, toMooncake } from '../src/mooncake.mjs';
import { ledger } from '../src/ledger.mjs';
import { parseRequests, diagnoseRequests } from '../src/doctor.mjs';
import { demoRequests } from '../src/workload-demo.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sources');
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const read = f => fs.readFileSync(path.join(DIR, f), 'utf8');
const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: 'utf8', timeout: 300000 });

test('trajectories (SWE-agent rows): one call per agent step, commands as tools, outcomes, ideal cache accounting', () => {
  const t = read('trajectories-swe-agent.jsonl');
  assert.equal(detect(t, 'x.jsonl'), 'trajectory');
  const { calls, requests } = importAll(t, { kind: 'trajectory', stepGapS: 30 });
  assert.equal(calls.length, 24); assert.equal(requests.length, 24);
  const s0 = calls.filter(c => c.session === 'repo__proj-0#0');
  assert.equal(s0.length, 6); assert.equal(s0[1].t - s0[0].t, 30);
  assert.deepEqual(s0.map(c => c.toolCalls[0].name), ['find_file', 'open', 'search_file', 'edit', 'python', 'submit']);
  assert.ok(s0[1].toolCalls[0].resultTokens > s0[0].toolCalls[0].resultTokens, 'the long listing is the big result');
  assert.equal(s0[4].toolCalls[0].error, true, 'a traceback is an error');
  assert.equal(s0[0].cacheRead, 0); assert.ok(s0[1].cacheRead > 0 && s0[1].cacheRead + s0[1].cacheWrite === s0[1].input);
  assert.equal(s0[0].outcome, 'success'); assert.equal(calls.find(c => c.session.startsWith('repo__proj-1')).outcome, 'failure');
  assert.equal(s0[0].model, 'swe-agent-llama-70b'); assert.equal(s0[0].source, 'trajectory');
  // the request bodies grow by appending: the doctor sees no break
  const R = diagnoseRequests(parseRequests(requests.map(x => JSON.stringify(x)).join('\n')));
  assert.equal(R.broken, 0); assert.equal(R.sessions, 4);
});

test('trajectories (OpenAI messages with tool calls and tools): tool results, offered tools, waste findings', () => {
  const { calls, requests } = importAll(read('trajectories-openai.jsonl'));
  assert.equal(calls.length, 18);
  const c = calls.filter(x => x.session === 'run-0');
  assert.deepEqual(c.map(x => x.toolCalls[0].name), ['execute_bash', 'str_replace_editor', 'execute_bash', 'execute_bash', 'execute_bash', 'finish']);
  assert.ok(c[1].toolCalls[0].resultTokens > 15000);
  assert.deepEqual(c[0].toolsOffered, ['execute_bash', 'str_replace_editor', 'finish']); assert.ok(c[0].toolDefTokens > 0);
  assert.ok(requests[0].request.tools.length === 3);
  const r = ledger(calls, {});
  assert.ok(r.findings.some(f => f.cause === 'tool-output-bloat'));
  assert.equal(r.report.totals.calls, 18);
});

test('trajectory rows: JSON arrays, datasets-server pages, message lists as JSON strings, other role names', () => {
  const m = [{ role: 'system', content: 'sys' }, { role: 'user', content: [{ type: 'text', text: 'hi' }] }, { role: 'assistant', content: 'a' }, { role: 'user', content: 'u' }, { from: 'gpt', value: 'b' }];
  assert.equal(rowsOf(JSON.stringify([{ messages: m }])).length, 1);
  assert.equal(rowsOf(JSON.stringify({ rows: [{ row_idx: 0, row: { messages: m } }] }))[0].messages.length, 5);
  assert.equal(rowsOf('').length, 0);
  assert.deepEqual(messagesOf({ messages: JSON.stringify(m) }).map(x => x.role), ['system', 'user', 'assistant', 'user', 'user']);
  assert.equal(messagesOf({ messages: m })[1].content, 'hi');
  assert.deepEqual(messagesOf({ conversations: [{ from: 'human', value: 'q' }, { from: 'model', value: 'r' }] }).map(x => x.role), ['user', 'assistant']);
  assert.deepEqual(messagesOf({}), []);
  const one = trajectories(JSON.stringify([{ traj_id: 't1', messages: JSON.stringify(m), resolved: true, model: 'claude-3-7-sonnet' }]), { model: 'x' });
  assert.equal(one.calls.length, 1); assert.equal(one.calls[0].session, 't1'); assert.equal(one.calls[0].outcome, 'success');
  assert.ok(looksLikeTrajectories('[{"traj_id":"a","messages":"[{\\"role\\"', true) && !looksLikeTrajectories('{"foo":1}', true));
  assert.equal(importText(JSON.stringify({ messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }] }), { kind: 'trajectory' }).length, 1);
  assert.equal(trajectories(JSON.stringify({ id: 'empty', messages: [] })).calls.length, 0);
});

test('Mooncake: reuse by cache size, random vs prefix routing, calls, and request bodies → a trace with no text', () => {
  const t = read('mooncake.jsonl'), rs = rows(t);
  assert.equal(detect(t, 'trace.jsonl'), 'mooncake'); assert.equal(rs.length, 200);
  const curve = reuseCurve(rs);
  assert.ok(curve[0].hitRate <= curve.at(-1).hitRate && curve.at(-1).hitRate > 0.8);
  assert.ok(hitRate(rs, { cacheTokens: 512 }) < hitRate(rs));
  const R = routing(rs, { replicas: 4, cacheTokensPerReplica: 20000 });
  assert.ok(R.prefix > R.random + 0.2, JSON.stringify(R)); assert.ok(R.prefix <= R.ceiling + 1e-9);
  const calls = mooncakeCalls(t, { model: 'deepseek-v3' });
  assert.equal(calls.length, 200); assert.equal(calls[0].cacheRead, 0); assert.ok(calls.some(c => c.cacheRead > 0)); assert.equal(calls[0].model, 'deepseek-v3');
  assert.ok(calls.every((c, i) => !i || c.t >= calls[i - 1].t));
  assert.ok(mooncakeCalls('{"timestamp":0,"input_length":10,"output_length":1,"hash_ids":[1]}')[0].session === 'req-0');
  // out: the demo's request bodies; sessions that break their prefix (a timestamp in the system prompt) share fewer ids
  const out = toMooncake(parseRequests(demoRequests().map(x => JSON.stringify(x)).join('\n')), { salt: 's' });
  assert.equal(out.length, 30); assert.ok(out.every(r => Array.isArray(r.hash_ids) && r.input_length > 0 && !('messages' in r)));
  assert.equal(out[0].timestamp, 0); assert.ok(out.every((r, i) => !i || r.timestamp >= out[i - 1].timestamp));
  assert.ok(!JSON.stringify(out).includes('placeholder'), 'no text in the trace');
  const again = toMooncake(parseRequests(demoRequests().map(x => JSON.stringify(x)).join('\n')), { salt: 's' });
  assert.deepEqual(again.map(r => r.hash_ids), out.map(r => r.hash_ids), 'deterministic for a salt');
  assert.ok(hitRate(out) > 0 && hitRate(out) < 1);
  assert.equal(toMooncake([{ t: 1, session: 's', request: { system: 'x', messages: [] } }])[0].hash_ids.length, 1);
});

test('CLI: assess on trajectories (the doctor reads their request bodies), mooncake analysis, export, and a simulated engine', () => {
  let p = run('assess', path.join(DIR, 'trajectories-openai.jsonl'), '--goals', 'cost', '--prices', 'relative', '--json');
  assert.equal(p.status, 0, p.stderr); const A = JSON.parse(p.stdout);
  assert.equal(A.doctor.requests.requests, 18); assert.ok(A.optimize.cost.levers.some(l => l.id === 'tool-output-cap'));
  p = run('assess', path.join(DIR, 'trajectories-openai.jsonl'), '--goals', 'cost');
  assert.match(p.stdout, /Prices are relative/); assert.match(p.stderr, /no example price for qwen3-coder-480b/);
  p = run('mooncake', path.join(DIR, 'mooncake.jsonl'), '--sim-replicas', '4', '--cache-tokens', '20000');
  assert.equal(p.status, 0, p.stderr); assert.match(p.stdout, /unbounded/); assert.match(p.stdout, /random routing .* prefix-aware routing/);
  p = run('mooncake', path.join(DIR, 'mooncake.jsonl'), '--json'); assert.equal(JSON.parse(p.stdout).curve.length, 7);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-')), req = path.join(dir, 'req.jsonl'), out = path.join(dir, 'trace.jsonl');
  fs.writeFileSync(req, demoRequests().map(x => JSON.stringify(x)).join('\n') + '\n');
  p = run('mooncake', '--requests', req, '--out', out); assert.equal(p.status, 0, p.stderr); assert.equal(rows(fs.readFileSync(out, 'utf8')).length, 30);
  p = run('mooncake', '--requests', req); assert.equal(p.stdout.trim().split('\n').length, 30);
  p = run('mooncake'); assert.equal(p.status, 2);
  fs.writeFileSync(path.join(dir, 'none.jsonl'), '{"a":1}\n'); p = run('mooncake', path.join(dir, 'none.jsonl')); assert.equal(p.status, 1);
  p = run('assess', path.join(DIR, 'mooncake.jsonl'), '--model', 'deepseek-v3', '--gpu', 'H200', '--sim-replicas', '4', '--cache-tokens', '20000', '--goals', 'ttft', '--json');
  assert.equal(p.status, 0, p.stderr); const M = JSON.parse(p.stdout);
  assert.match(M.doctor.server.engine, /simulated: 4 replicas/); assert.ok(M.doctor.server.gap > 0.2);
  assert.ok(M.optimize.ttft.levers.some(l => l.id === 'prefix-routing'));
});

test('paths starting with ~ mean the home folder on every OS (Windows shells leave ~ to the program)', async () => {
  const { expandHome } = await import('../tools/harness-ledger.mjs');
  assert.equal(expandHome('~'), os.homedir());
  assert.equal(expandHome('~/.claude/projects'), path.join(os.homedir(), '.claude', 'projects'));
  assert.equal(expandHome('~\\.claude\\projects'), path.join(os.homedir(), '.claude\\projects'));
  assert.equal(expandHome('a/~/b'), 'a/~/b'); assert.equal(expandHome('~user/x'), '~user/x'); assert.equal(expandHome(undefined), undefined);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-')); fs.mkdirSync(path.join(home, 'traces'));
  fs.copyFileSync(path.join(DIR, 'trajectories-openai.jsonl'), path.join(home, 'traces', 't.jsonl'));
  const p = spawnSync(process.execPath, [CLI, 'suggest', '~/traces', '--no-state', '--json'], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.equal(p.status, 0, p.stderr); assert.equal(JSON.parse(p.stdout).kind, 'harness-ledger.suggest');
});
