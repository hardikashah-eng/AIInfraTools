// The GitHub Action's `args:` input written as a YAML literal block with shell `\` line continuations, the way a
// command is copied from a terminal: a backslash before a line break joins the lines, as bash does, instead of leaving
// a stray newline argument that a tool then reads as a file name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shellWords } from '../scripts/shell-words.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hasBash = spawnSync('bash', ['-c', 'mapfile -t x < /dev/null']).status === 0;

test('shell words: a backslash before a line break joins the lines, outside single quotes', () => {
  assert.deepEqual(shellWords('traces/ --goal ttft \\\n  --fail-if "ttft>+5%"\n'), ['traces/', '--goal', 'ttft', '--fail-if', 'ttft>+5%']);
  assert.deepEqual(shellWords('--goals ttft\\\n,cost'), ['--goals', 'ttft,cost']); // no space: the halves join into one word
  assert.deepEqual(shellWords('a \\\n'), ['a']); // a trailing continuation adds no word
  assert.deepEqual(shellWords('"a\\\nb"'), ['ab']); // inside double quotes too
  assert.deepEqual(shellWords("'a\\\nb'"), ['a\\\nb']); // single quotes keep everything
  assert.deepEqual(shellWords('a\\\\\nb'), ['a\\', 'b']); // an escaped backslash is not a continuation
});

test('shell words agree with bash on continuation lines', { skip: !hasBash && 'needs bash' }, () => {
  for (const s of ['x \\\n  y', 'x\\\ny', '"x\\\ny" z', "'x\\\ny'", 'x \\\n']) {
    const p = spawnSync('bash', ['--noprofile', '--norc', '-c', `for w in ${s}; do printf '%s\\0' "$w"; done`], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr);
    assert.deepEqual(shellWords(s), p.stdout.split('\0').slice(0, -1), JSON.stringify(s));
  }
});

test('action.yml: prompt-lint args with a continuation line reach the gate instead of failing on a stray "\\n" path', { skip: !hasBash && 'needs bash 4' }, () => {
  const yml = fs.readFileSync(path.join(ROOT, 'action.yml'), 'utf8');
  const blk = yml.slice(yml.indexOf('      run: |\n        set +e -uo pipefail'), yml.indexOf('    - if:'));
  const script = blk.split('\n').slice(1).map(l => l.slice(8)).join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'action-cont-')), step = path.join(dir, 'step.sh');
  fs.writeFileSync(step, script);
  for (const f of ['summary', 'out']) fs.writeFileSync(path.join(dir, f), '');
  const prompts = fs.mkdtempSync(path.join(os.tmpdir(), 'prompts-cont-'));
  fs.writeFileSync(path.join(prompts, 'sys.md'), 'Today is {{ current_date }}. ' + 'Static policy. '.repeat(400));
  const p = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', step], {
    encoding: 'utf8', timeout: 120000,
    env: { ...process.env, GITHUB_ACTION_PATH: ROOT, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: path.join(dir, 'summary'), GITHUB_OUTPUT: path.join(dir, 'out'),
      AIINFRA_COMMAND: 'prompt-lint', AIINFRA_ARGS: `${prompts} \\\n  --fail\n`, AIINFRA_SUMMARY: 'true', AIINFRA_COMMENT: 'false' } });
  assert.equal(p.status, 0, p.stderr);
  assert.doesNotMatch(p.stderr, /ENOENT/);
  const out = fs.readFileSync(path.join(dir, 'out'), 'utf8');
  assert.match(out, /exit-code=3/); // the --fail gate tripped on the dynamic variable, not exit 1 from a missing file
  assert.match(fs.readFileSync(path.join(dir, 'summary'), 'utf8'), /## Prompt lint[\s\S]*dynamic-variable/);
});
