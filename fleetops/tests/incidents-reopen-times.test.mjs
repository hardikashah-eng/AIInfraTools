// A reopened incident starts a new cycle: the times of the acknowledgement, mitigation and resolution it reopened from
// no longer describe it. Before the fix, state() kept resolvedAt across a reopen, so the postmortem of an incident that
// was resolved, reopened and is open (or mitigated) again read "Duration to resolution" up to the undone resolution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import * as Inc from '../src/incidents.mjs';

const diag = { t: 4600, id: 'inc-r', incident: { symptom: 'job-failures', from: 1000, to: 4600, failures: 150 }, confidence: 'high', hypotheses: [] };
const row = (md, name) => (md.split('\n').find(l => l.startsWith(`| ${name}`)) || '');

function reopened() {
  const s = new MemStore();
  s.append('incident', [diag]); Inc.open(s, diag, { now: 5000 });
  Inc.transition(s, 'inc-r', 'acknowledge', { by: 'ana', now: 5100 });
  Inc.transition(s, 'inc-r', 'mitigate', { by: 'ana', now: 5200 });
  Inc.transition(s, 'inc-r', 'resolve', { by: 'ana', now: 5300 });
  Inc.transition(s, 'inc-r', 'reopen', { by: 'bo', note: 'came back', now: 6000 });
  return s;
}

test('a reopen clears the earlier acknowledged, mitigated and resolved times; the events keep them', () => {
  const s = reopened(), st = Inc.state(s, 'inc-r');
  assert.equal(st.status, 'open');
  assert.deepEqual([st.acknowledgedAt, st.mitigatedAt, st.resolvedAt], [undefined, undefined, undefined]);
  assert.equal(st.openedAt, 5000, 'first opened stays');
  assert.deepEqual(st.events.map(e => e.event), ['opened', 'acknowledged', 'mitigated', 'resolved', 'reopened']);
});

test('postmortem of a reopened, still open incident does not time a resolution that was undone', () => {
  const md = Inc.postmortem(reopened(), 'inc-r');
  assert.match(row(md, 'Status'), /\| open \|/);
  assert.doesNotMatch(md, /Duration to resolution/);
  assert.match(row(md, 'Duration to end of window'), /\| 60 min \|/); // 1000 → 4600, the detection window
});

test('reopened then mitigated: duration to the new mitigation; resolved again: to the new resolution', () => {
  const s = reopened();
  Inc.transition(s, 'inc-r', 'mitigate', { by: 'bo', now: 8200 });
  let md = Inc.postmortem(s, 'inc-r');
  assert.match(row(md, 'Status'), /\| mitigated \|/);
  assert.match(row(md, 'Duration to mitigation'), /\| 120 min \|/); // 1000 → 8200
  Inc.transition(s, 'inc-r', 'resolve', { by: 'bo', now: 9400 });
  md = Inc.postmortem(s, 'inc-r');
  assert.match(row(md, 'Duration to resolution'), /\| 140 min \|/); // 1000 → 9400
});
