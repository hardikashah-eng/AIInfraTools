// --tasks-per-day N plans the economics for N tasks a day. A subagent's session is part of its parent's task, so the
// trace's own volume is its tasks a day: asking for the volume the trace already has must not change the bill. Before,
// the trace's sessions a day (subagents included) stood in for its tasks, and a trace whose tasks each ran two
// subagents was planned at a third of the volume asked for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeCode } from '../src/importers.mjs';
import { ledger } from '../src/ledger.mjs';
import { economics } from '../src/economics.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');

// two days, three tasks a day; each task is a main session with four calls and two subagents with three calls each
function transcript() {
  const lines = [], t0 = Date.parse('2026-12-01T09:00:00Z');
  let n = 0;
  for (let d = 0; d < 2; d++) for (let k = 0; k < 3; k++) {
    const sid = `task-${d}-${k}`, base = t0 + d * 86400e3 + k * 3600e3;
    const turn = (side, i) => lines.push(JSON.stringify({ type: 'assistant', sessionId: sid, ...(side ? { isSidechain: true, agentId: side } : {}), uuid: `u${n}`, requestId: `r${n}`,
      timestamp: new Date(base + i * 60e3).toISOString(), message: { id: `m${n++}`, model: 'claude-sonnet-4-5-20250929', stop_reason: 'end_turn', content: [],
        usage: { input_tokens: 2000, cache_read_input_tokens: 10000, cache_creation_input_tokens: 500, output_tokens: 400 } } }));
    for (let i = 0; i < 4; i++) turn(null, i);
    for (const a of ['agent-a', 'agent-b']) for (let i = 0; i < 3; i++) turn(a, 10 + i);
  }
  return lines.join('\n') + '\n';
}

test('--tasks-per-day at the trace\'s own tasks a day leaves the volume and the bill as measured', () => {
  const { calls, report } = ledger(claudeCode(transcript()));
  assert.equal(report.totals.sessions, 18, 'six tasks, each with two subagent sessions');
  const measured = economics(calls, report, { days: 2 }), planned = economics(calls, report, { days: 2, tasksPerDay: 3 });
  assert.equal(planned.volume.scale, 1, 'three tasks a day is what the trace has');
  assert.ok(Math.abs(planned.volume.apiMonthly - measured.volume.apiMonthly) < 1e-9, 'the same monthly bill');
  assert.equal(planned.volume.callsPerDay, 30);
  const tenfold = economics(calls, report, { days: 2, tasksPerDay: 30 });
  assert.ok(Math.abs(tenfold.volume.scale - 10) < 1e-12, 'thirty tasks a day is ten times the trace');
  assert.ok(Math.abs(tenfold.volume.apiMonthly - 10 * measured.volume.apiMonthly) < 1e-9);
});

test('harness-ledger economics --tasks-per-day: the CLI plans for tasks, not sessions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-tasks-per-day-')), f = path.join(dir, 'trace.jsonl');
  try {
    fs.writeFileSync(f, transcript());
    const run = extra => {
      const r = spawnSync(process.execPath, [CLI, 'economics', f, '--days', '2', ...extra, '--json'], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      return JSON.parse(r.stdout).volume;
    };
    const base = run([]), same = run(['--tasks-per-day', '3']);
    assert.equal(same.scale, 1);
    assert.ok(Math.abs(same.apiMonthly - base.apiMonthly) < 1e-9, `${same.apiMonthly} vs ${base.apiMonthly}`);
    assert.equal(same.sessionsPerDay, 9, 'nine sessions a day: three tasks, each with two subagents');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
