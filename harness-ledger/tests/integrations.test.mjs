// Integrations: the Claude Code hook and status line, and the LiteLLM gateway linter (its Python tests run here too
// when python3 is on the path).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demoInputs } from '../src/demo.mjs';
import { demoRequests } from '../src/workload-demo.mjs';
import { parseRequests, diagnoseRequests } from '../src/doctor.mjs';
import { analyze, message, live, handle, settingsSnippet, THRESHOLDS } from '../integrations/claude-code/aiinfra-hook.mjs';
import { line, statusFor } from '../integrations/claude-code/aiinfra-statusline.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK = path.join(ROOT, 'integrations/claude-code/aiinfra-hook.mjs'), STATUS = path.join(ROOT, 'integrations/claude-code/aiinfra-statusline.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cc-'));
const transcript = () => { const d = tmp(), f = path.join(d, 'sess-1.jsonl'); fs.writeFileSync(f, demoInputs().files.find(x => x.name.startsWith('claude-code')).text); return f; };

test('Claude Code hook: analyze a transcript, the summary worth showing, live warnings once each', () => {
  const f = transcript(), A = analyze(f);
  assert.ok(A.calls > 10 && A.hit > 0.5 && A.missed.tokens > 0 && A.expired.tokens > 0 && A.bloat.tools.Read > 0);
  const m = message(A, { transcript: f });
  assert.match(m, /^aiinfra: \d+% of input came from cache; .*cache miss.*pause.*oversized tool output \(mostly Read\)/); assert.ok(m.includes(JSON.stringify(f)));
  assert.equal(message(A, { thresholds: { ...THRESHOLDS, minTokens: 1e12 } }), null, 'a small session says nothing');
  assert.equal(message(null), null);
  assert.equal(message({ ...A, missed: { count: 0, tokens: 0 }, expired: { count: 0, tokens: 0 }, bloat: { tokens: 0, tools: {} } }), null, 'nothing to say');
  const seen = [];
  const w1 = live(A, seen); assert.match(w1, /cache miss re-sent/); assert.match(w1, /\/compact first/); assert.match(w1, /Read returned more than/);
  assert.equal(live(A, seen), null, 'each warning once per session');
  const sub = path.join(path.dirname(f), 'sess-1', 'subagents'); fs.mkdirSync(sub, { recursive: true }); fs.copyFileSync(f, path.join(sub, 'agent-1.jsonl'));
  assert.ok(analyze(f).calls >= A.calls, 'subagent transcripts beside it are read');
  fs.writeFileSync(path.join(path.dirname(f), 'empty.jsonl'), '{"type":"user"}\n'); assert.equal(analyze(path.join(path.dirname(f), 'empty.jsonl')), null);
});

test('Claude Code hook: SessionEnd keeps the summary, the next SessionStart shows it once, Stop warns as it happens', () => {
  const f = transcript(), dir = tmp();
  assert.equal(handle({ hook_event_name: 'SessionEnd', session_id: 's1', transcript_path: f, cwd: '/p' }, { dir }), null);
  const kept = JSON.parse(fs.readFileSync(path.join(dir, 'last.json'), 'utf8')); assert.equal(kept.session, 's1'); assert.ok(kept.message);
  const row = JSON.parse(fs.readFileSync(path.join(dir, 'sessions.jsonl'), 'utf8')); assert.equal(row.cwd, '/p'); assert.ok(row.avoidable > 0); assert.ok(!('findings' in row));
  assert.equal(handle({ hook_event_name: 'SessionStart', session_id: 's1' }, { dir }), null, 'not shown back to the same session');
  const shown = handle({ hook_event_name: 'SessionStart', session_id: 's2' }, { dir }); assert.match(shown.systemMessage, /^aiinfra \(last session\):/);
  assert.equal(handle({ hook_event_name: 'SessionStart', session_id: 's3' }, { dir }), null, 'shown once');
  const stop = handle({ hook_event_name: 'Stop', session_id: 's/1', transcript_path: f }, { dir }); assert.match(stop.systemMessage, /^aiinfra: /);
  assert.equal(handle({ hook_event_name: 'Stop', session_id: 's/1', transcript_path: f }, { dir }), null);
  assert.ok(fs.existsSync(path.join(dir, 'live', 's_1.json')));
  for (const ev of ['SessionEnd', 'Stop']) assert.equal(handle({ hook_event_name: ev, transcript_path: '/nope.jsonl' }, { dir }), null);
  assert.equal(handle({ hook_event_name: 'PreToolUse' }, { dir }), null);
  assert.equal(handle({ hook_event_name: 'SessionStart', session_id: 'x' }, { dir: tmp() }), null);
  const S = settingsSnippet('/opt/a b/aiinfra-hook.mjs');
  assert.equal(S.hooks.SessionEnd[0].hooks[0].command, 'node "/opt/a b/aiinfra-hook.mjs"'); assert.equal(S.hooks.Stop[0].hooks[0].async, true);
  assert.equal(S.statusLine.command, 'node "/opt/a b/aiinfra-statusline.mjs"');
});

