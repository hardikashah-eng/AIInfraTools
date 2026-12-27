// aiinfra scan reads --flag=value as --flag value, and refuses what it doesn't know instead of dropping it.
// Before: it looked flags up with argv.indexOf, so `--host=127.0.0.2` scanned 127.0.0.1 and `--timeout-ms=200` waited
// the default 1500 ms, both with exit 0; a misspelt flag, a bare argument and `--host` with no value were dropped too.
// The stand-in fleetops below listens on a random port on 127.0.0.2 only; the scan's own GET (probe.get) is used,
// with the port moved to the stand-in's, so a scan that looks at 127.0.0.1 finds nothing there. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Scan from '../bin/scan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// a machine with no accelerators, kubectl, Docker or cloud CLIs, whose GETs go to the stand-in's port
function machine(port) {
  const gets = [];
  return {
    gets,
    has: () => false,
    run: () => ({ code: 127, out: '', err: '' }),
    exists: () => true,
    list: () => [],
    env: () => undefined,
    get: (url, timeoutMs) => { const u = new URL(url); gets.push({ host: u.hostname, timeoutMs }); u.port = String(port); return Scan.probe.get(u.href, timeoutMs); },
    machine: () => ({ os: 'Linux 6.8', platform: 'linux', arch: 'x64', cpus: 8, memGB: 32, node: 'v22.0.0' }),
  };
}

async function standIn() {
  const s = http.createServer((q, r) => { if (q.url === '/healthz') r.end('ok'); else { r.statusCode = 404; r.end(); } });
  await new Promise((res, rej) => { s.once('error', rej); s.listen(0, '127.0.0.2', res); });
  return s;
}

async function run(argv, m) {
  let out = '', err = '';
  const code = await Scan.main(argv, m, s => { out += s; }, s => { err += s; });
  return { code, out, err };
}

test('aiinfra scan --host=H --timeout-ms=N: looks at the host named, with the timeout named', { skip: process.platform !== 'linux' && '127.0.0.2 is a loopback address on Linux only' }, async () => {
  const s = await standIn();
  try {
    const m = machine(s.address().port);
    for (const argv of [['--json', '--host=127.0.0.2', '--timeout-ms=200'], ['--json', '--host', '127.0.0.2', '--timeout-ms', '200']]) {
      m.gets.length = 0;
      const r = await run(argv, m);
      assert.equal(r.code, 0, r.err);
      assert.ok(m.gets.length > 0 && m.gets.every(g => g.host === '127.0.0.2' && g.timeoutMs === 200), JSON.stringify(m.gets));
      const j = JSON.parse(r.out);
      assert.ok(j.services.some(x => x.id === 'fleetops' && x.url.startsWith('http://127.0.0.2:')), argv.join(' '));
      assert.equal(j.recommended, null, 'fleetops answers on the host named: doctor, not a second install');
    }
    // without --host it still looks at 127.0.0.1, where the stand-in isn't
    m.gets.length = 0;
    const r = await run(['--json'], m);
    assert.equal(r.code, 0, r.err);
    assert.ok(m.gets.every(g => g.host === '127.0.0.1' && g.timeoutMs === 1500));
    assert.equal(JSON.parse(r.out).services.length, 0);
  } finally { s.close(); }
});

test('aiinfra scan refuses unknown flags, missing values, repeats, values on switches and bare arguments: exit 2, nothing scanned', async () => {
  const m = machine(1);
  for (const [argv, msg] of [
    [['--hots', '127.0.0.2'], /unknown flag --hots; unexpected argument 127\.0\.0\.2/],
    [['--json', '127.0.0.2'], /unexpected argument 127\.0\.0\.2/],
    [['--host'], /--host needs a value/],
    [['--host', '--json'], /--host needs a value/],
    [['--host='], /--host needs a value/],
    [['--timeout-ms'], /--timeout-ms needs a value/],
    [['--host', 'a', '--host=b'], /--host is given twice/],
    [['--json=yes'], /--json takes no value/],
    [['--timeout-ms=0'], /--timeout-ms takes 1 to 30000/],
    [['--host=a b'], /--host takes a host name or address/],
  ]) {
    m.gets.length = 0;
    const r = await run(argv, m);
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err, msg, argv.join(' '));
    assert.match(r.err, /^aiinfra scan: /);
    assert.equal(r.out, '');
    assert.equal(m.gets.length, 0, `${argv.join(' ')} scanned anyway`);
  }
  for (const argv of [['--help'], ['-h'], ['--json', '--help']]) {
    const r = await run(argv, m);
    assert.equal(r.code, 0); assert.match(r.out, /^aiinfra scan \[--json\] \[--host H\] \[--timeout-ms N\]/m);
  }
});

test('the real CLI: a usage error exits 2 on stderr through aiinfra', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), 'scan', '--json', '--host-name', '10.0.0.5'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /aiinfra scan: unknown flag --host-name; unexpected argument 10\.0\.0\.5/);
});
