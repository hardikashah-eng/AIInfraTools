// Attention beyond full and sliding-window layers: linear-attention layers (a fixed state per sequence), compressed KV
// (a share of the tokens kept) and sparse attention (a fixed number of tokens attended), and the 2026 models that use them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const C = require('../src/catalog.js'), M = require('../src/model.js');
const S = (id, gpu = 'B300', extra = {}) => Object.assign({}, M.SETTINGS, C.MODEL_DEFAULTS, C.MODELS.find(m => m.id === id), C.GPUS.find(g => g.id === gpu), extra);
const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol * Math.abs(b), `${msg}: ${a} vs ${b}`);

test('no new fields: KV and attention exactly as before', () => {
  const base = Object.assign({}, M.SETTINGS, { attn: 'gqa', layers: 80, qHeads: 64, kvHeads: 8, headDim: 128, swaFrac: 0.5, swaWindow: 4096, total: 70, active: 70, tfBf16: 989, hbmTBs: 3.35, scaleUpGBs: 450, nicGbps: 400, hbmGB: 80 });
  const md = M.derive(base), L = 100000;
  assert.equal(M.kvBytes(md, L), 2 * 8 * 128 * (40 * L + 40 * 4096));
  assert.deepEqual([md.keep, md.topK, md.linLayers, md.linState], [1, 0, 0, 0]);
  assert.equal(M.kvBytes(M.derive(Object.assign({}, base, C.MODEL_DEFAULTS, { swaFrac: 0.5, swaWindow: 4096 })), L), M.kvBytes(md, L), 'catalog defaults change nothing');
});

test('linear-attention layers hold a fixed state; compressed layers a share of the tokens; sparse layers attend top-k', () => {
  const q = M.derive(S('qwen35-397b')), L = 200000;
  assert.equal(q.linLayers, 45); assert.equal(q.fullLayers, 15);
  assert.equal(M.kvBytes(q, L), 2 * 2 * 256 * 15 * L + 45 * 4.19e6, 'KV for 15 gated-attention layers plus 45 fixed states');
  assert.equal(M.kvBytes(q, 2 * L) - M.kvBytes(q, L), 2 * 2 * 256 * 15 * L, 'the states do not grow with context');
  const d = M.derive(S('deepseek-v4-pro'));
  near(M.kvBytes(d, 1048576) / M.kvBytes(M.derive(S('deepseek-v3')), 1048576), 0.129 * (512 / 576), 1e-9, 'V4 keeps ~13% of the tokens of a 512-wide latent');
  // attention: a sparse layer stops growing once its kept tokens pass top-k; prefill is the integral over query positions
  const g = M.derive(S('glm-5.1'));
  for (const L0 of [1000, 2048, 50000, 1e6]) assert.equal(M.attnDec(g, L0), g.Adec * g.fullLayers * Math.min(L0, 2048), `GLM attends min(L, 2048) at ${L0}`);
  const f = M.derive(Object.assign({}, S('deepseek-v4-flash'), { kvKeep: 0.25, sparseTopK: 1000 })), n = 20000;
  let sum = 0; for (let x = 0; x < n; x++) sum += Math.min(0.25 * (x + 0.5), 1000);
  near(M.attnPre(f, 0, n), f.Apre * f.fullLayers * sum, 1e-6, 'prefill attention: closed form against a Riemann sum');
  assert.equal(M.attnDec(q, 10) - M.attnDec(q, 0), q.Adec * 15 * 10, 'linear layers cost the same at any context');
});

