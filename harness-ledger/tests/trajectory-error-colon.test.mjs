// A trajectory's tool result that opens with "error: …" or "Error: …" is a failed tool call. The marker regex closed
// with \b after the colon, and a word boundary between ':' and a space never holds, so these results read as successes
// and a run of them never showed up as "Retrying a failing tool" (error-loop).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { trajectories } from '../src/trajectory.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');

// one run: the agent asks for a tool, the tool answers `result`, four times, then finishes
function run(result) {
  const messages = [{ role: 'system', content: 'You are a coding agent.' }, { role: 'user', content: 'Fix the failing build.' }];
  for (let i = 0; i < 4; i++) {
    messages.push({ role: 'assistant', content: 'Trying the next branch.', tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'execute_bash', arguments: JSON.stringify({ command: `git checkout fix-${i}` }) } }] });
    messages.push({ role: 'tool', tool_call_id: `c${i}`, content: result(i) });
  }
  messages.push({ role: 'assistant', content: 'Giving up.', tool_calls: [{ id: 'f', type: 'function', function: { name: 'finish', arguments: '{}' } }] });
  return JSON.stringify({ instance_id: 'repo__x-1', model: 'claude-sonnet-4-5', resolved: false, messages });
}

test('trajectory tool results that start "error: " or "Error: " are failed tool calls', () => {
  const git = trajectories(run(i => `error: pathspec 'fix-${i}' did not match any file(s) known to git`)).calls;
  assert.deepEqual(git.slice(0, 4).map(c => c.toolCalls[0].error), [true, true, true, true]);
  const tool = trajectories(run(i => `Error: File /repo/fix-${i}.py not found`)).calls;
  assert.deepEqual(tool.slice(0, 4).map(c => c.toolCalls[0].error), [true, true, true, true]);
  // the markers that already worked still do, and ordinary output is not an error
  assert.equal(trajectories(run(() => 'Traceback (most recent call last):\n  File "x.py"')).calls[0].toolCalls[0].error, true);
  assert.equal(trajectories(run(() => 'bash: foo: command not found')).calls[0].toolCalls[0].error, true);
  assert.equal(trajectories(run(() => 'Switched to branch fix-0')).calls[0].toolCalls[0].error, false);
  assert.equal(trajectories(run(() => 'Found 0 errors in 3 files')).calls[0].toolCalls[0].error, false);
});

test('harness-ledger report: four failing git calls in a row are an error loop', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-traj-err-'));
  try {
    const f = path.join(dir, 'traj.jsonl');
    fs.writeFileSync(f, run(i => `error: pathspec 'fix-${i}' did not match any file(s) known to git`) + '\n');
    const r = spawnSync(process.execPath, [CLI, 'report', f, '--format', 'trajectory', '--json'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const loop = JSON.parse(r.stdout).byCause.find(c => c.cause === 'error-loop');
    assert.ok(loop, 'an error-loop finding');
    assert.equal(loop.findings, 2, 'the third and fourth failing calls (the first retry is fine)');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
