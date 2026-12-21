// A subagent session takes its parent's outcome (FORMATS.md), but it is part of the parent's task, not a task of its
// own: one resolved task with two subagents is one success, and cost per successful task is the spend over one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeCode } from '../src/importers.mjs';
import { call } from '../src/record.mjs';
import * as L from '../src/ledger.mjs';

const { ledger, text } = L;
import { exactCaps, perResolved } from '../src/economics.mjs';
import { html } from '../src/html.mjs';

const J = JSON.stringify;
const turn = (sid, ts, n, side) => ({ type: 'assistant', sessionId: sid, timestamp: ts, requestId: `r${n}`, ...(side ? { isSidechain: true, agentId: side } : {}),
  message: { id: `m${n}`, model: 'claude-sonnet-4-5-20250929', content: [], usage: { input_tokens: 1000, output_tokens: 100 } } });
// s1: two main turns and two subagents (resolved); s2: one turn (failed)
const transcript = [turn('s1', '2026-11-01T10:00:00Z', 1), turn('s1', '2026-11-01T10:00:05Z', 2, 'agent-a'), turn('s1', '2026-11-01T10:00:06Z', 3, 'agent-b'),
  turn('s1', '2026-11-01T10:00:09Z', 4), turn('s2', '2026-11-01T11:00:00Z', 5)].map(J).join('\n');

test('subagents are part of their parent\'s task: one success, not three', () => {
  const r = ledger(claudeCode(transcript), { outcomes: new Map([['s1', 'success'], ['s2', 'failure']]) }), o = r.report.outcomes, t = r.report.totals;
  assert.equal(t.sessions, 4, 'still four sessions');
  assert.deepEqual([o.successes, o.failures, o.unknown], [1, 1, 0]);
  assert.ok(Math.abs(o.costPerSuccess - t.cost) < 1e-12, 'cost per successful task is the whole spend over one success');
  assert.ok(Math.abs(o.costOnSuccess - 4 * o.costOnFailure) < 1e-12, 'the resolved task carries its subagents\' cost');
  assert.equal(r.report.byHarness[0].successes, 1);
  assert.match(text(r.report), /outcomes: 1 succeeded, 1 failed/);
  assert.match(html(r.report), /1 succeeded, 1 failed/);
  const p = perResolved(r.report); assert.equal(p.tasks, 2); assert.equal(p.successRate, 0.5);
});

test('a session with no outcome of its own still counts once, under its parent\'s task', () => {
  const r = ledger(claudeCode(transcript), {}), o = r.report.outcomes;
  assert.deepEqual([o.successes, o.failures, o.unknown], [0, 0, 2]);
  assert.deepEqual(L.tasksOf(r.calls).map(x => [x.task, x.sessions.size]), [['claude-code|s1', 3], ['claude-code|s2', 1]]);
});

test('nested subagents and a missing parent: the task is the top-level session', () => {
  const c = (session, parent, outcome) => call({ t: 1, harness: 'codex', session, parent, id: session, input: 1, output: 1, outcome });
  const ts = L.tasksOf([c('root', null, 'success'), c('child', 'root'), c('grandchild', 'child'), c('orphan', 'gone', 'failure')]);
  assert.deepEqual(ts.map(x => [x.task, [...x.sessions.keys()].length, x.outcome]), [['codex|root', 3, 'success'], ['codex|gone', 1, 'failure']]);
});

test('step caps count successes per task, and a subagent past the cap loses its task', () => {
  const calls = [];
  const add = (session, n, { parent, outcome, t0 }) => { for (let i = 0; i < n; i++) calls.push(call({ t: t0 + i, harness: 'h', session, parent, id: `${session}-${i}`, input: 1, output: 1, outcome })); };
  add('ok', 5, { outcome: 'success', t0: 0 }); add('ok-sub', 12, { parent: 'ok', outcome: 'success', t0: 100 });
  add('fail', 40, { outcome: 'failure', t0: 1000 });
  for (const c of calls) c.cost = 1;
  const caps = exactCaps(calls, [10, 20]);
  assert.deepEqual(caps.map(c => [c.cap, c.successesLost, c.rateLossPts]), [[10, 1, 50], [20, 0, 0]], 'one task succeeded, so one success to lose');
  assert.equal(caps[1].costPerResolved, 5 + 12 + 20);
});
