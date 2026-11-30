// Keeping prices and the model catalog current: the weekly refresh's two scripts, on local inputs (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { fromLiteLLM, diffPrices, diffMarkdown, tierOf } from '../scripts/refresh-prices.mjs';
import { checkCatalog, catalogMarkdown, compare, repoOf } from '../scripts/check-catalog.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const C = require('../inference-sizer/src/catalog.js');
const e = (inp, out, extra = {}) => ({ litellm_provider: 'anthropic', mode: 'chat', input_cost_per_token: inp / 1e6, output_cost_per_token: out / 1e6, ...extra });
const DB = {
  sample_spec: { note: 'not a model' },
  'claude-opus-9': e(4, 20, { cache_read_input_token_cost: 0.4e-6, cache_creation_input_token_cost: 5e-6 }),
  'claude-opus-9-20270101': e(4, 20),
  'claude-sonnet-9': e(2, 10, { cache_read_input_token_cost: 0.2e-6, cache_creation_input_token_cost: 2.5e-6 }),
  'claude-haiku-9': e(0.8, 4),
  'gpt-9': { ...e(1, 8), litellm_provider: 'openai', cache_read_input_token_cost: 0.1e-6 },
  'gpt-9-mini': { ...e(0.2, 1.6), litellm_provider: 'openai' },
  'gpt-9-nano': { ...e(0.05, 0.4), litellm_provider: 'openai' },
  'gpt-9-search-api': { ...e(1, 8), litellm_provider: 'openai' },
  'gpt-9-chat-latest': { ...e(1, 8), litellm_provider: 'openai' },
  'gemini/gemini-9-pro': { ...e(1.25, 10), litellm_provider: 'gemini' },
  'gemini/gemini-9-flash': { ...e(0.3, 2.5), litellm_provider: 'gemini' },
  'gemini-9-flash-tts': { ...e(0.5, 10), litellm_provider: 'gemini' },
  'bedrock/claude-opus-9': { ...e(4, 20), litellm_provider: 'bedrock' },
  'text-embedding-9': { ...e(0.1, 0), litellm_provider: 'openai', mode: 'embedding' },
  'mistral-large': { ...e(2, 6), litellm_provider: 'mistral' },
};

test('prices: one entry per model from LiteLLM, $ per million tokens, cache prices, tiers and the next cheaper model', () => {
  const P = fromLiteLLM(DB, { today: '2027-01-05' });
  assert.deepEqual(Object.keys(P.models), ['claude-haiku-9', 'claude-opus-9', 'claude-sonnet-9', 'gemini-9-flash', 'gemini-9-pro', 'gpt-9', 'gpt-9-mini', 'gpt-9-nano']);
  assert.deepEqual(P.models['claude-opus-9'], { input: 4, cacheRead: 0.4, cacheWrite: 5, output: 20, tier: 'large', downshift: 'claude-sonnet-9' });
  assert.deepEqual(P.models['claude-haiku-9'], { input: 0.8, cacheRead: 0.8, cacheWrite: 0.8, output: 4, tier: 'small' }, 'no cache price: cached tokens pay the input price');
  assert.equal(P.models['gpt-9'].downshift, 'gpt-9-mini'); assert.equal(P.models['gpt-9-mini'].downshift, 'gpt-9-nano'); assert.equal(P.models['gemini-9-pro'].downshift, 'gemini-9-flash');
  assert.equal(P.asOf, '2027-01-05'); assert.match(P.source, /litellm/);
  for (const [id, t] of [['claude-mythos-5', 'large'], ['claude-sonnet-5-5', 'medium'], ['gemini-3.1-flash-lite', 'small'], ['o4-mini', 'medium'], ['o3', 'large'], ['gpt-5.4-nano', 'small'], ['something', undefined]]) assert.equal(tierOf(id), t, id);
  // a model gone from the source keeps its last price; a changed price is listed
  const prev = { models: { 'claude-opus-9': { ...P.models['claude-opus-9'], output: 25 }, 'claude-old-1': { input: 9, cacheRead: 0.9, cacheWrite: 11, output: 45 } } };
  const Q = fromLiteLLM(DB, { today: '2027-01-12', previous: prev }), d = diffPrices(prev, Q);
  assert.deepEqual(Q.kept, ['claude-old-1']); assert.ok(Q.models['claude-old-1']);
  assert.deepEqual(d.changed, [{ model: 'claude-opus-9', fields: ['output 25 → 20'] }]); assert.equal(d.added.length, 7);
  const md = diffMarkdown(d, Q.asOf); assert.match(md, /7 new models, 1 changed/); assert.match(md, /`claude-opus-9`: output 25 → 20/); assert.match(md, /Kept from before:\*\* `claude-old-1`/);
  assert.equal(diffMarkdown(diffPrices(Q, Q), 'x').split('\n')[0], 'Prices as of x: 0 new models, 0 changed, 9 unchanged, 1 kept (no longer listed upstream).');
});