test('every catalog model is valid and has a plan on a current GPU; published KV per token matches', () => {
  for (const m of C.MODELS) { const v = C.validateModel(m); assert.ok(v.ok, `${m.id}: ${v.errors.join('; ')}`); }
  for (const id of ['kimi-k3', 'kimi-k26', 'deepseek-v4-pro', 'deepseek-v4-flash', 'glm-5.1', 'glm-5.3', 'mistral-large-4', 'qwen35-397b', 'qwen38-27b', 'minimax-m3', 'minimax-m27', 'muse-spark-open', 'gemma4-31b', 'kimi-k31-pro', 'qwen38-2.4t', 'hy4', 'hy3', 'inkling', 'inkling2-small', 'ripple-65b-preview']) {
    for (const gpu of ['B300', 'VR200-NVL72', 'MI455X-Helios']) { const r = M.plan(S(id, gpu, { ctx: 131072 })); assert.ok(r.chosen && r.chosen.provGPUs > 0, `${id} on ${gpu}`); }
  }
  // the KV a token holds (bf16) against the figures published for the architecture
  const perTok = (id, L = 131072) => M.kvBytes(M.derive(S(id, 'B300', { kvprec: 'bf16' })), L) / L / 1024;
  near(perTok('mistral-large-4'), 80.75, 0.02, 'Mistral Large 4: 80.75 KiB'); // MLA 576 × 72 layers, plus the indexer's keys
  near(perTok('deepseek-v4-flash'), 6.72, 0.25, 'DeepSeek-V4-Flash: 6.72 KiB of growing cache'); // without the indexer's keys
  // Kimi K3.1 Pro: 27 KiB more per token (24 MLA layers × 576) on top of the KDA layers' fixed state; Raschka's 33 KiB adds the indexer's 128-dim keys
  const k31 = M.derive(S('kimi-k31-pro', 'B300', { kvprec: 'bf16' }));
  near((M.kvBytes(k31, 131072) - M.kvBytes(k31, 65536)) / 65536 / 1024, 27, 0.01, 'Kimi K3.1 Pro: 27 KiB per token');
  assert.match(C.validateModel(Object.assign({}, C.MODELS.find(m => m.id === 'gemma4-31b'), { linFrac: 0.5 })).errors.join(), /add up to more than all layers/);
});

test('the 2026-12-07 additions plan on current GPUs, and Beam keeps its published KV per token', () => {
  for (const id of ['ergo', 'step-5-preview', 'reflection-beam', 'inkling-small', 'minicpm5-15b-a2.5b']) {
    for (const gpu of ['B300', 'VR200-NVL72', 'MI450X-Helios']) { const r = M.plan(S(id, gpu, { ctx: 131072 })); assert.ok(r.chosen && r.chosen.provGPUs > 0, `${id} on ${gpu}`); }
  }
  // vLLM's Beam post: the 9 full-attention layers hold 9 × 2 × 8 × 128 values per token, 36 KiB in BF16; the 43
  // sliding-window layers stop growing at 512 tokens
  const b = M.derive(S('reflection-beam', 'B300', { kvprec: 'bf16' }));
  assert.deepEqual([b.swaLayers, b.fullLayers], [43, 9]);
  assert.equal((M.kvBytes(b, 131072) - M.kvBytes(b, 65536)) / 65536 / 1024, 36);
  // Step 5 Preview: sparse layers attend at most 4096 tokens however long the context
  const s = M.derive(S('step-5-preview'));
  assert.equal(M.attnDec(s, 1e6) - M.attnDec(s, 5e5), 0, 'sparse and sliding-window layers stop growing');
  // Ergo's config.json names its window and global-layer interval its own way
  const e = C.fromHFConfig({ model_type: 'ergo', num_hidden_layers: 64, hidden_size: 8192, num_attention_heads: 64, num_key_value_heads: 8, head_dim: 128,
    num_experts: 256, num_experts_per_tok: 8, moe_intermediate_size: 4096, global_attention_every_n_layers: 4, local_attention_window: 512, max_position_embeddings: 1048576 }).model;
  const ergo = C.MODELS.find(m => m.id === 'ergo');
  assert.deepEqual([e.swaFrac, e.swaWindow, e.kvHeads, e.experts, e.topk, e.maxCtx], [ergo.swaFrac, ergo.swaWindow, ergo.kvHeads, ergo.experts, ergo.topk, ergo.maxCtx]);
});

