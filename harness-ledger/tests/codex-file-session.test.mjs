// A Codex rollout with no session_meta line takes its session id from the file name,
// rollout-YYYY-MM-DDThh-mm-ss-<uuid>.jsonl. A UUID whose first segments are all digits must stay whole: before, the
// timestamp pattern ran on into it, so two sessions could share a truncated id and their calls merge in the report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codex } from '../src/importers.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const J = JSON.stringify;
// one model turn, no session_meta (a file cut short, or written by a tool that leaves it out)
const rollout = (ts, model = 'gpt-5-codex') => [
  { timestamp: ts, type: 'turn_context', payload: { model } },
  { timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: {
    last_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 100 }, total_token_usage: { input_tokens: 1000, output_tokens: 100 } } } },
].map(J).join('\n') + '\n';
const A = '12345678-1234-4abc-9def-0123456789ab', B = '87654321-4321-4abc-9def-0123456789ab';

test('a rollout file name keeps a UUID whose leading segments are all digits', () => {
  const c = codex(rollout('2025-05-07T17:24:22Z'), { file: `/x/sessions/2025/05/07/rollout-2025-05-07T17-24-21-${A}.jsonl` });
  assert.equal(c.length, 1);
  assert.equal(c[0].session, A);
});

test('names that read right before still do', () => {
  const s = f => codex(rollout('2026-11-01T10:00:00Z'), { file: f })[0].session;
  assert.equal(s('rollout-2026-11-01T10-00-00-cx.jsonl'), 'cx');
  assert.equal(s('codex/rollout-2026-11-24T17-00-00-demo-codex-1.jsonl'), 'demo-codex-1');
  assert.equal(s('rollout-2025-05-07T17-24-21-0196a3f2-7c1e-7d2a-8b3c-4d5e6f708192.jsonl'), '0196a3f2-7c1e-7d2a-8b3c-4d5e6f708192');
  assert.equal(s('rollout-2025-05-07T17:24:21-abc.jsonl'), 'abc');
  assert.equal(s('rollout-2026-x.jsonl'), 'x', 'a name without the full timestamp reads as before');
  assert.equal(s('other.jsonl'), 'unknown');
});

test('two sessions whose ids differ only in their digit segments stay two sessions through the CLI', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hl-codex-'));
  try {
    writeFileSync(join(dir, `rollout-2025-05-07T17-24-21-${A}.jsonl`), rollout('2025-05-07T17:24:22Z'));
    writeFileSync(join(dir, `rollout-2025-05-08T09-00-00-${B}.jsonl`), rollout('2025-05-08T09:00:01Z'));
    const imp = spawnSync(process.execPath, [CLI, 'import', dir], { encoding: 'utf8' });
    assert.equal(imp.status, 0, imp.stderr);
    const calls = imp.stdout.trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(calls.map(c => c.session).sort(), [A, B]);
    const rep = spawnSync(process.execPath, [CLI, 'report', dir, '--json'], { encoding: 'utf8' });
    assert.equal(rep.status, 0, rep.stderr);
    const r = JSON.parse(rep.stdout);
    assert.equal(r.totals.calls, 2, 'one call per session, none merged away');
    assert.equal(r.totals.sessions, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
