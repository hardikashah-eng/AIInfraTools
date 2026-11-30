// Prompt lint: per-call values before static text, literals pasted into a prefix, missing cache breakpoints.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lintTemplate, lintRequest, lintFile, lintReport, lintText, lintMarkdown } from '../src/lint.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const STATIC = 'Policy text that never changes. '.repeat(400);

test('templates: per-call variables early, any variable before a lot of static text, literals; the tail is fine', () => {
  const t = lintTemplate(`Today is {{ current_date }}. User: {user_name}. Context: \${ctx.docs} ${STATIC} Built 2026-11-29T10:00Z, run 3f2a1b4c-1111-2222-3333-444455556666. ${STATIC} Now: <%= now %> {{ question }}`);
  const kinds = t.issues.map(i => `${i.issue}:${i.name || i.kind}`);
  assert.deepEqual(kinds, ['dynamic-variable:current_date', 'dynamic-variable:user_name', 'variable-early:ctx.docs', 'dynamic-value:timestamp', 'dynamic-value:uuid']);
  assert.ok(t.issues[0].at < 0.01 && t.issues[0].staticAfter > 6000);
  assert.ok(t.issues.find(i => i.kind === 'timestamp').at > 0.4);
  assert.equal(lintTemplate(`${STATIC} The user asks: {{ question }} at {{ now }}`).issues.length, 0, 'per-call values at the end are where they belong');
  assert.equal(lintTemplate('').issues.length, 0);
  assert.equal(lintTemplate(`Version 1.2.3 released; meet at 10:30. ${STATIC}`).issues.length, 0, 'numbers and clock times alone are not flagged');
  assert.equal(lintTemplate(`{% now 'utc' %} ${STATIC}`).issues[0].issue, 'dynamic-variable');
  assert.equal(lintTemplate(`{tone} ${'x'.repeat(100)}`, { staticAfter: 10 }).issues[0].issue, 'variable-early');
  assert.equal(lintTemplate('{"a": 1} json-ish {not a var because spaced }').issues.length, 0);
});

test('request bodies: literals in the system prompt and tools, variables in it, Anthropic requests without a breakpoint', () => {
  const a = lintRequest({ system: `Now: 2026-11-29 ${STATIC}`, messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(a.issues.map(i => i.issue), ['dynamic-value', 'no-cache-breakpoint']); assert.equal(a.issues[0].segment, 'system');
  const b = lintRequest({ system: [{ type: 'text', text: STATIC, cache_control: { type: 'ephemeral' } }], messages: [] });
  assert.equal(b.issues.length, 0);
  const c = lintRequest({ messages: [{ role: 'system', content: `Hello {{user_name}}. ${STATIC}` }, { role: 'user', content: 'x' }], tools: [{ name: 't', description: 'trace_abcdef123456 tool' }] });
  assert.deepEqual(c.issues.map(i => `${i.issue}:${i.segment}`).sort(), ['dynamic-value:tools', 'dynamic-variable:system']);
  assert.equal(lintFile('reqs.json', JSON.stringify([{ messages: [{ role: 'user', content: 'a' }] }, { request: { system: 'x', messages: [] } }, 5])).length, 2);
  assert.equal(lintFile('bad.json', '{nope')[0].issues[0].issue, 'unreadable');
  assert.equal(lintFile('p.txt', 'plain')[0].issues.length, 0);
});

test('report, text and Markdown; the CLI walks folders, --fail exits 3', () => {
  const R = lintReport([lintTemplate(`{{ now }} ${STATIC}`, { file: 'a.md' }), lintTemplate('fine', { file: 'b.md' })]);
  assert.equal(R.files, 2); assert.equal(R.withIssues, 1); assert.ok(R.results[0].issues[0].fix);
  assert.match(lintText(R), /a\.md .*\n {2}dynamic-variable/); assert.match(lintMarkdown(R), /\| `a\.md` \| dynamic-variable \| \{now\}/);
  assert.match(lintMarkdown(lintReport([lintTemplate('fine', { file: 'b.md' })])), /no cache-breaking layout/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-'));
  fs.mkdirSync(path.join(dir, 'prompts')); fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'prompts', 'sys.j2'), `Today is {{ today }}. ${STATIC}`);
  fs.writeFileSync(path.join(dir, 'prompts', 'req.json'), JSON.stringify({ system: STATIC, messages: [] }));
  fs.writeFileSync(path.join(dir, 'prompts', 'code.py'), `x = "{{ today }} ${STATIC}"`);
  fs.writeFileSync(path.join(dir, 'node_modules', 'x.md'), '{{ now }} ' + STATIC);
  let p = spawnSync(process.execPath, [CLI, 'lint', dir, '--json'], { encoding: 'utf8' });
  const J = JSON.parse(p.stdout); assert.equal(J.files, 2); assert.equal(J.issues, 2);
  p = spawnSync(process.execPath, [CLI, 'lint', dir, '--fail'], { encoding: 'utf8' }); assert.equal(p.status, 3); assert.match(p.stdout, /sys\.j2/);
  p = spawnSync(process.execPath, [CLI, 'lint', path.join(dir, 'prompts', 'code.py'), '--md'], { encoding: 'utf8' }); assert.equal(p.status, 0); assert.match(p.stdout, /dynamic-variable/);
  assert.equal(spawnSync(process.execPath, [CLI, 'lint'], { encoding: 'utf8' }).status, 2);
});