test('the 2026-12-14 addition: Bienenelfe 1.1 shares K/V across its indexed layers', () => {
  for (const gpu of ['B300', 'VR200-NVL72', 'MI450X-Helios']) { const r = M.plan(S('bienenelfe-1.1', gpu, { ctx: 131072 })); assert.ok(r.chosen && r.chosen.provGPUs > 0, `bienenelfe-1.1 on ${gpu}`); }
  // 40 sliding-window layers stop growing at 513 tokens; of the 10 indexed layers only 4 store K/V: 4 × 2 × 4 × 128 in BF16 = 8 KiB a token
  const b = M.derive(S('bienenelfe-1.1', 'B300', { kvprec: 'bf16' }));
  assert.deepEqual([b.swaLayers, b.fullLayers, b.keep, b.topK], [40, 10, 0.4, 2048]);
  assert.equal((M.kvBytes(b, 131072) - M.kvBytes(b, 65536)) / 65536 / 1024, 8);
  assert.equal(M.attnDec(b, 1e6) - M.attnDec(b, 5e5), 0, 'sparse and sliding-window layers stop growing');
  // its config.json: layer_types with indexed_attention, kv_source_layers and index_topk
  const types = Array.from({ length: 50 }, (_, i) => i % 5 === 4 ? 'indexed_attention' : 'sliding_attention');
  const src = Array.from({ length: 50 }, (_, i) => ({ 9: 4, 14: 4, 34: 29, 39: 29, 44: 29, 49: 4 })[i] ?? i);
  const r = C.fromHFConfig({ model_type: 'kolibri1_1', num_hidden_layers: 50, hidden_size: 2560, num_attention_heads: 48, num_key_value_heads: 4, head_dim: 128,
    num_experts: 384, num_experts_per_tok: 6, moe_intermediate_size: 512, shared_expert_intermediate_size: 512, mlp_only_layers: [0, 1], vocab_size: 128000,
    use_sliding_window: true, sliding_window: 513, layer_types: types, kv_source_layers: src, index_topk: 2048, max_position_embeddings: 262144 });
  const m = C.MODELS.find(x => x.id === 'bienenelfe-1.1');
  for (const k of ['layers', 'hidden', 'qHeads', 'kvHeads', 'headDim', 'swaFrac', 'swaWindow', 'kvKeep', 'sparseTopK', 'experts', 'topk', 'maxCtx']) assert.equal(r.model[k], m[k], k);
  assert.ok(r.notes.some(n => /4 of 10 full-attention layers store their own K\/V/.test(n)));
  // without kv_source_layers nothing changes
  const plain = C.fromHFConfig({ num_hidden_layers: 4, hidden_size: 1024, num_attention_heads: 8, num_key_value_heads: 2, vocab_size: 1000, layer_types: ['sliding_attention', 'full_attention', 'sliding_attention', 'full_attention'], sliding_window: 128 });
  assert.equal(plain.model.kvKeep, 1);
});