test('prices CLI: writes only when a price or model changed, so a quiet week opens no pull request', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prices-')), src = path.join(dir, 'db.json'), out = path.join(dir, 'prices.json');
  fs.writeFileSync(src, JSON.stringify(DB));
  const run = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'scripts/refresh-prices.mjs'), '--source', src, ...a], { encoding: 'utf8' });
  let p = run('--json'); assert.equal(p.status, 0, p.stderr); const J = JSON.parse(p.stdout);
  assert.ok(J.changed); assert.ok(J.added.includes('claude-opus-9'), 'the shipped prices.json lacks the test models');
  p = run('--write', '--out', out, '--today', '2027-01-05'); assert.equal(p.status, 0, p.stderr);
  const w = JSON.parse(fs.readFileSync(out, 'utf8')); assert.equal(w.asOf, '2027-01-05'); assert.ok(!('kept' in w));
  // the shipped file: every entry well formed, and the prices the tools priced before still the same
  const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'harness-ledger/src/prices.json'), 'utf8'));
  for (const [k, v] of Object.entries(shipped.models)) for (const f of ['input', 'cacheRead', 'cacheWrite', 'output']) assert.ok(Number.isFinite(v[f]) && v[f] >= 0, `${k}.${f}`);
  assert.deepEqual(shipped.models['claude-sonnet-4-5'], { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15, tier: 'medium', downshift: 'claude-haiku-4-5' });
  assert.equal(shipped.models['gpt-5-mini'].downshift, 'gpt-5-nano');
});

