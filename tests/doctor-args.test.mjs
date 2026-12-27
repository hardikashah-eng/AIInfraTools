// aiinfra doctor reads `--flag=value` as `--flag value`, and refuses a flag it doesn't know, a value flag with no value,
// a value on a switch and a bare argument. Before, `--url=URL`, `--token=T` and `--namespace=NS` were not found by
// argv.indexOf: doctor checked http://127.0.0.1:9400 with the local tokens file (or, with --k8s, the Secret in
// namespace aiinfratools), so it judged a fleetops other than the one named; a misspelt flag (--tokne) and a bare
// argument were dropped the same way.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'local'.repeat(4); // a stand-in, not a credential
// no tokens file and no FLEETOPS_TOKEN, so a token the flags drop can't be found anywhere else
const ENV = { ...process.env, AIINFRATOOLS_COMPOSE_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-args-')) };
delete ENV.FLEETOPS_TOKEN;

// a stand-in fleetops: answers /healthz, and /api/summary only with the test's token
function fleetops() {
  const seen = [];
  const s = http.createServer((req, res) => {
    seen.push({ path: req.url.split('?')[0], auth: req.headers.authorization || null });
    if (req.url === '/healthz') return res.end('ok');
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.statusCode = 401; return res.end(); }
    res.setHeader('content-type', 'application/json');
    res.end(req.url.startsWith('/api/summary') ? '{}' : '[]');
  });
  return new Promise(resolve => s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}`, seen, close: () => s.close() })));
}
// the CLI runs in a child process, so the stand-in in this one keeps answering (spawnSync would block it)
const run = (a, env = ENV) => new Promise(resolve => {
  const p = spawn(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), 'doctor', ...a], { env });
  let stdout = '', stderr = '';
  p.stdout.on('data', d => { stdout += d; }); p.stderr.on('data', d => { stderr += d; });
  p.on('close', status => resolve({ status, stdout, stderr }));
});
const fails = async (a, re) => {
  const r = await run(a);
  assert.equal(r.status, 2, `${a.join(' ')}: ${r.stdout}`); assert.match(r.stderr, re); assert.equal(r.stdout, '');
};

test('--url=URL --token=T check that fleetops with that token, as --url URL --token T does', async () => {
  const f = await fleetops();
  try {
    const joined = await run([`--url=${f.url}`, `--token=${TOKEN}`, '--json']);
    const j = JSON.parse(joined.stdout);
    assert.equal(j.url, f.url, 'the URL given, not http://127.0.0.1:9400');
    const by = Object.fromEntries(j.checks.map(c => [c.name, c]));
    assert.equal(by['fleetops answers'].status, 'ok');
    assert.equal(by.token.status, 'ok'); assert.equal(by.token.detail, 'accepted');
    assert.ok(f.seen.some(s => s.path === '/api/summary' && s.auth === `Bearer ${TOKEN}`), 'the token given was sent');
    const spaced = JSON.parse((await run(['--url', f.url, '--token', TOKEN, '--json'])).stdout);
    assert.deepEqual(spaced.checks.map(c => [c.name, c.status]), j.checks.map(c => [c.name, c.status]));
  } finally { f.close(); }
});

test('--k8s --namespace=NS reads the token from that namespace\'s Secret', async () => {
  const f = await fleetops(), bin = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-args-bin-')), calls = path.join(bin, 'calls');
  // a stand-in kubectl that records its arguments and prints the Secret's admin key, base64 as kubectl does
  fs.writeFileSync(path.join(bin, 'kubectl'), `#!/bin/sh\necho "$*" >> ${JSON.stringify(calls)}\nprintf '%s' ${Buffer.from(TOKEN).toString('base64')}\n`, { mode: 0o755 });
  try {
    const r = await run(['--k8s', '--namespace=prod-gpu', `--url=${f.url}`, '--json'], { ...ENV, PATH: `${bin}:${process.env.PATH}` });
    const j = JSON.parse(r.stdout);
    assert.match(fs.readFileSync(calls, 'utf8'), /^-n prod-gpu get secret fleetops-tokens /m, 'the namespace given, not aiinfratools');
    assert.equal(j.url, f.url);
    assert.equal(j.checks.find(c => c.name === 'token').status, 'ok');
  } finally { f.close(); }
});

test('an unknown or misspelt flag is refused, naming it, not dropped', async () => {
  await fails(['--url', 'http://127.0.0.1:1', '--tokne', 'x'], /aiinfra doctor: unknown flag --tokne\b/);
  await fails(['--name-space=prod'], /unknown flag --name-space\b/);
});

test('a value flag with no value, a value on a switch, a flag given twice and a bare argument are refused', async () => {
  await fails(['--url'], /--url needs a value/);
  await fails(['--token', '--json'], /--token needs a value/);
  await fails(['--namespace='], /--namespace needs a value/);
  await fails(['--json=yes'], /--json takes no value/);
  await fails(['--k8s=prod'], /--k8s takes no value/);
  await fails(['--url', 'http://a', '--url=http://b'], /--url is given twice/);
  await fails(['http://127.0.0.1:1'], /unexpected argument http:\/\/127\.0\.0\.1:1/);
});

test('--help and -h still print the usage, whatever else is on the line', async () => {
  for (const h of ['--help', '-h']) {
    const r = await run([h, '--nope']); assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^aiinfra doctor \[--url URL\]/);
  }
});
