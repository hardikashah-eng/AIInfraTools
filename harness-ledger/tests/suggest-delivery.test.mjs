// suggest raises a suggestion once. "Raised" has to mean delivered: a Slack, Lark or Langfuse sink that was a dry run
// (no --live) or failed sent nothing, so the next run must raise the same suggestions again. Before the fix, the state
// file marked them raised either way: the documented "add --live" step then sent "0" and nothing ever reached Slack.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import * as S from '../src/suggest.mjs';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../tools/harness-ledger.mjs', import.meta.url));
const cli = async args => {
  try { const r = await run(process.execPath, [CLI, ...args]); return { code: 0, out: r.stdout }; }
  catch (e) { return { code: e.code, out: e.stdout }; }
};
// a local Slack-like webhook: answers each POST with the next status in the list, and keeps the bodies
async function hook(statuses) {
  const bodies = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', c => { b += c; });
    req.on('end', () => { bodies.push(JSON.parse(b)); res.statusCode = statuses.length > 1 ? statuses.shift() : statuses[0]; res.end(res.statusCode < 300 ? 'ok' : 'no'); });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}/hook`, bodies, close: () => new Promise(r => srv.close(r)) };
}
const tmpState = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hl-suggest-')), 'suggestions.json');
const newCount = b => Number(b.blocks[0].text.text.match(/(\d+) new$/)[1]);

test('a dry run (no --live) does not mark suggestions raised: adding --live then sends them', async () => {
  const h = await hook([200]), state = tmpState();
  try {
    const dry = await cli(['suggest', '--demo', '--state', state, '--slack', h.url, '--json']);
    assert.equal(dry.code, 0);
    const d = JSON.parse(dry.out);
    assert.ok(d.fresh.length > 0);
    assert.ok(d.sinks.some(x => /dry run: would send/.test(x)));
    assert.equal(h.bodies.length, 0, 'a dry run posts nothing');
    const live = await cli(['suggest', '--demo', '--state', state, '--slack', h.url, '--live', '--json']);
    assert.equal(live.code, 0);
    const l = JSON.parse(live.out);
    assert.equal(l.fresh.length, d.fresh.length, 'the suggestions the dry run showed are still new');
    assert.equal(h.bodies.length, 1);
    assert.equal(newCount(h.bodies[0]), d.fresh.length);
    const again = JSON.parse((await cli(['suggest', '--demo', '--state', state, '--slack', h.url, '--live', '--json'])).out);
    assert.equal(again.fresh.length, 0, 'once delivered, raised once');
    assert.equal(h.bodies.length, 1);
  } finally { await h.close(); }
});

test('a webhook that fails keeps the suggestions new: the next run delivers them', async () => {
  const h = await hook([500, 200]), state = tmpState();
  try {
    const failed = await cli(['suggest', '--demo', '--state', state, '--slack', h.url, '--live', '--json']);
    assert.equal(failed.code, 1);
    const f = JSON.parse(failed.out);
    assert.ok(f.sinks.some(x => /failed/.test(x)));
    const next = JSON.parse((await cli(['suggest', '--demo', '--state', state, '--slack', h.url, '--live', '--json'])).out);
    assert.equal(next.fresh.length, f.fresh.length);
    assert.equal(h.bodies.length, 2);
    assert.equal(newCount(h.bodies[1]), f.fresh.length);
  } finally { await h.close(); }
});

test('unraise restores what triage overwrote: never raised, or raised before at a smaller effect', () => {
  const st = { version: 1, items: {}, feedback: [] };
  const a = { id: 'a', change: 'x', scope: 'all', title: 'A', effects: { cost: -0.2 } }, b = { id: 'b', change: 'y', scope: 'all', title: 'B', effects: { cost: -0.1 } };
  S.triage([a, b], st, { now: 100 });
  const grown = { ...b, effects: { cost: -0.3 } }, T = S.triage([a, grown], st, { now: 200 });
  assert.deepEqual(T.fresh.map(s => s.id), ['b']);
  S.unraise(st, T);
  assert.equal(st.items.b.raisedAt, 100); assert.equal(st.items.b.raisedStrength, 0.1);
  const st2 = { version: 1, items: {}, feedback: [] }, T2 = S.triage([a], st2, { now: 100 });
  S.unraise(st2, T2);
  assert.ok(!('raisedAt' in st2.items.a) && !('raisedStrength' in st2.items.a));
  assert.deepEqual(S.triage([a], st2, { now: 150 }).fresh.map(s => s.id), ['a']);
});
