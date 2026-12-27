// Prompt lint and the prefix-cache doctor read "id" as a prefix (req, msg, run, sess, trace, span, call, chatcmpl), a
// dash or underscore and a random part. An English word or a tool name after that prefix (call-center, run_command,
// trace-driven) is the same on every call, so it is no id; real ids still are, with or without a digit in them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lintTemplate, lintRequest } from '../src/lint.mjs';
import { segments, parseRequests, diagnoseRequests } from '../src/doctor.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const STATIC = 'Policy text that never changes. '.repeat(400);
const WORDS = 'You are a call-center assistant. Use the run_command tool for shell work and the trace-driven runbooks; ' +
  'span-level detail is in the sess_summary tool, msg-format rules below.';

test('words after an id prefix are not ids: prose and tool names in a template pass', () => {
  assert.deepEqual(lintTemplate(`${WORDS} ${STATIC} {{ question }}`).issues, []);
});

test('real ids are still flagged: with a digit, or a long random part without one', () => {
  for (const id of ['req_011CSHoEeqs5C35K2UUqR7Fy', 'msg_01XFDUDYJgAACzvnptvVoYEL', 'call_abc123', 'chatcmpl-B9MBs8CjcvOU2jLn4n570S5qMJKcT',
    'run_KqWzXyPtRbLmNoVa', 'trace_abcdef123456']) {
    const kinds = lintTemplate(`Context ${id}. ${STATIC}`).issues.map(i => `${i.issue}:${i.kind}`);
    assert.deepEqual(kinds, ['dynamic-value:id'], id);
  }
});

test('request bodies: a tool named run_command is no id in the tool definitions', () => {
  const req = { system: [{ type: 'text', text: STATIC, cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'hi' }],
    tools: [{ name: 'run_command', description: 'Runs a call-center script' }, { name: 'call_function', description: 'x' }] };
  assert.deepEqual(lintRequest(req).issues, []);
  assert.deepEqual(segments(req).filter(s => s.kind !== 'message').map(s => s.dynamic), [[], []]);
});

test('the doctor\'s template lint does not ask to move a tool name to the end of the prompt', () => {
  const req = { model: 'm', tools: [{ name: 'run_command' }], messages: [{ role: 'system', content: WORDS }, { role: 'user', content: 'hi' }] };
  const R = diagnoseRequests(parseRequests(JSON.stringify({ t: 1, session: 's', request: req }) + '\n'));
  assert.deepEqual(R.templates.flatMap(t => t.issues), []);
  // a system prompt edited from one tool name to another is an edit, not a changing value
  const sys = content => ({ model: 'm', messages: [{ role: 'system', content }, { role: 'user', content: 'hi' }] });
  const lines = [sys('Use the run_command tool.'), sys('Use the run_commands tool.')].map((r, i) => JSON.stringify({ t: i + 1, session: 'e', request: r }));
  assert.deepEqual(diagnoseRequests(parseRequests(lines.join('\n'))).byCause.map(c => c.cause), ['system-edited']);
});

test('CLI: lint --fail passes a prompt whose only "ids" are words', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-words-'));
  fs.writeFileSync(path.join(dir, 'support.md'), `${WORDS} ${STATIC} User: {question}`);
  const p = spawnSync(process.execPath, [CLI, 'lint', dir, '--fail', '--json'], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stdout + p.stderr);
  assert.equal(JSON.parse(p.stdout).issues, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});