const fixture = n => JSON.parse(fs.readFileSync(path.join(ROOT, 'inference-sizer/tests/fixtures', `${n}.config.json`), 'utf8'));
test('catalog: entries match their real config.json; a changed config is drift; gated and missing repos are said so', async () => {
  for (const [f, id] of [['deepseek-v3', 'deepseek-v3'], ['gpt-oss-120b', 'gpt-oss-120b'], ['llama-3.1-8b', 'llama31-8b'], ['qwen3-235b-a22b', 'qwen3-235b'],
    ['deepseek-v4-pro', 'deepseek-v4-pro'], ['deepseek-v4-flash', 'deepseek-v4-flash'], ['gemma-4-31b', 'gemma4-31b'], ['minimax-m3.1-flash', 'minimax-m3']]) assert.deepEqual(compare(C.MODELS.find(m => m.id === id), fixture(f)), [], id);
  // #96: what the 2026-11-30 check flagged. DeepSeek V4's one shared KV head is compressed attention, sized like MLA (not
  // drift); Gemma 4's full-attention layers have their own KV shape; a wrong sparse top-k is now caught
  assert.deepEqual(compare({ ...C.MODELS.find(m => m.id === 'deepseek-v4-pro'), sparseTopK: 2048 }, fixture('deepseek-v4-pro')), [{ field: 'sparseTopK', catalog: 2048, config: 1024 }]);
  assert.deepEqual(compare({ ...C.MODELS.find(m => m.id === 'gemma4-31b'), kvHeads: 4, globalKvHeads: undefined }, fixture('gemma-4-31b')), [{ field: 'kvHeads', catalog: 4, config: 16 }]);
  assert.equal(repoOf('https://huggingface.co/Qwen/Qwen3-32B'), 'Qwen/Qwen3-32B'); assert.equal(repoOf('https://example.com/x'), null);
  const models = [C.MODELS.find(m => m.id === 'deepseek-v3'), C.MODELS.find(m => m.id === 'llama31-8b'), C.MODELS.find(m => m.id === 'gpt-oss-120b'), { id: 'local', source: 'internal' }, { id: 'odd', source: 'https://huggingface.co/x/odd', alsoRepos: ['deepseek-ai/Same-Layout'] }];
  const now = Date.parse('2026-11-29T00:00:00Z'), day = 86400e3;
  const list = { 'deepseek-ai': [
    { id: 'deepseek-ai/DeepSeek-V4', createdAt: new Date(now - 5 * day).toISOString(), likes: 900, downloads: 12000, pipeline_tag: 'text-generation' },
    { id: 'deepseek-ai/DeepSeek-V4-GGUF', createdAt: new Date(now - 5 * day).toISOString(), likes: 300 },
    { id: 'deepseek-ai/DeepSeek-V3', createdAt: new Date(now - 2 * day).toISOString(), likes: 900 },
    { id: 'deepseek-ai/Tiny-Thing', createdAt: new Date(now - 2 * day).toISOString(), likes: 3 },
    { id: 'deepseek-ai/Old-One', createdAt: new Date(now - 400 * day).toISOString(), likes: 5000 },
    { id: 'deepseek-ai/DeepSeek-OCR-3', createdAt: new Date(now - 1 * day).toISOString(), likes: 80, pipeline_tag: 'image-to-text' },
    { id: 'deepseek-ai/Same-Layout', createdAt: new Date(now - 1 * day).toISOString(), likes: 80, pipeline_tag: 'text-generation' },
    { id: 'deepseek-ai/DeepSeek-V4.1-Flash-1017', createdAt: new Date(now - 1 * day).toISOString(), likes: 6958, pipeline_tag: 'image-text-to-text' },
  ], 'meta-llama': [], openai: null, x: [] };
  const fetchImpl = async url => {
    const ok = j => ({ ok: true, status: 200, json: async () => j }), no = s => ({ ok: false, status: s });
    if (url.includes('/api/models')) { const org = decodeURIComponent(url.match(/author=([^&]+)/)[1]); return list[org] === null ? no(500) : ok(list[org]); }
    if (url.includes('DeepSeek-V3')) return ok({ ...fixture('deepseek-v3'), num_hidden_layers: 62 });
    if (url.includes('Llama-3.1-8B')) return no(401);
    if (url.includes('/x/odd')) return ok({ foo: 1 });
    throw new Error('fetch failed');
  };
  const R = await checkCatalog({ fetchImpl, models, now });
  const by = Object.fromEntries(R.results.map(r => [r.id, r]));
  assert.equal(by['deepseek-v3'].status, 'drift'); assert.deepEqual(by['deepseek-v3'].diffs, [{ field: 'layers', catalog: 61, config: 62 }]);
  assert.equal(by['llama31-8b'].status, 'gated'); assert.match(by['llama31-8b'].detail, /HTTP 401: needs HF_TOKEN from an account that accepted the license/);
  assert.equal(by['gpt-oss-120b'].status, 'unreachable'); assert.equal(by.local.status, 'no-source'); assert.equal(by.odd.status, 'unreadable');
  assert.deepEqual(R.candidates.map(c => c.repo), ['deepseek-ai/DeepSeek-V4'], 'new, popular, not derived, not known (alsoRepos too), not reviewed, a text model');
  assert.deepEqual(R.skipped.map(k => k.repo), ['deepseek-ai/DeepSeek-V4.1-Flash-1017']);
  assert.equal(R.drift, 1);
  const md = catalogMarkdown(R);
  assert.match(md, /Checked 5 catalog models .* 0 match, 1 differ, 4 could not be checked/); assert.match(md, /\| `deepseek-v3` \| deepseek-ai\/DeepSeek-V3 \| drift \| layers: catalog 61, config 62 \|/);
  assert.match(md, /\[deepseek-ai\/DeepSeek-V4\]\(https:\/\/huggingface\.co\/deepseek-ai\/DeepSeek-V4\) — 2026-11-24, 900 likes, 12,000 downloads/);
  assert.match(md, /\*\*Reviewed, not added\*\*[\s\S]*DeepSeek-V4\.1-Flash-1017\]\([^)]+\): a causal encoder-decoder with a separate 196B Engram memory/);
  assert.match(catalogMarkdown({ ...R, candidates: [] }), /No new models from the/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-')), f = path.join(dir, 'c.json'); fs.writeFileSync(f, JSON.stringify(R));
  const p = spawnSync(process.execPath, [path.join(ROOT, 'scripts/check-catalog.mjs'), '--from', f], { encoding: 'utf8' });
  assert.equal(p.status, 0, p.stderr); assert.equal(p.stdout, md);
});