test('the 2026-12-21 additions: Cascade-3, Muse Glimmer 1.5, GLM-5.3 Flash and Qwen3.8-Flash-Next', () => {
  for (const id of ['nemotron-cascade-3-30b-a3b', 'muse-glimmer-1.5-30b', 'glm-5.3-flash', 'qwen38-flash-next'])
    for (const gpu of ['H200', 'B300', 'VR200-NVL72', 'MI450X-Helios']) { const r = M.plan(S(id, gpu, { ctx: 131072 })); assert.ok(r.chosen && r.chosen.provGPUs > 0, `${id} on ${gpu}`); }
  // growing KV a token in BF16, as published (LLM Architecture Gallery; Nemotron and Unsloth for the first two)
  const grow = (id, L) => { const d = M.derive(S(id, 'B300', { kvprec: 'bf16' })); return [d, (M.kvBytes(d, 2 * L) - M.kvBytes(d, L)) / L / 1024]; };
  const [cas, casKiB] = grow('nemotron-cascade-3-30b-a3b', 65536);
  assert.deepEqual([cas.fullLayers, cas.linLayers, casKiB], [6, 23, 6], 'Cascade-3: 6 attention layers, 6 KiB a token');
  near(cas.linState / 2 ** 20, 46, 0.01, 'Cascade-3: about 46 MiB of Mamba-2 state a sequence');
  const [gl, glKiB] = grow('muse-glimmer-1.5-30b', 65536);
  assert.deepEqual([gl.swaLayers, gl.fullLayers, glKiB], [39, 13, 13], 'Glimmer 1.5: 13 KiB a token once the windows fill');
  assert.equal(M.kvBytes(gl, 1000) / 1000 / 1024, 52, 'Glimmer 1.5: 52 KiB a token inside the window');
  const [glm, glmKiB] = grow('glm-5.3-flash', 65536);
  assert.deepEqual([glm.fullLayers, glm.linLayers, glmKiB, glm.topK], [11, 34, 11, 2048], 'GLM-5.3 Flash: 11 MLA layers with no RoPE part');
  const [qn, qnKiB] = grow('qwen38-flash-next', 65536);
  assert.deepEqual([qn.fullLayers, qn.linLayers, qnKiB, qn.topK], [12, 36, 24, 2048], 'Qwen3.8-Flash-Next: 12 QSA layers');
  // Nemotron-H config.json: hybrid_override_pattern, Mamba-2 dims and relu2 experts import as the catalog entry
  const r = C.fromHFConfig({ model_type: 'nemotron_h', num_hidden_layers: 52, hidden_size: 2688, num_attention_heads: 32, num_key_value_heads: 2, head_dim: 128,
    hybrid_override_pattern: 'MEMEM*EMEMEM*EMEMEM*EMEMEM*EMEMEM*EMEMEMEM*EMEMEMEME', mamba_num_heads: 64, mamba_head_dim: 64, ssm_state_size: 128, n_groups: 8,
    n_routed_experts: 128, num_experts_per_tok: 6, n_shared_experts: 1, moe_intermediate_size: 1856, moe_shared_expert_intermediate_size: 3712, mlp_hidden_act: 'relu2',
    vocab_size: 131072, max_position_embeddings: 1048576 });
  const m = C.MODELS.find(x => x.id === 'nemotron-cascade-3-30b-a3b');
  for (const k of ['layers', 'hidden', 'qHeads', 'kvHeads', 'headDim', 'linStateMB', 'experts', 'topk', 'maxCtx']) assert.equal(r.model[k], m[k], k);
  near(r.model.linFrac, m.linFrac, 1e-3, 'linFrac');
  near(r.model.total, 31.58, 0.01, 'total from the layer shapes');
  near(r.model.active, 3.6, 0.02, 'active with embeddings, as NVIDIA reports it');
  // GLM-5.3 Flash's config.json: KDA in linear_attn_config, MLA with head_dim 0 and no RoPE part
  const kinds = Array.from({ length: 45 }, (_, i) => i % 4 === 3 ? 'deepseek_sparse_attention' : 'linear_attention');
  const g = C.fromHFConfig({ model_type: 'glm5_next', text_config: { num_hidden_layers: 45, hidden_size: 4096, num_attention_heads: 64, num_key_value_heads: 64, head_dim: 0,
    kv_lora_rank: 512, q_lora_rank: 1536, qk_nope_head_dim: 256, qk_rope_head_dim: 0, v_head_dim: 256, layer_types: kinds, linear_attn_config: { num_heads: 64, head_dim: 128 },
    index_topk: 2048, n_routed_experts: 288, num_experts_per_tok: 8, n_shared_experts: 1, moe_intermediate_size: 2048, first_k_dense_replace: 3, vocab_size: 154880, max_position_embeddings: 1048576 } });
  const gm = C.MODELS.find(x => x.id === 'glm-5.3-flash');
  for (const k of ['layers', 'hidden', 'qHeads', 'kvHeads', 'attn', 'mlaLatent', 'mlaRope', 'mlaNope', 'mlaV', 'linStateMB', 'sparseTopK', 'experts', 'topk', 'maxCtx']) assert.equal(g.model[k], gm[k], k);
  assert.ok(C.validateModel(g.model).ok, 'head_dim 0 falls back to a valid head dim');
});

