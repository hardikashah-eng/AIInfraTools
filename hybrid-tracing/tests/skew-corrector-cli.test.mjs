// The skew-corrector command line: flags in both spellings, unknown flags rejected, bad numbers refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const TOOL = fileURLToPath(new URL('../tools/skew-corrector.mjs', import.meta.url));
// No SKEW_* from the caller's shell leaks into a run.
const cleanEnv = extra => Object.assign(Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SKEW_'))), extra);

// Starts the service and resolves with the port its startup line names, or rejects with what it printed.
function start(args, env = {}) {
  const child = spawn(process.execPath, [TOOL, ...args], { env: cleanEnv(env), stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  const ready = new Promise((resolve, reject) => {
    child.stderr.on('data', d => { err += d; const m = err.match(/skew-corrector on :(\d+)/); if (m) resolve(+m[1]); });
    child.on('exit', code => reject(new Error(`exited ${code} before listening:\n${err}`)));
  });
  const stop = () => new Promise(r => { if (child.exitCode != null) return r(); child.on('exit', r); child.kill('SIGTERM'); });
  return { ready, stop };
}
// For runs that must exit at once; a 5 s timeout catches the old behaviour of starting the server anyway.
const runToExit = (args, env = {}) => spawnSync(process.execPath, [TOOL, ...args], { env: cleanEnv(env), encoding: 'utf8', timeout: 5000 });

async function healthy(port) { const r = await fetch(`http://127.0.0.1:${port}/healthz`); return r.status === 200; }

test('--port=N is honoured (it used to be ignored and 4318 used)', async () => {
  const s = start(['--port=0']);
  try {
    const port = await s.ready;
    assert.notEqual(port, 4318, 'listens on the port the flag asked for, here an OS-assigned one');
    assert.ok(await healthy(port));
  } finally { await s.stop(); }
});

test('--port N and SKEW_PORT still work', async () => {
  for (const [args, env] of [[['--port', '0'], {}], [[], { SKEW_PORT: '0' }]]) {
    const s = start(args, env);
    try { const port = await s.ready; assert.notEqual(port, 4318); assert.ok(await healthy(port)); } finally { await s.stop(); }
  }
});

test('--header=… and repeated --header are all forwarded downstream', async () => {
  const seen = [];
  const ds = http.createServer((req, res) => { seen.push(req.headers); req.resume(); req.on('end', () => { res.writeHead(200); res.end('{}'); }); });
  await new Promise(r => ds.listen(0, '127.0.0.1', r));
  const s = start(['--port=0', `--downstream=http://127.0.0.1:${ds.address().port}/v1/traces`, '--header=X-Scope-OrgID: tracing', '--header', 'X-Team: infra']);
  try {
    const port = await s.ready;
    const r = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"resourceSpans":[]}' });
    assert.equal(r.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]['x-scope-orgid'], 'tracing');
    assert.equal(seen[0]['x-team'], 'infra');
  } finally { await s.stop(); await new Promise(r => ds.close(r)); }
});

test('an unknown flag is a usage error, not skipped along with the next argument', () => {
  const r = runToExit(['--prot', '4319']);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /Unknown option '--prot'/);
  assert.match(r.stderr, /Usage: skew-corrector\.mjs/);
});

test('a stray argument and a flag missing its value are usage errors', () => {
  for (const args of [['4319'], ['--port']]) {
    const r = runToExit(args);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
  }
});

test('--help prints usage and exits 0 without starting the server', () => {
  const r = runToExit(['--help']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Usage: skew-corrector\.mjs/);
  assert.doesNotMatch(r.stderr, /skew-corrector on :/);
});

test('bad numbers are refused before the server starts', () => {
  const cases = [
    [['--port', 'abc'], {}, /--port/], [['--port', '70000'], {}, /--port/], [[], { SKEW_PORT: 'abc' }, /SKEW_PORT/],
    // NaN or a delay over 2^31-1 ms would make setInterval re-solve every millisecond
    [['--resolve-ms', 'abc'], {}, /--resolve-ms/], [['--resolve-ms', '0'], {}, /--resolve-ms/], [['--resolve-ms', '3000000000'], {}, /--resolve-ms/],
    [['--sample-ttl-ms', '-5'], {}, /--sample-ttl-ms/], [[], { SKEW_SAMPLE_TTL_MS: '' }, /SKEW_SAMPLE_TTL_MS/],
  ];
  for (const [args, env, msg] of cases) {
    const r = runToExit(args, env);
    assert.equal(r.status, 2, `${JSON.stringify([args, env])}: ${r.stderr}`);
    assert.match(r.stderr, msg);
    assert.doesNotMatch(r.stderr, /skew-corrector on :/);
  }
});
