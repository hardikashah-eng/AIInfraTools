// The GitHub Action (action.yml): its arguments are split without being evaluated, and its run step works as the
// runner runs it (assessment into the job summary, a failed gate reported as exit code 3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shellWords } from '../scripts/shell-words.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('shell words: quotes group, backslashes escape, nothing expands', () => {
  assert.deepEqual(shellWords(`traces/ --goal ttft --fail-if "ttft>+5%,cost>+0%"`), ['traces/', '--goal', 'ttft', '--fail-if', 'ttft>+5%,cost>+0%']);
  assert.deepEqual(shellWords(`a 'b c' "d $HOME" '$(rm -rf x)' e\\ f "g\\"h" ''`), ['a', 'b c', 'd $HOME', '$(rm -rf x)', 'e f', 'g"h', '']);
  assert.deepEqual(shellWords('  \n '), []);
  assert.deepEqual(shellWords('"a\\nb"'), ['a\\nb']);
  assert.throws(() => shellWords('"open'), /unclosed/);
  const p = spawnSync(process.execPath, [path.join(ROOT, 'scripts/shell-words.mjs'), "x 'y z'"], { encoding: 'utf8' });
  assert.equal(p.stdout, 'x\0y z\0');
  assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'scripts/shell-words.mjs'), "'x"]).status, 2);
});

test('action.yml: the run step as the runner runs it', { skip: spawnSync('bash', ['-c', 'mapfile -t x < /dev/null']).status !== 0 && 'needs bash 4' }, () => {
  const yml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  for (const k of ['command:', 'args:', 'summary:', 'fail-on-gate:', 'exit-code:', 'using: composite']) assert.ok(yml.includes(k), k);
  const blk = yml.slice(yml.indexOf('      run: |\n        set +e -uo pipefail'), yml.indexOf('    - if:'));
  const script = blk.split('\n').slice(1).map(l => l.slice(8)).join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'action-')), step = path.join(dir, 'step.sh');
  fs.writeFileSync(step, script);
  const run = (command, args) => {
    for (const f of ['summary', 'out']) fs.writeFileSync(path.join(dir, f), '');
    const p = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', step], { // as the runner starts it
      encoding: 'utf8', timeout: 300000, env: { ...process.env, GITHUB_ACTION_PATH: ROOT, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_OUTPUT: path.join(dir, 'out'), AIINFRA_COMMAND: command, AIINFRA_ARGS: args, AIINFRA_SUMMARY: 'true' } });
    return { p, out: fs.readFileSync(path.join(dir, 'out'), 'utf8'), summary: fs.readFileSync(path.join(dir, 'summary'), 'utf8') };
  };
  let r = run('assess', '--demo --goals cost');
  assert.equal(r.p.status, 0, r.p.stderr); assert.match(r.out, /exit-code=0/); assert.match(r.summary, /## AIInfraTools assessment/);
  r = run('advise', `--demo --goal ttft --apply prompt-layout --fail-if 'cost>-90%'`);
  assert.match(r.out, /exit-code=3/); assert.match(r.summary, /Gate: FAIL/);
  r = run('sizer', '--model llama31-8b --gpu L40S');
  assert.match(r.out, /exit-code=0/); assert.match(r.summary, /### aiinfra sizer\n\n```/);
});
