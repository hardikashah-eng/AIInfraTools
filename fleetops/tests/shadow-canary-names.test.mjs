// `fleetops shadow canary start` checks every Kubernetes name it will write before it writes anything.
// Only the routing group was checked. A candidate given as the model's name (`Qwen/Qwen2.5-7B-Instruct`, which is
// spec.model.name in fleetops/deploy/shadow-gate/llmd-canary-example.yaml) or a namespace with a capital letter went
// through, and with --live kubectl refused it one patch at a time: the baseline's weight and group were already
// written when the candidate's patch failed, and no canary was saved to undo or resume it. The names also go into the
// judge's PromQL selectors as they are, so a `"` in one changed the query.
// Name rules: kubernetes.io/docs/concepts/overview/working-with-objects/names/ (a namespace is an RFC 1123 label of at
// most 63 characters; other objects' names are at least RFC 1123 subdomains of at most 253).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as Canary from '../src/shadow-canary.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), CLI = path.join(here, '..', 'tools', 'fleetops.mjs');
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));

// a kubectl that, like the API server, patches only the LLMInferenceServices that exist (chat-v1 and chat-v2 in llm)
function apiKubectl() {
  const dir = tmp('kubectl-names-'), log = path.join(dir, 'calls.jsonl'), bin = path.join(dir, 'kubectl');
  fs.writeFileSync(bin, `#!${process.execPath}
const a = process.argv.slice(2), ok = ['chat-v1', 'chat-v2'].includes(a[2]) && a[4] === 'llm';
if (!ok) { console.error('Error from server (NotFound): llminferenceservices "' + a[2] + '" not found'); process.exit(1); }
require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + '\\n'); console.log('patched');
`);
  fs.chmodSync(bin, 0o755);
  return { bin, writes: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []) };
}
const run = args => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });

test('start --live with the model name as the candidate writes nothing and says which name is wrong', () => {
  const store = tmp('canary-names-'), k = apiKubectl();
  const r = run(['shadow', 'canary', 'start', '--name', 'chat', '--store', store, '--kubectl', k.bin, '--namespace', 'llm', '--group', 'chat',
    '--baseline', 'chat-v1', '--candidate', 'Qwen/Qwen2.5-7B-Instruct', '--live']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /candidate Qwen\/Qwen2\.5-7B-Instruct: lowercase letters, digits, - and \./);
  assert.deepEqual(k.writes(), [], 'the baseline\'s weight is not written either');
  assert.ok(!fs.existsSync(path.join(store, 'shadow', 'canaries', 'chat.json')));
});

test('start --live with a namespace kubectl would refuse writes nothing', () => {
  const store = tmp('canary-names-'), k = apiKubectl();
  const r = run(['shadow', 'canary', 'start', '--name', 'chat', '--store', store, '--kubectl', k.bin, '--namespace', 'LLM', '--group', 'chat',
    '--baseline', 'chat-v1', '--candidate', 'chat-v2', '--live']);
  assert.notEqual(r.status, 0); assert.match(r.stderr, /namespace LLM: .*RFC 1123 label/);
  assert.deepEqual(k.writes(), []);
});

test('the same names that exist still start the canary and write both weights', () => {
  const store = tmp('canary-names-'), k = apiKubectl();
  const r = run(['shadow', 'canary', 'start', '--name', 'chat', '--store', store, '--kubectl', k.bin, '--namespace', 'llm', '--group', 'chat',
    '--baseline', 'chat-v1', '--candidate', 'chat-v2', '--live']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(k.writes().map(a => a[2]), ['chat-v1', 'chat-v2']);
});

test('Canary.start: the namespace is an RFC 1123 label, the two members RFC 1123 subdomains', () => {
  const ok = o => Canary.start(Object.assign({ name: 'c', namespace: 'llm', group: 'chat', baseline: 'chat-v1', candidate: 'chat-v2' }, o));
  assert.equal(ok({}).namespace, 'llm');
  assert.equal(ok({ namespace: undefined }).namespace, 'default');
  assert.equal(ok({ candidate: 'chat.v2' }).candidate, 'chat.v2', 'a dot is allowed in an object name');
  assert.equal(ok({ namespace: 'n'.repeat(63) }).namespace.length, 63);
  assert.equal(ok({ candidate: `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}` }).candidate.length, 253);
  assert.throws(() => ok({ namespace: 'n'.repeat(64) }), /namespace/);
  assert.throws(() => ok({ namespace: 'llm.prod' }), /namespace/, 'no dot in a namespace');
  assert.throws(() => ok({ candidate: 'x'.repeat(254) }), /candidate/);
  for (const bad of ['Chat-v2', 'chat_v2', '-chat', 'chat-', 'chat..v2', 'chat"} or vector(1)', 'chat v2'])
    assert.throws(() => ok({ candidate: bad }), /candidate/, bad);
  assert.throws(() => ok({ baseline: 'Chat-V1' }), /baseline/);
});