test('a Hugging Face config with Gated DeltaNet layers and an index top-k imports with them', () => {
  const r = C.fromHFConfig({ model_type: 'qwen3_5_moe', num_hidden_layers: 60, hidden_size: 4096, num_attention_heads: 32, num_key_value_heads: 2, head_dim: 256, full_attention_interval: 4,
    linear_num_value_heads: 64, linear_key_head_dim: 128, linear_value_head_dim: 128, num_experts: 512, num_experts_per_tok: 10, moe_intermediate_size: 1024, vocab_size: 248320, max_position_embeddings: 262144, index_topk: 2048 });
  assert.deepEqual([r.model.linFrac, r.model.linStateMB, r.model.sparseTopK], [0.75, 4.194, 2048]);
  assert.ok(r.notes.some(n => /45 linear-attention layers/.test(n)) && r.notes.some(n => /2048 selected tokens/.test(n)));
  const lt = C.fromHFConfig({ model_type: 'x', num_hidden_layers: 4, hidden_size: 1024, num_attention_heads: 8, num_key_value_heads: 2, layer_types: ['linear_attention', 'linear_attention', 'linear_attention', 'full_attention'], vocab_size: 1000 });
  assert.equal(lt.model.linFrac, 0.75);
});

test('a Hugging Face config with Inkling-style local layers imports both KV shapes and the window', () => {
  const r = C.fromHFConfig({ num_hidden_layers: 66, hidden_size: 6144, num_attention_heads: 64, num_key_value_heads: 8, head_dim: 128, swa_num_attention_heads: 64,
    swa_num_key_value_heads: 16, swa_head_dim: 128, sliding_window_size: 512, local_layer_ids: Array.from({ length: 66 }, (_, i) => i).filter(i => i % 6 !== 5),
    n_routed_experts: 256, num_experts_per_tok: 6, n_shared_experts: 2, intermediate_size: 3072, vocab_size: 201024, model_max_length: 1048576 });
  const m = r.model;
  assert.deepEqual([m.kvHeads, m.headDim, m.globalKvHeads, m.globalHeadDim, m.swaFrac, m.swaWindow, m.maxCtx], [16, 128, 8, 0, 0.833, 512, 1048576]);
  const inkling = C.MODELS.find(x => x.id === 'inkling');
  for (const f of ['layers', 'hidden', 'qHeads', 'kvHeads', 'globalKvHeads', 'experts', 'topk']) assert.equal(m[f], inkling[f], f);
  const same = C.fromHFConfig({ num_hidden_layers: 48, hidden_size: 4608, num_attention_heads: 48, num_key_value_heads: 8, head_dim: 128, swa_num_key_value_heads: 8, swa_head_dim: 128,
    sliding_window_size: 1024, local_layer_ids: Array.from({ length: 48 }, (_, i) => i).filter(i => i % 6 !== 5), vocab_size: 1000 }).model;
  assert.deepEqual([same.kvHeads, same.globalKvHeads, same.swaFrac], [8, 0, 0.833], 'one KV shape when the two match (Inkling 2 Small)');
});

