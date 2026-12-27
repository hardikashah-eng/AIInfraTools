// A page the provider refuses (non-2xx) reached no one. The agent must say so with the HTTP status, keep it unsent and
// try again; the CLI must exit non-zero. The provider here is a local node:http server, so the real fetch path runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { DataStore } from '../src/store.mjs';
import * as Bench from '../src/bench.mjs';
import * as Agent from '../src/agent.mjs';
import * as Inc from '../src/incidents.mjs';
import { LIVE_HTML } from '../src/live.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(HERE, '..', 'tools', 'fleetops.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-page-'));
const live = { policy: { dryRun: false } };

// answers each POST with the next status in the list (the last one repeats)
async function provider(statuses) {
  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { got.push(JSON.parse(b)); res.writeHead(statuses[Math.min(got.length - 1, statuses.length - 1)]); res.end(); }); });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${srv.address().port}/hook?team=infra-oncall`, got, close: () => new Promise(r => srv.close(r)) };
}

function scenario(name) {
  const dir = tmp(), [lab] = Bench.generate({ perCause: 1, seed: 1, only: [name] }), store = new DataStore(path.join(dir, 's'));
  for (const [k, r] of Object.entries(lab.store.data)) if (r.length) store.append(k, r);
  return { dir, store, stateDir: path.join(dir, 'agent'), now: lab.incident.to + 120 };
}

test('agent: a page the provider answers 503 is logged as page-failed with the status, not as paged, and retried', async () => {
  const p = await provider([503, 202]);
  try {
    const sc = scenario('hardware: GPU fault seen in dmesg');
    // minSeverity sev4: every incident pages a person on its first tick
    const opts = { stateDir: sc.stateDir, ghConfig: live, live: true, runner: () => ({ code: 0, out: 'ok' }), agent: { page: { to: 'webhook', url: p.url, minSeverity: 'sev4' } } };
    const r1 = await Agent.tick(sc.store, Object.assign({ now: sc.now }, opts));
    assert.equal(r1.live, true);
    assert.equal(p.got.length, 1, 'one page sent');
    const log1 = Agent.decisions(sc.stateDir);
    assert.equal(log1.filter(e => e.decision === 'paged').length, 0, 'a refused page is not reported as paged');
    const failed = log1.find(e => e.decision === 'page-failed');
    assert.ok(failed, 'the refusal is in the decision log');
    assert.equal(failed.status, 503);
    assert.match(failed.note, /HTTP 503/);
    assert.doesNotMatch(JSON.stringify(log1), /infra-oncall|127\.0\.0\.1/, 'no URL or query in the log');

    // the next tick (intervalS later) tries again and the page lands
    await Agent.tick(sc.store, Object.assign({ now: sc.now + Agent.AGENT_DEFAULTS.intervalS }, opts));
    assert.equal(p.got.length, 2, 'retried');
    const paged = Agent.decisions(sc.stateDir).filter(e => e.decision === 'paged');
    assert.equal(paged.length, 1);
    assert.equal(paged[0].dryRun, false);

    // landed: no third page
    await Agent.tick(sc.store, Object.assign({ now: sc.now + 4 * Agent.AGENT_DEFAULTS.intervalS }, opts));
    assert.equal(p.got.length, 2, 'not paged again once it landed');
  } finally { await p.close(); }
});

test('agent: retries back off (intervalS, doubling) and stop once the incident is resolved', async () => {
  const p = await provider([500]);
  try {
    const sc = scenario('hardware: GPU fault seen in dmesg'), I = Agent.AGENT_DEFAULTS.intervalS;
    const opts = { stateDir: sc.stateDir, ghConfig: live, live: true, runner: () => ({ code: 0, out: 'ok' }), agent: { page: { to: 'webhook', url: p.url, minSeverity: 'sev4' } } };
    const r1 = await Agent.tick(sc.store, Object.assign({ now: sc.now }, opts));
    assert.equal(p.got.length, 1);
    await Agent.tick(sc.store, Object.assign({ now: sc.now + I }, opts)); // 1st retry due at +I
    assert.equal(p.got.length, 2);
    await Agent.tick(sc.store, Object.assign({ now: sc.now + 2 * I }, opts)); // 2nd due at +I+2I: not yet
    assert.equal(p.got.length, 2, 'backs off');
    await Agent.tick(sc.store, Object.assign({ now: sc.now + 3 * I }, opts));
    assert.equal(p.got.length, 3);
    assert.match(Agent.decisions(sc.stateDir, 1)[0].note, /HTTP 500: no one was paged; trying again in 120 s/);
    const id = r1.incidents[0].id;
    Inc.transition(sc.store, id, 'resolve', { by: 'ana', now: sc.now + 3 * I + 1 });
    await Agent.tick(sc.store, Object.assign({ now: sc.now + 10 * I }, opts));
    assert.equal(p.got.length, 3, 'a resolved incident is not paged again');
  } finally { await p.close(); }
});

test('cli: incidents page --live exits non-zero and shows the HTTP status when the provider refuses', async () => {
  const p = await provider([401]);
  try {
    const sc = scenario('hardware: GPU fault seen in dmesg');
    await Agent.tick(sc.store, { stateDir: sc.stateDir, now: sc.now }); // opens the incident (dry run)
    const id = sc.store.query('incident')[0].id;
    if (sc.store.flush) sc.store.flush();
    // async spawn: the provider answers from this process, so its event loop must keep running
    const run = args => new Promise(resolve => { const c = spawn(process.execPath, [CLI, ...args, '--store', path.join(sc.dir, 's')]); let stdout = '', stderr = ''; c.stdout.on('data', d => { stdout += d; }); c.stderr.on('data', d => { stderr += d; }); c.on('close', status => resolve({ status, stdout, stderr })); });
    const r = await run(['incidents', 'page', id, '--to', 'webhook', '--url', p.url, '--live']);
    assert.equal(p.got.length, 1);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /HTTP 401 \(failed\)/);
    assert.doesNotMatch(r.stdout + r.stderr, /infra-oncall/);
  } finally { await p.close(); }
});

test('dashboard: the decision log shows a refused page with its HTTP status', () => {
  // the page's own esc, DEC and logLine, run as the browser would
  const fn = name => { const m = LIVE_HTML.match(new RegExp(`(?:^|\\n)((?:function ${name}\\(|var ${name}=)[\\s\\S]*?)\\n(?:function |// |var )`)); assert.ok(m, name); return m[1]; };
  const ctx = { hm: () => '12:00' };
  vm.runInNewContext([fn('esc'), fn('DEC'), fn('logLine')].join('\n'), ctx);
  const line = ctx.logLine({ t: 0, incident: 'inc-1', decision: 'page-failed', to: 'pagerduty', status: 503, note: 'x' });
  assert.match(line, /page to pagerduty failed<\/b> inc-1 \(HTTP 503\)/);
  assert.match(ctx.logLine({ t: 0, incident: 'inc-1', decision: 'paged', to: 'pagerduty', dryRun: false }), /paged pagerduty/);
});
