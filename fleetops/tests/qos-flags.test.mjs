// fleetops qos: a --headroom, --window, --to or --before it can't read is a usage error (exit 2) naming the flag,
// not a report with exit 0. Before, --headroom abc read as NaN and no saturation is below NaN, so the
// shed-with-headroom finding never fired; --window abc was dropped, so the flows had no window. The fixtures are the
// two EPP scrapes five minutes apart that qos.test.mjs uses (the chat pool sheds at saturation 0.62).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { qosFlagError } from '../tools/cmd/qos.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), F = n => path.join(here, 'fixtures', n), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-qos-flags-'));
const run = a => spawnSync(process.execPath, [CLI, 'qos', F('epp-after.prom'), '--before', F('epp-before.prom'), '--store', path.join(dir, 'store'), ...a], { encoding: 'utf8' });
const rules = r => JSON.parse(r.stdout).qos.findings.map(f => f.rule);

test('qos: a --headroom it cannot read is exit 2 naming the flag, not a report without the shed-with-headroom finding', () => {
  // the default and a usable value both find the chat pool shedding at saturation 0.62
  for (const a of [[], ['--headroom', '0.8'], ['--headroom', '1']]) {
    const r = run([...a, '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(rules(r).includes('shed-with-headroom'), a.join(' '));
  }
  // 0.5 is below 0.62: no finding, as before
  assert.ok(!rules(run(['--headroom', '0.5', '--json'])).includes('shed-with-headroom'));
  for (const v of ['abc', '80%', '-0.2', '1.5', '']) {
    const r = run(['--headroom', v]);
    assert.equal(r.status, 2, `--headroom ${JSON.stringify(v)}: ${r.stdout}`);
    assert.match(r.stderr, /^fleetops qos: --headroom takes a saturation from 0 to 1/);
    assert.equal(r.stdout, '');
  }
  const bare = run(['--json', '--headroom']);
  assert.equal(bare.status, 2);
  assert.match(JSON.parse(bare.stdout).error, /--headroom .*no value/);
});

test('qos: a --window it cannot read is exit 2, not flows with no window; 300 and 5m both read as 300 s', () => {
  for (const v of ['300', '5m']) {
    const r = run(['--window', v, '--json']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual([...new Set(JSON.parse(r.stdout).qos.flows.map(f => f.windowS))], [300]);
  }
  for (const v of ['abc', '0', '-300', '5 min']) {
    const r = run(['--window', v]);
    assert.equal(r.status, 2, `--window ${JSON.stringify(v)}: ${r.stdout}`);
    assert.match(r.stderr, /^fleetops qos: --window takes the seconds between the two scrapes/);
  }
});

test('qos: --to junk and a bare --before are usage errors', () => {
  assert.match(qosFlagError({ to: 'yesterday' }), /^--to takes a time/);
  assert.match(qosFlagError({ to: true }), /no value/);
  assert.match(qosFlagError({ before: true }), /^--before takes/);
  assert.equal(qosFlagError({ to: '2026-12-09T03:00:00Z', window: '300', headroom: '0.8', before: 'x.prom' }), null);
  const r = run(['--to', 'yesterday']);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--to takes a time .*got "yesterday"/);
});

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
