import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkProfile } from '../src/commands/sglang-preflight.mjs';

test('known launch changes are only advisory on 0.5 and blocking on 1.0', () => {
  const profile = {args: ['python', '--disable-cuda-graph', '--attention-backend=nsa', '--', '--show-time-cost'],
    config: {tool_call_parser:'qwen25', moe_a2a_backend:'flashinfer', unknown_setting:'ignored'}};
  assert.equal(checkProfile(profile,'0.5.9').verdict, 'warnings');
  assert.equal(checkProfile(profile,'1.0.0').blocking, 4);
  assert.equal(checkProfile({config:{attention_backend:'dsa'}},'1.0').verdict, 'no_known_incompatibilities');
  assert.equal(checkProfile({},'0.5').blocking, 0);
  for (const x of [null, {args:'x'}, {args:[1]}, {config:[]}]) assert.throws(() => checkProfile(x,'1.0'), /profile/);
  assert.throws(() => checkProfile({},'2.0'), /target/);
});

test('CLI reads stdin without running SGLang, and --fail exits only for blockers', () => {
  const cli = fileURLToPath(new URL('../tools/inference.mjs',import.meta.url));
  const run = (...args) => spawnSync(process.execPath,[cli,'sglang-preflight',...args],{
    input:'{"args":["--enable-dp-attention"]}', encoding:'utf8'});
  const upgrade = run('--profile','-','--target','1.0','--json','--fail');
  assert.equal(upgrade.status, 3, upgrade.stderr);
  assert.equal(JSON.parse(upgrade.stdout).findings[0].flag, 'enable-dp-attention');
  const legacy = run('--profile','-','--target','0.5','--fail');
  assert.equal(legacy.status,0,legacy.stderr);
  assert.match(legacy.stdout,/warning args/);
  assert.equal(run('--target','0.5').status,2);
});
