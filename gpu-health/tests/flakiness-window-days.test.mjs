// GET /api/flakiness?days=N on the approval server: N is whole days from 1 to MAX_WINDOW_DAYS, or a 400 that says so.
// Before, days=-5 answered 200 with a window ending before it started, days=0.5 a 400 "Cannot read properties of
// undefined", and days=abc the 60-day default as if it had been asked for. See docs/design/2026-12-23-flakiness-window-days.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import * as server from '../src/server.mjs';
import { toJsonl } from '../src/synth.mjs';

const cfg = loadConfig();
const { createServer } = server, MAX = 3650; // server.MAX_WINDOW_DAYS; written out so this file loads on a server.mjs without it

async function serve(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-flaky-days-'));
  // one GPU that left service an hour ago: inside every window, so a window under a day used to index past its bars
  const t = Math.floor(Date.now() / 1000) - 3600;
  fs.writeFileSync(path.join(dir, 'events.jsonl'), toJsonl([{ t, key: 'a/0', node: 'a', gpu: '0', sku: 'H200', site: 's', from: 'serving', to: 'quarantined', why: 'xid79', faultClass: 'bus' }]));
  const srv = createServer({ stateDir: dir, cfg, tokens: { named: [{ name: 'alice', token: 't-alice' }], shared: '' } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const get = q => fetch(`http://127.0.0.1:${srv.address().port}/api/flakiness${q}`, { headers: { authorization: 'Bearer t-alice' } });
  try { await fn(get); } finally { srv.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('flakiness API: a window it cannot draw is a 400 naming days, not a report', async () => {
  await serve(async get => {
    for (const q of ['-5', '0', '0.5', '1.5', 'abc', '1e3', String(MAX + 1), '99999999999']) {
      for (const fmt of ['', '&format=html']) {
        const r = await get(`?days=${encodeURIComponent(q)}${fmt}`);
        assert.equal(r.status, 400, `days=${q}${fmt}`);
        assert.match((await r.json()).error, /^days must be a whole number of days from 1 to 3650/, `days=${q}${fmt}`);
      }
    }
  });
});

test('flakiness API: whole days in range, and no days at all, still answer as before', async () => {
  await serve(async get => {
    for (const [q, days] of [['?days=1', 1], ['?days=30', 30], [`?days=${MAX}`, MAX], ['', cfg.flakiness.windowDays], ['?days=', cfg.flakiness.windowDays]]) {
      const r = await get(q);
      assert.equal(r.status, 200, q);
      const j = await r.json();
      assert.equal(j.window.days, days, q);
      assert.ok(j.window.from < j.window.to, `${q}: the window starts before it ends`);
      assert.equal(j.totals.exits, 1, `${q}: the exit an hour ago is in the window`);
    }
    const page = await get('?days=7&format=html');
    assert.equal(page.status, 200); assert.match(await page.text(), /last 7 days/);
  });
});

test('windowDays: parses the query value', () => {
  const { windowDays } = server;
  assert.equal(typeof windowDays, 'function'); assert.equal(server.MAX_WINDOW_DAYS, MAX);
  assert.equal(windowDays(null), undefined); assert.equal(windowDays(''), undefined);
  assert.equal(windowDays('7'), 7); assert.equal(windowDays('007'), 7);
  for (const bad of ['-5', '0', '2.5', ' 7', '7d', 'Infinity']) assert.ok(windowDays(bad) instanceof Error, bad);
});
