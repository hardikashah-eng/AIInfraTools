// harness-ledger scan reads ~/.claude/projects and ~/.codex/sessions (or --claude/--codex). A path given to it was
// dropped: the report was about the home folder's logs instead, exit 0. It now refuses the path, exit 2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { demoInputs } from '../src/demo.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hl-scan-paths-'));
const run = (args, env) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: '', CODEX_HOME: '', ...env } });

// a home with one Claude Code session under ~/.claude/projects, and a separate folder of the demo's three files
function setup() {
  const home = tmp(), logs = path.join(home, 'logs'), files = demoInputs().files;
  for (const f of files) { fs.mkdirSync(path.join(logs, path.dirname(f.name)), { recursive: true }); fs.writeFileSync(path.join(logs, f.name), f.text); }
  const cc = files.find(f => f.name.startsWith('claude-code/'));
  fs.mkdirSync(path.join(home, '.claude', 'projects', 'p'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', 'projects', 'p', path.basename(cc.name)), cc.text);
  return { home, logs };
}

test('scan PATH: refused with exit 2 and nothing on stdout, instead of a report on ~/.claude/projects', () => {
  const { home, logs } = setup();
  const r = run(['scan', logs, '--since', '2000-01-01', '--json'], { HOME: home });
  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '', 'no report on the home folder\'s logs');
  assert.doesNotMatch(r.stderr, /scanned \d+ files/);
  assert.match(r.stderr, /scan: takes no paths/);
  assert.ok(r.stderr.includes(logs), 'names the path it refused');
  assert.match(r.stderr, /harness-ledger report PATH/);
  assert.match(r.stderr, /--claude DIR/);
});

test('scan with no path still reads ~/.claude/projects, and report PATH reads the folder given', () => {
  const { home, logs } = setup();
  const s = run(['scan', '--since', '2000-01-01', '--json'], { HOME: home });
  assert.equal(s.status, 0, s.stderr); assert.match(s.stderr, /scanned 1 files in .*\.claude.projects/);
  const scanned = JSON.parse(s.stdout).totals.calls;
  const r = run(['report', logs, '--json'], { HOME: home });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(JSON.parse(r.stdout).totals.calls > scanned, 'the folder holds more than the one home session');
});