test('Claude Code hook and status line as Claude Code runs them: JSON on stdin, JSON or a line on stdout, never an error', () => {
  const f = transcript(), env = { ...process.env, AIINFRA_STATE: tmp() };
  const run = (script, input, args = []) => spawnSync(process.execPath, [script, ...args], { input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8', env });
  let p = run(HOOK, { hook_event_name: 'SessionEnd', session_id: 'a', transcript_path: f }); assert.equal(p.status, 0); assert.equal(p.stdout, '');
  p = run(HOOK, { hook_event_name: 'SessionStart', session_id: 'b' }); assert.equal(p.status, 0); assert.ok(JSON.parse(p.stdout).systemMessage);
  p = run(HOOK, 'not json'); assert.equal(p.status, 0); assert.equal(p.stdout, ''); assert.equal(p.stderr, '');
  p = run(HOOK, '', ['--print-settings']); assert.ok(JSON.parse(p.stdout).hooks.SessionStart);
  p = run(STATUS, { transcript_path: f }); assert.match(p.stdout, /^cache \d+% · re-sent \S+ · tool output \+\S+ · ~\$\d+\.\d\d avoidable\n$/);
  const again = run(STATUS, { transcript_path: f }); assert.equal(again.stdout, p.stdout, 'cached by size');
  assert.equal(run(STATUS, {}).stdout, 'cache –\n'); assert.equal(run(STATUS, 'junk').stdout, 'cache –\n');
  assert.equal(line(null), 'cache –');
  assert.equal(line({ hit: null, missed: { tokens: 0 }, expired: { tokens: 0 }, bloat: { tokens: 0 }, avoidableCost: 0 }), 'cache –');
  assert.equal(statusFor({ transcript_path: '/no/such' }), 'cache –');
});

test('LiteLLM linter: its Python tests pass, and it names the same prefix breaks as the doctor on the same requests', { skip: spawnSync('python3', ['--version']).status !== 0 && 'no python3' }, () => {
  const dir = path.join(ROOT, 'integrations/litellm');
  const t = spawnSync('python3', ['-m', 'unittest', 'discover', '-s', dir, '-p', 'test_*.py'], { encoding: 'utf8', cwd: dir });
  assert.equal(t.status, 0, t.stderr.slice(-2000));
  const lines = demoRequests().map(x => JSON.stringify(x)).join('\n');
  const py = `import sys, json, collections\nsys.path.insert(0, ${JSON.stringify(dir)})\nimport aiinfra_prefix_lint as L\nlint = L.PrefixLint(log_file="")\nlint.metrics = None\nc = collections.Counter()\nfor line in sys.stdin:\n    o = json.loads(line)\n    body = dict(o["request"], metadata={"session_id": o["session"]})\n    for e in lint.observe(body):\n        if e["kind"] == "prefix-break": c[e["cause"]] += 1\nprint(json.dumps(c))`;
  const p = spawnSync('python3', ['-c', py], { input: lines, encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr);
  const doc = Object.fromEntries(diagnoseRequests(parseRequests(lines)).byCause.map(c => [c.cause, c.count]));
  assert.deepEqual(JSON.parse(p.stdout), doc);
});
