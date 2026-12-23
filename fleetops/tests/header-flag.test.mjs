// --header for --prom/--loki: every repeat reaches the monitoring API, a value keeps its colons, and a malformed
// header is a usage error (exit 2) before anything is pulled, not a header sent under a cut-off name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { args, hdrs } from '../tools/cmd/common.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), cli = path.join(here, '..', 'tools', 'fleetops.mjs');
const run = promisify(execFile), tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-header-'));

// an empty Prometheus: every range query answers no series, and the request headers are kept
function fakeProm() {
  const seen = [];
  const srv = http.createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'success', data: { resultType: 'matrix', result: [] } }));
  });
  return { srv, seen };
}

test('hdrs: a value keeps its colons, names and values are trimmed, and --header repeats', () => {
  assert.deepEqual(hdrs(args(['--header', 'Authorization: Bearer a:b:c'])), { Authorization: 'Bearer a:b:c' });
  assert.deepEqual(hdrs(args(['--header', '  X-Scope-OrgID :  tenant-a  ', '--header', 'X-Empty:'])), { 'X-Scope-OrgID': 'tenant-a', 'X-Empty': '' });
  assert.deepEqual(hdrs(args(['--header', 'A: 1', '--prom', 'u', '--header', 'B: 2'])), { A: '1', B: '2' });
  assert.deepEqual(hdrs(args([])), {});
});

test('hdrs: a header with no colon, no name, a bad name or no value is a usage error', () => {
  const bad = [
    [['--header', 'Authorization'], /has no colon/],
    [['--header', 'Bearer abc123'], /has no colon/],
    [['--header', ': value'], /no header name before the colon/],
    [['--header', 'X Scope: a'], /"X Scope" is not a valid header name/],
    [['--header', 'X-Scope-OrgID=tenant: a'], /is not a valid header name/],
    [['--header'], /--header needs a value/],
    [['--header', '--json'], /--header needs a value/],
  ];
  for (const [argv, re] of bad) assert.throws(() => hdrs(args(argv)), e => re.test(e.message) && e.exitCode === 2, JSON.stringify(argv));
});

test('fleetops pull: both --header values reach Prometheus, colons in the value intact', async () => {
  const { srv, seen } = fakeProm();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`, dir = tmp();
  try {
    await run(process.execPath, [cli, 'pull', '--from', '1790000000', '--to', '1790000600', '--prom', url,
      '--header', 'Authorization: Bearer test:token', '--header', 'X-Scope-OrgID: tenant-a', '--store', path.join(dir, 's'), '--json']);
    assert.ok(seen.length > 0, 'Prometheus was queried');
    for (const h of seen) { assert.equal(h.authorization, 'Bearer test:token'); assert.equal(h['x-scope-orgid'], 'tenant-a'); }
  } finally { srv.close(); }
});

test('fleetops pull: a malformed --header exits 2 with the reason, queries nothing and makes no store', async () => {
  const { srv, seen } = fakeProm();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`, dir = tmp(), store = path.join(dir, 's');
  try {
    for (const [h, json] of [['Authorization', false], ['Bearer abc123', true]]) {
      const e = await run(process.execPath, [cli, 'pull', '--from', '1790000000', '--prom', url, '--header', h, '--store', store, ...(json ? ['--json'] : [])]).then(() => null, x => x);
      assert.ok(e, `--header ${h} should fail`);
      assert.equal(e.code, 2, `exit code for --header ${h}`);
      if (json) assert.match(JSON.parse(e.stdout).error, /has no colon/);
      else assert.match(e.stderr, /^error: --header "Authorization" has no colon/);
    }
    assert.equal(seen.length, 0, 'nothing pulled');
    assert.equal(fs.existsSync(store), false, 'no store created');
  } finally { srv.close(); }
});
