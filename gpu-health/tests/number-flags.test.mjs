// gpu-health's number flags (--now, --days, --interval, --port) went through `+v` unchecked. `analyze --now abc` ran
// the analysis at NaN and reported every GPU as serving; `--days abc` gave a window from null and $0 of savings;
// `flakiness --days 0.5` crashed; `watch --interval abc` scraped back to back (Node.js runs a NaN delay after 1 ms,
// nodejs.org/api/timers.html); `serve --port abc` stopped with a message that did not name the flag. Each is now a
// usage error (exit 2) that names the flag, before any file is read or any state is written.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { numberFlagError, INTERVAL_MAX_S } from '../tools/gpu-health.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'tools', 'gpu-health.mjs');
// a real dcgm-exporter scrape shipped with the collectors example
const DCGM = fs.readFileSync(path.join(here, '..', 'examples', 'collectors', 'dcgm-exporter-dc1.prom'), 'utf8');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gh-numflags-'));
const run = (args, opts = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 30000, ...opts });

// one demo fleet (5 suspect and 1 quarantined GPU planted) shared by the analyze cases
const DEMO = tmp(), NOW = '1798030800';
const demo = run(['demo', '--out', DEMO, '--now', NOW, '--json']);
const DATA = path.join(DEMO, 'data');
const analyze = (state, ...extra) => run(['analyze', '--samples', path.join(DATA, 'samples.jsonl'), '--jobs', path.join(DATA, 'jobs.json'), '--state', state, '--json', ...extra]);

test('the demo fleet built', () => assert.equal(demo.status, 0, demo.stderr));

test('numberFlagError: each flag names itself and the value; usable values pass', () => {
  assert.equal(INTERVAL_MAX_S, 2147483);
  for (const [o, cmd, re] of [
    [{ now: 'abc' }, 'analyze', /^--now takes epoch seconds .*\(got "abc"\)/],
    [{ now: '2026-12-01' }, 'flakiness', /^--now takes epoch seconds/],
    [{ now: ' ' }, 'analyze', /^--now /],
    [{ now: '-1' }, 'analyze', /^--now /],
    [{ days: 'abc' }, 'analyze', /^--days takes a number of days more than 0 and at most 3650.*\(got "abc"\)/],
    [{ days: '0' }, 'analyze', /^--days /],
    [{ days: '-5' }, 'watch', /^--days /],
    [{ days: '3651' }, 'analyze', /^--days /],
    [{ days: '0.5' }, 'flakiness', /^--days must be a whole number of days from 1 to 3650, not "0.5"/],
    [{ days: 'abc' }, 'flakiness', /^--days must be a whole number/],
    [{ interval: 'abc' }, 'watch', /^--interval takes the seconds between scrapes, from 1 to 2147483 .*\(got "abc"\)/],
    [{ interval: '0' }, 'watch', /^--interval /],
    [{ interval: '0.5' }, 'watch', /^--interval /],
    [{ interval: '3000000' }, 'watch', /^--interval /],
    [{ interval: '1e3' }, 'watch', /^--interval /],
    [{ port: 'abc' }, 'serve', /^--port takes a TCP port from 1 to 65535.*\(got "abc"\)/],
    [{ port: '0' }, 'serve', /^--port /],
    [{ port: '65536' }, 'serve', /^--port /],
    [{ port: '80.5' }, 'serve', /^--port /],
  ]) assert.match(numberFlagError(o, cmd) || '', re, `${JSON.stringify(o)} on ${cmd}`);
  for (const [o, cmd] of [
    [{}, 'analyze'], [{ now: NOW, days: '7' }, 'analyze'], [{ now: '1798030800.5', days: '0.5' }, 'analyze'], [{ days: '3650' }, 'watch'],
    [{ days: '60' }, 'flakiness'], [{ interval: '1' }, 'watch'], [{ interval: '2147483' }, 'watch'], [{ port: '8787' }, 'serve'],
  ]) assert.equal(numberFlagError(o, cmd), null, `${JSON.stringify(o)} on ${cmd}`);
});

test('analyze --now / --days it cannot read: exit 2 naming the flag, and no state written', () => {
  for (const [flag, v] of [['--now', 'abc'], ['--now', '2026-12-01'], ['--days', 'abc'], ['--days', '0'], ['--days', '-5']]) {
    const state = path.join(tmp(), 'state');
    const r = analyze(state, flag, v);
    assert.equal(r.status, 2, `${flag} ${v}: ${r.stdout}${r.stderr}`);
    assert.ok(JSON.parse(r.stdout).error.startsWith(`${flag} `), r.stdout);
    assert.ok(!fs.existsSync(state), `${flag} ${v} wrote no state`);
  }
});

test('analyze with usable values still sees the planted problems', () => {
  for (const extra of [['--now', NOW], ['--days', '7'], ['--days', '0.5', '--now', NOW]]) {
    const r = analyze(path.join(tmp(), 'state'), ...extra);
    assert.equal(r.status, 0, `${extra.join(' ')}: ${r.stderr}`);
    const j = JSON.parse(r.stdout);
    assert.ok(j.gpusNotServing.length >= 6, `${extra.join(' ')}: ${j.gpusNotServing.length} not serving`);
    assert.ok(Number.isFinite(j.summary.window.from) && j.summary.window.from < j.summary.window.to);
  }
});

test('flakiness --days: whole days as the server takes them; 0.5 is exit 2, not a crash', () => {
  const state = path.join(DEMO, 'state');
  for (const v of ['0.5', 'abc', '0', '3651']) {
    const r = run(['flakiness', '--state', state, '--days', v, '--json']);
    assert.equal(r.status, 2, `--days ${v}: ${r.stdout}${r.stderr}`);
    assert.match(JSON.parse(r.stdout).error, /^--days must be a whole number of days from 1 to 3650/);
  }
  const ok = run(['flakiness', '--state', state, '--days', '30', '--json']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).window.days, 30);
});

test('serve --port it cannot use: exit 2 naming the flag, before listening', () => {
  for (const v of ['abc', '0', '65536']) {
    const r = run(['serve', '--state', tmp(), '--port', v], { env: { ...process.env, GPU_HEALTH_TOKEN: 'test-only' }, timeout: 10000 });
    assert.equal(r.status, 2, `--port ${v}: ${r.stdout}${r.stderr}`);
    assert.match(r.stderr, /--port takes a TCP port from 1 to 65535/);
  }
});

test('watch --interval it cannot keep: exit 2 with no scrape, not a scrape every millisecond', async () => {
  let scrapes = 0;
  const srv = http.createServer((q, s) => { scrapes++; s.end(DCGM); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    for (const v of ['abc', '0', '3000000']) {
      scrapes = 0;
      const state = path.join(tmp(), 'state');
      const code = await new Promise(resolve => {
        const p = spawn(process.execPath, [CLI, 'watch', '--scrape', `http://127.0.0.1:${srv.address().port}/metrics`, '--state', state, '--interval', v], { stdio: 'ignore' });
        const timer = setTimeout(() => p.kill(), 3000); // on main the loop never ends by itself
        p.on('close', c => { clearTimeout(timer); resolve(c); });
      });
      assert.equal(code, 2, `--interval ${v}`);
      assert.equal(scrapes, 0, `--interval ${v}: ${scrapes} scrapes`);
      assert.ok(!fs.existsSync(state), `--interval ${v} wrote no state`);
    }
  } finally { await new Promise(r => srv.close(r)); }
});
