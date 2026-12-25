// harness-ledger scan --claude DIR / --codex DIR: a folder the user named that is not there was dropped without a word.
// With ~/.codex/sessions present, the report was on Codex alone, exit 0. It is now exit 2 naming the folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demoInputs } from '../src/demo.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const run = (args, home) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '' } });

// a home with the demo's Codex rollout under ~/.codex/sessions and no ~/.claude
function codexHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-scan-named-')), cx = demoInputs().files.find(f => f.name.startsWith('codex/'));
  const dir = path.join(home, '.codex', 'sessions', '2026', '11', '24');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, path.basename(cx.name)), cx.text);
  return home;
}

test('scan --claude DIR that does not exist: exit 2 naming it, not a Codex-only report with exit 0', () => {
  const home = codexHome(), missing = path.join(home, 'no-such-claude');
  const r = run(['scan', '--claude', missing, '--since', '2000-01-01', '--json'], home);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '', 'no report on ~/.codex/sessions alone');
  assert.doesNotMatch(r.stderr, /scanned \d+ files/);
  assert.ok(r.stderr.includes(`--claude ${missing} does not exist`), r.stderr);
});

test('scan --codex DIR and --claude DIR both missing: exit 2 naming both, not "pass --claude DIR or --codex DIR"', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hl-scan-named-'));
  const r = run(['scan', '--claude', path.join(home, 'a'), '--codex', path.join(home, 'b')], home);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes(`--claude ${path.join(home, 'a')} does not exist`) && r.stderr.includes(`--codex ${path.join(home, 'b')} does not exist`), r.stderr);
  assert.doesNotMatch(r.stderr, /pass --claude DIR/);
});

test('scan --claude with no folder after it: exit 2, not the default folders', () => {
  const home = codexHome();
  const r = run(['scan', '--since', '2000-01-01', '--claude'], home);
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /--claude needs a folder/);
});

test('scan with no flags still reads whichever default folder exists, and a named folder that exists is read', () => {
  const home = codexHome();
  const d = run(['scan', '--since', '2000-01-01', '--json'], home);
  assert.equal(d.status, 0, d.stderr);
  assert.match(d.stderr, /scanned 1 files in .*\.codex.sessions/);
  assert.deepEqual(JSON.parse(d.stdout).totals.harnesses, ['codex']);
  const n = run(['scan', '--codex', path.join(home, '.codex', 'sessions'), '--since', '2000-01-01', '--json'], home);
  assert.equal(n.status, 0, n.stderr);
  assert.equal(JSON.parse(n.stdout).totals.calls, JSON.parse(d.stdout).totals.calls);
});
