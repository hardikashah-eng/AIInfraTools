// hybrid lint: ignore_keys in the rules file is honoured for resource attributes as it is for span attributes. Before
// the fix, a resource's enduser.id (or user.id, user.email…) was still reported as privacy/user-id after the rules file
// listed it, so `hybrid lint --fail --strict` failed a trace whose owner had already accepted that attribute, while the
// same key on a span was skipped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { lint } from '../src/lint.mjs';

const cli = fileURLToPath(new URL('../tools/hybrid.mjs', import.meta.url));
const A = o => Object.entries(o).map(([key, v]) => ({ key, value: { stringValue: v } }));
const V = 'https://opentelemetry.io/schemas/1.37.0';
const trace = resource => ({ resourceSpans: [{ resource: { attributes: A(resource) }, scopeSpans: [{ schemaUrl: V, spans: [
  { traceId: 't1', spanId: 's1', name: 'GET /v1/models', startTimeUnixNano: '1000', endTimeUnixNano: '2000', attributes: A({ 'enduser.id': 'e1' }) }] }] }] });
const userIds = r => r.findings.filter(f => f.rule === 'privacy/user-id').map(f => f.message);

test('ignore_keys skips a resource attribute\'s user-id finding, as it does a span attribute\'s', () => {
  const t = trace({ 'service.name': 'gw', site: 'dc1', 'enduser.id': 'e1' });
  const before = lint([t]).findings.filter(f => f.rule === 'privacy/user-id');
  assert.deepEqual(before.map(f => [f.attribute, f.count]), [['enduser.id', 2]], 'reported without ignore_keys: the resource and the span');
  const r = lint([t], { ignore_keys: ['enduser.id'] });
  assert.deepEqual(r.findings, []);
  assert.deepEqual(r.counts, { error: 0, warning: 0, note: 0 });
});

test('ignore_keys names keys: another user key on the resource is still reported', () => {
  const r = lint([trace({ 'service.name': 'gw', site: 'dc1', 'enduser.id': 'e1', 'user.email': 'x' })], { ignore_keys: ['enduser.id'] });
  assert.deepEqual(userIds(r), ['gw: the resource records user.email']);
});

test('ignore_keys skips the value scan of a nested resource key too, and only that key', () => {
  const t = { resourceSpans: [{ resource: { attributes: [...A({ 'service.name': 'gw', site: 'dc1' }),
    { key: 'owner', value: { kvlistValue: { values: A({ email: 'ops@example.org', team: 'ml-ops@example.org' }) } } }] },
  scopeSpans: [{ schemaUrl: V, spans: [{ traceId: 't1', spanId: 's1', name: 'x', startTimeUnixNano: '1', endTimeUnixNano: '2' }] }] }] };
  const r = lint([t], { ignore_keys: ['owner.email'] });
  assert.deepEqual(r.findings.map(f => `${f.rule} ${f.attribute}`), ['privacy/pii owner.team']);
});

test('hybrid lint --fail --strict passes once the rules file ignores the resource key', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-ignore-'));
  try {
    const input = path.join(dir, 'trace.json'), rules = path.join(dir, 'rules.json');
    fs.writeFileSync(input, JSON.stringify(trace({ 'service.name': 'gw', site: 'dc1', 'enduser.id': 'e1' })));
    fs.writeFileSync(rules, JSON.stringify({ ignore_keys: ['enduser.id'] }));
    const p = spawnSync(process.execPath, [cli, 'lint', '--input', input, '--rules', rules, '--fail', '--strict'], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stdout + p.stderr);
    assert.match(p.stdout, /0 errors, 0 warnings, 0 notes/);
    assert.doesNotMatch(p.stdout, /privacy\/user-id/);
    const q = spawnSync(process.execPath, [cli, 'lint', '--input', input, '--fail', '--strict'], { encoding: 'utf8' });
    assert.equal(q.status, 3, 'without the rules file the user id still fails a strict run');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
