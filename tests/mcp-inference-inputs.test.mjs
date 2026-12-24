// The inference_* MCP tools take every input their CLI command documents that changes the answer. An input missing
// from a tool's cli() map is dropped without a word (unknown arguments are not refused), so an agent that asks for an
// fp8 KV cache over MCP got the bf16 plan back: the KV bytes each decode step reads were twice what it runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { INFERENCE, installed } from '../mcp/inference.mjs';
import { callTool } from '../mcp/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => JSON.parse(spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), ...args], { encoding: 'utf8' }).stdout);

// llama33-70b on one H100 at 1,024 tokens of context: the ridge batch is ~367 at bf16 and ~196 at fp8 (half the KV
// bytes per token, inference-sizer's catalog), so at batch 200 speculation pays at bf16 and slows decoding at fp8.
const SPEC = { accept: [0.8, 0.6, 0.45], batch: 200, model: 'llama33-70b', gpu: 'H100', ctx: 1024 };
const specArgv = kv => ['inference', 'spec-decode', '--accept', '0.8,0.6,0.45', '--batch', '200', '--model', 'llama33-70b', '--gpu', 'H100', '--ctx', '1024', '--kv-prec', kv, '--json'];

test('inference_spec_decode: kv_prec fp8 plans what the CLI plans at --kv-prec fp8, not the bf16 answer', { skip: !installed().includes('spec-decode') }, async () => {
  const fp8 = cli(specArgv('fp8')), bf16 = cli(specArgv('bf16'));
  assert.notEqual(fp8.ridgeBatch, bf16.ridgeBatch, 'the example must be one where the KV precision changes the plan');
  const r = await callTool('inference_spec_decode', Object.assign({ kv_prec: 'fp8' }, SPEC));
  assert.ok(!r.isError, r.content[0].text.slice(0, 300));
  assert.equal(r.structuredContent.ridgeBatch, fp8.ridgeBatch);
  assert.equal(r.structuredContent.action, fp8.action);
  assert.equal(r.structuredContent.recommendation, fp8.recommendation);
  assert.equal(fp8.action, 'disable', 'at fp8 every k is slower at batch 200');
  const d = await callTool('inference_spec_decode', SPEC);
  assert.equal(d.structuredContent.ridgeBatch, bf16.ridgeBatch, 'no kv_prec is still bf16');
});

test('the inputs that were dropped reach their CLI flags', () => {
  const argv = (c, i) => INFERENCE[c].cli(i);
  assert.deepEqual(argv('spec-decode', { accept: [0.8], kv_prec: 'fp8' }).slice(2, 4), ['--kv-prec', 'fp8']);
  const kv = argv('kv-tiers', { trace: 't.jsonl', bw_cpu: 50, bw_nvme: 6, bw_shared: 25 });
  for (const [f, v] of [['--bw-cpu', '50'], ['--bw-nvme', '6'], ['--bw-shared', '25']]) assert.equal(kv[kv.indexOf(f) + 1], v, f);
  const lo = argv('lora', { adapters: 'a.csv', osl: 800, tpot: 0.05 });
  assert.equal(lo[lo.indexOf('--osl') + 1], '800'); assert.equal(lo[lo.indexOf('--tpot') + 1], '0.05');
  const cs = argv('coldstart', { sites: 's.yaml', weights_gb: 150 });
  assert.equal(cs[cs.indexOf('--weights-gb') + 1], '150');
});

// Flags a tool leaves out on purpose: exit-status gates for CI (the answer they gate is in the result already) and a
// memory guard of the process the server spawns (an agent coarsens the replay with cache_block, which its error names).
const NOT_OVER_MCP = { '*': ['fail', 'fail-on-change'], residency: ['strict'], 'kv-tiers': ['max-reads'] };

// a value of the right type for every property, so cli() emits every flag it maps
const sample = p => p.type === 'boolean' ? true : p.type === 'array' ? [p.items && p.items.type === 'number' ? 1 : 'a=b']
  : p.enum ? p.enum[0] : p.type === 'number' ? 1 : p.type === 'object' ? { s: p.additionalProperties && p.additionalProperties.type === 'array' ? ['x'] : '1' } : 'x';

test('every flag an inference command\'s usage names is reachable from its MCP tool\'s schema', async () => {
  const missing = [];
  for (const c of installed()) {
    const t = INFERENCE[c]; if (!t) continue; // mcp-coverage.test.mjs fails on a command with no tool
    const { meta } = await import(`../inference-ops/src/commands/${c}.mjs`);
    // a flag in the synopsis ([--x, (--x, | --x) or at the start of an option line; not engine flags quoted in prose
    const named = new Set([...meta.usage.matchAll(/(?:^[ \t]*|[[(|][ \t]*)--([a-z][a-z0-9-]*[a-z0-9])(?![\w*-])/gm)].map(m => m[1]));
    const reached = new Set(t.cli(Object.fromEntries(Object.entries(t.input.properties).map(([k, p]) => [k, sample(p)]))).filter(a => a.startsWith('--')).map(a => a.slice(2)));
    const skip = new Set([...NOT_OVER_MCP['*'], ...(NOT_OVER_MCP[c] || []), 'json', 'help']);
    for (const f of named) if (!reached.has(f) && !skip.has(f)) missing.push(`${c} --${f}`);
  }
  assert.deepEqual(missing, [], 'add these to the tool\'s input schema and cli() map in mcp/inference.mjs');
});
