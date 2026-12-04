import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sseEvents } from './path-lab.mjs';

const cli = fileURLToPath(new URL('./path-lab.mjs', import.meta.url));
const aiinfra = fileURLToPath(new URL('../../bin/aiinfra.mjs', import.meta.url));
const THRESHOLD_MS = 100;

test('SSE parser separates complete frames through fragmented bytes and CRLF', async () => {
  const enc = new TextEncoder();
  const payload = enc.encode(': heartbeat\r\ndata: {"content":"π"}\r\n\r\ndata: line one\ndata:line two\n\ndata: [DONE]\n\ndata: incomplete');
  const chunks = Array.from(payload, byte => Uint8Array.of(byte));
  const seen = [];
  for await (const e of sseEvents(chunks)) seen.push(e);
  assert.deepEqual(seen, ['{"content":"π"}', 'line one\nline two', '[DONE]']);
});

test('CPU lab entry point establishes engine, delivery, fallback and incomplete evidence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'path-lab-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'evidence.json');
  execFileSync(process.execPath, [cli, '--out', out], { timeout: 13000 });
  const { requests } = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(requests.map(r => r.id), ['baseline', 'engine-delay', 'relay-delay', 'fallback', 'missing']);
  const [baseline, engine, delivery, fallback, missing] = requests;
  const [baseAttempt] = baseline.attempts;
  for (const r of [engine, delivery, fallback, missing]) {
    assert.ok(r.clientFirstContentMs > THRESHOLD_MS, r.id);
  }
  assert.ok(engine.attempts[0].engineFirstContentMs - baseAttempt.engineFirstContentMs > THRESHOLD_MS / 2);
  assert.ok(engine.attempts[0].deliveryMs < engine.attempts[0].engineFirstContentMs);
  assert.ok(delivery.attempts[0].deliveryMs - baseAttempt.deliveryMs > THRESHOLD_MS / 2);
  assert.ok(delivery.attempts[0].engineFirstContentMs < delivery.attempts[0].deliveryMs);
  assert.deepEqual(fallback.attempts.map(({ site, outcome }) => [site, outcome]),
    [['site-a', 'failed'], ['site-b', 'succeeded']]);
  assert.ok(fallback.attempts[0].elapsedMs > THRESHOLD_MS);
  assert.ok(fallback.attempts[1].elapsedMs < fallback.attempts[0].elapsedMs);
  assert.equal(fallback.attempts[0].engineFirstContentMs, undefined);
  assert.equal(missing.attempts[0].engineFirstContentMs, undefined);
  assert.equal(missing.attempts[0].deliveryMs, undefined);

  const report = JSON.parse(execFileSync(process.execPath, [aiinfra, 'hybrid', 'diagnose', '--input', out],
    { encoding: 'utf8', timeout: 6000 }));
  assert.deepEqual(report.paths.map(r => [r.id, r.diagnosis]), [
    ['baseline', 'no-large-component'], ['engine-delay', 'engine'], ['relay-delay', 'delivery'],
    ['fallback', 'fallback'], ['missing', 'unknown'],
  ]);
  const diagnosedFallback = report.paths[3];
  assert.equal(diagnosedFallback.attempts[0].replica, 'site-a-mock');
  assert.equal(diagnosedFallback.attempts[0].engineFirstContentMs, null);
  assert.equal(diagnosedFallback.attempts[1].replica, 'site-b-mock');
  assert.equal(diagnosedFallback.attempts[1].engineFirstContentMs, fallback.attempts[1].engineFirstContentMs);
});