// #140: Kimi K3.1 Pro and MiniMax M3 moved their sparse-attention settings into nested objects (the weekly check then read
// a top-k of 0); Qwen4 calls it an indexer budget; Gemma 4's MoE names its top-k top_k_experts. Shapes as in each repo's
// config.json (2026-12-07), with the fields the importer reads.
test('sparse attention nested in dsa_config or sparse_attention_config, an indexer budget, and Gemma 4\'s top_k_experts import', () => {
  const kimi = C.fromHFConfig({ model_type: 'kimi_k3', text_config: { num_hidden_layers: 93, hidden_size: 7168, num_attention_heads: 96, num_key_value_heads: 96, num_experts: 896,
    num_experts_per_token: 16, max_position_embeddings: 1048576, vocab_size: 163840, dsa_config: { index_topk: 2048, index_head_dim: 128, index_num_heads: 32 } } }).model;
  assert.deepEqual([kimi.sparseTopK, kimi.experts, kimi.topk], [2048, 896, 16]);
  const msa = { use_sparse_attention: true, sparse_topk_blocks: 16, sparse_block_size: 128 };
  const m3 = cfg => C.fromHFConfig({ model_type: 'minimax_m3', text_config: Object.assign({ num_hidden_layers: 60, hidden_size: 6144, num_attention_heads: 64, num_key_value_heads: 4, head_dim: 128,
    num_local_experts: 128, num_experts_per_tok: 4, max_position_embeddings: 1048576, vocab_size: 200064 }, cfg) }).model;
  assert.equal(m3({ sparse_attention_config: msa }).sparseTopK, 2048, 'nested');
  assert.equal(m3(msa).sparseTopK, 2048, 'top level, as before');
  assert.equal(m3({ sparse_attention_config: Object.assign({}, msa, { use_sparse_attention: false }) }).sparseTopK, 0, 'turned off');
  for (const id of ['kimi-k31-pro', 'minimax-m3']) assert.equal(C.MODELS.find(x => x.id === id).sparseTopK, 2048, id);
  const qwen4 = C.fromHFConfig({ model_type: 'qwen4_moe', text_config: { num_hidden_layers: 40, hidden_size: 2048, num_attention_heads: 16, num_key_value_heads: 2, head_dim: 256,
    layer_types: Array.from({ length: 40 }, (_, i) => (i % 4 === 3 ? 'full_attention' : 'linear_attention')), linear_num_value_heads: 32, linear_key_head_dim: 128, linear_value_head_dim: 128,
    indexer_budget: 2048, ngram_vocab_size_base: 10000000, num_experts: 256, num_experts_per_tok: 8, moe_intermediate_size: 512, max_position_embeddings: 1048576, vocab_size: 248320 } });
  const q4 = C.MODELS.find(x => x.id === 'qwen4-35b-a3b');
  for (const f of ['layers', 'hidden', 'qHeads', 'kvHeads', 'experts', 'topk', 'linFrac', 'linStateMB', 'sparseTopK', 'maxCtx']) assert.equal(qwen4.model[f], q4[f], f);
  assert.ok(qwen4.notes.some(n => /n-gram embedding tables/.test(n)), 'the n-gram tables are not in the shapes: said so');
  const gemma = C.fromHFConfig({ model_type: 'gemma4', text_config: { num_hidden_layers: 30, hidden_size: 2816, num_attention_heads: 16, num_key_value_heads: 8, num_global_key_value_heads: 2,
    head_dim: 256, global_head_dim: 512, attention_k_eq_v: true, num_experts: 128, top_k_experts: 8, enable_moe_block: true, sliding_window: 1024,
    layer_types: Array.from({ length: 30 }, (_, i) => (i % 6 === 5 ? 'full_attention' : 'sliding_attention')), max_position_embeddings: 262144, vocab_size: 262144 } }).model;
  const g26 = C.MODELS.find(x => x.id === 'gemma4-26b-a4b');
  for (const f of ['layers', 'hidden', 'qHeads', 'kvHeads', 'globalKvHeads', 'globalHeadDim', 'kvShared', 'experts', 'topk', 'swaWindow']) assert.equal(gemma[f], g26[f], f);
  assert.equal(gemma.swaFrac, +g26.swaFrac.toFixed(3));
});

// #213: Step 5 Preview's config.json names its KV groups num_attention_groups and nests region-sparse attention under
// sparse_config (topk regions of region_block_size tokens), so the weekly check read 64 KV heads and no sparse top-k.
// Fields as in stepfun-ai/Step-5-Preview's config.json (text_config), with the ones the importer reads.
test('StepFun config: num_attention_groups is the KV head count, and sparse_config gives the tokens each query attends', () => {
  const layerTypes = Array.from({ length: 92 }, (_, i) => (i % 4 === 3 ? 'full_attention' : 'sliding_attention'));
  const sparse = { enabled: true, attention_impl: 'sparse_gqa', topk: 512, region_block_size: 8, apply_to_layer_types: ['full_attention'] };
  const step5 = cfg => C.fromHFConfig({ architectures: ['Step5ForConditionalGeneration'], model_type: 'step5_vl', text_config: Object.assign({ model_type: 'step5', num_hidden_layers: 92,
    hidden_size: 4096, num_attention_heads: 64, num_attention_groups: 4, head_dim: 192, sliding_window: 512, layer_types: layerTypes, moe_num_experts: 352, num_experts_per_tok: 8, moe_top_k: 8,
    max_position_embeddings: 1048576, vocab_size: 128896 }, cfg) }).model;
  const m = step5({ sparse_config: sparse });
  assert.deepEqual([m.kvHeads, m.sparseTopK], [4, 4096]);
  const entry = C.MODELS.find(x => x.id === 'step-5-preview');
  for (const f of ['layers', 'hidden', 'qHeads', 'kvHeads', 'sparseTopK', 'swaWindow', 'experts', 'topk', 'headDim', 'maxCtx']) assert.equal(m[f], entry[f], f);
  assert.equal(m.swaFrac, +entry.swaFrac.toFixed(3));
  assert.equal(step5({ sparse_config: Object.assign({}, sparse, { enabled: false }) }).sparseTopK, 0, 'turned off');
  assert.equal(step5({ sparse_config: { enabled: true, topk: 512 } }).sparseTopK, 512, 'no region size: tokens');
  assert.equal(step5({ num_key_value_heads: 8 }).kvHeads, 8, 'num_key_value_heads still wins when both are there');
});

test('the 2026-12-28 additions: Mistral 5 Flash and Nano Previews, Hy4.1-flash', () => {
  for (const id of ['mistral-5-flash-preview', 'mistral-5-nano-preview', 'hy4.1-flash']) {
    assert.ok(C.validateModel(C.MODELS.find(m => m.id === id)).ok, `${id} validates`);
    for (const gpu of ['H200', 'B300', 'VR200-NVL72', 'MI450X-Helios']) { const r = M.plan(S(id, gpu, { ctx: 131072 })); assert.ok(r.chosen && r.chosen.provGPUs > 0, `${id} on ${gpu}`); }
  }
  // growing KV a token in BF16: the LLM Architecture Gallery's 15 / 10 / 14.25 KiB less the indexer keys this entry leaves out
  const grow = (id, L) => { const d = M.derive(S(id, 'B300', { kvprec: 'bf16' })); return [d, (M.kvBytes(d, 2 * L) - M.kvBytes(d, L)) / L / 1024]; };
  const [mf, mfKiB] = grow('mistral-5-flash-preview', 65536);
  assert.deepEqual([mf.fullLayers, mf.linLayers, mfKiB, mf.topK], [12, 40, 12, 2048], 'Mistral 5 Flash: 12 MQA layers of 1 × 256, 12 KiB a token');
  near(mfKiB + 12 * 128 * 2 / 1024, 15, 1e-9, 'Mistral 5 Flash: 15 KiB with the indexer keys');
  near(mf.linState / 1e6, 40 * 1.311, 1e-3, 'Mistral 5 Flash: 40 DeltaProduct states of 40 × 128 × 64 fp32');
  const [mn, mnKiB] = grow('mistral-5-nano-preview', 65536);
  assert.deepEqual([mn.fullLayers, mn.linLayers, mnKiB], [8, 32, 8], 'Mistral 5 Nano: 8 MQA layers, 8 KiB a token');
  near(mnKiB + 8 * 128 * 2 / 1024, 10, 1e-9, 'Mistral 5 Nano: 10 KiB with the indexer keys');
  const [hy, hyKiB] = grow('hy4.1-flash', 65536);
  assert.deepEqual([hy.swaLayers, hy.fullLayers, hy.win, hy.topK], [30, 12, 512, 2048], 'Hy4.1-flash: 30 window layers, 12 sparse');
  near(hyKiB, 13.5, 1e-9, 'Hy4.1-flash: 12 × 576 latents a token');
  // INTELLECT-4 is DeepSeek-V4-Flash post-trained: the weekly check counts its repos as known
  assert.ok(C.MODELS.find(m => m.id === 'deepseek-v4-flash').alsoRepos.includes('PrimeIntellect/INTELLECT-4'));
});
