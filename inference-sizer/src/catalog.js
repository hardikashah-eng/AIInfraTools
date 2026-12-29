/* Inference Sizer catalog: GPUs and models, spec-sheet import/export, and Hugging Face config.json parsing.
   Plain data plus validation, so the browser page, the CLI and FleetScope can share it. */
(function (root) {
  'use strict';

  // ---------- schemas ----------
  // Every field a GPU or model entry may carry, with its unit, range and a one-line meaning.
  // The UI builds its edit forms from these, and imports are checked against them.
  const GPU_FIELDS = [
    { k: 'label', type: 'text', label: 'Name', required: true },
    { k: 'vendor', type: 'text', label: 'Vendor' },
    { k: 'hbmGB', label: 'HBM per GPU', unit: 'GB', min: 1, max: 4096, required: true, hint: 'Memory the GPU exposes (e.g. 180 for HGX B200).' },
    { k: 'hbmTBs', label: 'HBM bandwidth', unit: 'TB/s', min: 0.1, max: 100, required: true },
    { k: 'tfBf16', label: 'BF16 dense', unit: 'TFLOPS', min: 1, max: 1e6, required: true, hint: 'Dense, not the "with sparsity" figure.' },
    { k: 'tfFp8', label: 'FP8 dense', unit: 'TFLOPS', min: 0, max: 1e6, hint: '0 if the GPU has no FP8 tensor cores.' },
    { k: 'tfFp4', label: 'FP4 dense', unit: 'TFLOPS', min: 0, max: 1e6, hint: '0 if the GPU has no FP4 tensor cores.' },
    { k: 'scaleUpGBs', label: 'GPU-to-GPU link, per direction', unit: 'GB/s', min: 1, max: 1e5, required: true, hint: 'NVLink / Infinity Fabric. Half the bidirectional figure.' },
    { k: 'domain', label: 'GPUs per scale-up domain', unit: 'GPUs', min: 1, max: 576, required: true, hint: '8 for an HGX server, 72 for an NVL72 rack.' },
    { k: 'nicGbps', label: 'Scale-out NIC per GPU', unit: 'Gb/s', min: 1, max: 1e4, required: true },
    { k: 'nodeKW', label: 'Power per domain (max)', unit: 'kW', min: 0, max: 2000 },
    { k: 'price', label: 'Price', unit: '$/GPU-hr', min: 0, max: 1000, hint: 'Placeholder unless you set your own.' },
    { k: 'source', type: 'text', label: 'Spec sheet URL' },
  ];
  const MODEL_FIELDS = [
    { k: 'name', type: 'text', label: 'Name', required: true },
    { k: 'total', label: 'Total params', unit: 'B', min: 0.01, max: 1e5, required: true },
    { k: 'active', label: 'Active params per token', unit: 'B', min: 0.01, max: 1e5, required: true },
    { k: 'layers', label: 'Layers', min: 1, max: 1000, int: true, required: true },
    { k: 'hidden', label: 'Hidden size', min: 64, max: 1e6, int: true, required: true },
    { k: 'qHeads', label: 'Query heads', min: 1, max: 4096, int: true, required: true },
    { k: 'kvHeads', label: 'KV heads', min: 1, max: 4096, int: true, required: true },
    { k: 'headDim', label: 'Head dim', min: 8, max: 4096, int: true, required: true },
    { k: 'globalKvHeads', label: 'KV heads on full-attention layers', min: 0, max: 4096, int: true, hint: 'When full-attention layers differ from sliding-window ones (Gemma 4: num_global_key_value_heads). 0 = same as KV heads.' },
    { k: 'globalHeadDim', label: 'Head dim on full-attention layers', min: 0, max: 4096, int: true, hint: 'Gemma 4: global_head_dim. 0 = same as head dim.' },
    { k: 'kvShared', label: 'Keys and values share one tensor on full-attention layers (1 = yes)', min: 0, max: 1, int: true, hint: 'Gemma 4: attention_k_eq_v. Halves the KV those layers keep.' },
    { k: 'attn', type: 'enum', opts: ['gqa', 'mla'], label: 'Attention', required: true },
    { k: 'mlaLatent', label: 'MLA KV latent (kv_lora_rank)', min: 1, max: 1e5, int: true },
    { k: 'mlaRope', label: 'MLA RoPE dim', min: 0, max: 1e4, int: true },
    { k: 'mlaNope', label: 'MLA QK no-PE dim', min: 0, max: 1e4, int: true },
    { k: 'mlaV', label: 'MLA V head dim', min: 1, max: 1e4, int: true },
    { k: 'experts', label: 'Routed experts (0 = dense)', min: 0, max: 1e5, int: true },
    { k: 'topk', label: 'Experts per token', min: 0, max: 1e4, int: true },
    { k: 'swaFrac', label: 'Share of sliding-window layers', min: 0, max: 1 },
    { k: 'swaWindow', label: 'Sliding window', unit: 'tokens', min: 0, max: 1e8, int: true },
    { k: 'linFrac', label: 'Share of linear-attention layers', min: 0, max: 1, hint: 'Kimi Delta Attention, Gated DeltaNet: a fixed state per sequence instead of KV per token.' },
    { k: 'linStateMB', label: 'Linear-attention state per layer', unit: 'MB', min: 0, max: 1e4, hint: 'Per sequence: value heads × key dim × value dim × 4 bytes (fp32).' },
    { k: 'kvKeep', label: 'Share of tokens whose KV is kept', min: 0.0001, max: 1, hint: 'Compressed attention (DeepSeek V4): average over layers. 1 for ordinary attention.' },
    { k: 'sparseTopK', label: 'Tokens attended per query (sparse attention)', unit: 'tokens', min: 0, max: 1e8, int: true, hint: 'DSA / CSA / MSA index top-k. 0 = attends every kept token.' },
    { k: 'maxCtx', label: 'Max context', unit: 'tokens', min: 256, max: 1e8, int: true, required: true },
    { k: 'wprec', type: 'enum', opts: ['bf16', 'fp8', 'fp4'], label: 'Default weight precision' },
    { k: 'source', type: 'text', label: 'Model card URL' },
  ];

  // ---------- built-in GPUs ----------
  // From the shared accelerator registry (accelerators.js): per-GPU dense figures, HGX/DGX system totals divided by 8
  // (or 72 for NVL72), "with sparsity" figures halved. Prices are placeholder on-demand rents, not quotes.
  const REG = (typeof module !== 'undefined' && module.exports) ? require('./accelerators.js') : root.AIInfraAccelerators;
  const ORDER = ['B200', 'B300', 'GB200-NVL72', 'GB300-NVL72', 'VR200-NVL72', 'H200', 'H100', 'A100', 'L40S', 'RTX-PRO-6000', 'MI300X', 'MI325X', 'MI355X', 'MI455X-Helios', 'TPU7x', 'TPU-v6e', 'TPU-v5p'];
  const KEEP = ['id', 'kind', 'vendorKey', 'gkeAccelerator', 'tdpW', 'estimated'].concat(GPU_FIELDS.map(f => f.k)); // tdpW: board power, for tokens per MW; estimated: see accelerators.js
  const GPUS = REG.ACCELERATORS.slice().sort((a, b) => (ORDER.indexOf(a.id) + 1 || 99) - (ORDER.indexOf(b.id) + 1 || 99))
    .map(g => Object.fromEntries(KEEP.filter(k => g[k] !== undefined).map(k => [k, g[k]])));

  // ---------- built-in models ----------
  const MLA = { attn: 'mla', kvHeads: 1, headDim: 128, mlaLatent: 512, mlaRope: 64, mlaNope: 128, mlaV: 128 };
  const G = { attn: 'gqa', experts: 0, topk: 0, swaFrac: 0, swaWindow: 0 };
  const MODELS = [
    Object.assign({ id: 'llama31-8b', name: 'Llama 3.1 8B', total: 8.03, active: 8.03, layers: 32, hidden: 4096, qHeads: 32, kvHeads: 8, headDim: 128, maxCtx: 131072, wprec: 'fp8', source: 'https://huggingface.co/meta-llama/Llama-3.1-8B-Instruct' }, G),
    Object.assign({ id: 'qwen3-32b', name: 'Qwen3 32B', total: 32.8, active: 32.8, layers: 64, hidden: 5120, qHeads: 64, kvHeads: 8, headDim: 128, maxCtx: 131072, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen3-32B' }, G),
    Object.assign({ id: 'llama33-70b', name: 'Llama 3.3 70B', total: 70.6, active: 70.6, layers: 80, hidden: 8192, qHeads: 64, kvHeads: 8, headDim: 128, maxCtx: 131072, wprec: 'fp8', source: 'https://huggingface.co/meta-llama/Llama-3.3-70B-Instruct' }, G),
    Object.assign({ id: 'qwen25-72b', name: 'Qwen2.5 72B', total: 72.7, active: 72.7, layers: 80, hidden: 8192, qHeads: 64, kvHeads: 8, headDim: 128, maxCtx: 131072, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen2.5-72B-Instruct' }, G),
    Object.assign({ id: 'llama31-405b', name: 'Llama 3.1 405B', total: 405.9, active: 405.9, layers: 126, hidden: 16384, qHeads: 128, kvHeads: 8, headDim: 128, maxCtx: 131072, wprec: 'fp8', source: 'https://huggingface.co/meta-llama/Llama-3.1-405B-Instruct' }, G),
    Object.assign({}, G, { id: 'gpt-oss-120b', name: 'gpt-oss-120b (MoE)', total: 116.8, active: 5.1, layers: 36, hidden: 2880, qHeads: 64, kvHeads: 8, headDim: 64, experts: 128, topk: 4, swaFrac: 0.5, swaWindow: 128, maxCtx: 131072, wprec: 'fp4', source: 'https://huggingface.co/openai/gpt-oss-120b' }),
    Object.assign({}, G, { id: 'mixtral-8x22b', name: 'Mixtral 8x22B (MoE)', total: 141, active: 39, layers: 56, hidden: 6144, qHeads: 48, kvHeads: 8, headDim: 128, experts: 8, topk: 2, maxCtx: 65536, wprec: 'fp8', source: 'https://huggingface.co/mistralai/Mixtral-8x22B-Instruct-v0.1' }),
    Object.assign({}, G, { id: 'qwen3-235b', name: 'Qwen3 235B-A22B (MoE)', total: 235, active: 22, layers: 94, hidden: 4096, qHeads: 64, kvHeads: 4, headDim: 128, experts: 128, topk: 8, maxCtx: 131072, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen3-235B-A22B' }),
    Object.assign({}, G, { id: 'llama4-maverick', name: 'Llama 4 Maverick 400B (MoE)', total: 400, active: 17, layers: 48, hidden: 5120, qHeads: 40, kvHeads: 8, headDim: 128, experts: 128, topk: 1, swaFrac: 0.75, swaWindow: 8192, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/meta-llama/Llama-4-Maverick-17B-128E-Instruct' }),
    Object.assign({}, G, { id: 'qwen3-coder-480b', name: 'Qwen3-Coder 480B-A35B (MoE)', total: 480, active: 35, layers: 62, hidden: 6144, qHeads: 96, kvHeads: 8, headDim: 128, experts: 160, topk: 8, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen3-Coder-480B-A35B-Instruct' }),
    Object.assign({}, G, MLA, { id: 'deepseek-v3', name: 'DeepSeek-V3 / R1 671B (MoE, MLA)', total: 671, active: 37, layers: 61, hidden: 7168, qHeads: 128, experts: 256, topk: 8, maxCtx: 131072, wprec: 'fp8', source: 'https://huggingface.co/deepseek-ai/DeepSeek-V3' }),
    Object.assign({}, G, MLA, { id: 'kimi-k2', name: 'Kimi K2 1T (MoE, MLA)', total: 1040, active: 32, layers: 61, hidden: 7168, qHeads: 64, experts: 384, topk: 8, maxCtx: 131072, wprec: 'fp8', source: 'https://huggingface.co/moonshotai/Kimi-K2-Instruct' }),
    // ---- 2026 open-weight models (config.json values; see docs/CATALOG.md for where each figure comes from) ----
    // Kimi K3: 69 Kimi Delta Attention layers (96 heads × 128 × 128 fp32 state) and 24 gated MLA layers; MXFP4 weights
    // from quantization-aware training.
    Object.assign({}, G, MLA, { id: 'kimi-k3', name: 'Kimi K3 2.8T-A104B (MoE, KDA + MLA)', total: 2800, active: 104, layers: 93, hidden: 7168, qHeads: 96, experts: 896, topk: 16, linFrac: 69 / 93, linStateMB: 6.29, maxCtx: 1048576, wprec: 'fp4', source: 'https://huggingface.co/moonshotai/Kimi-K3' }),
    // Kimi K3.1 Pro: K3 post-trained, with its 24 gated MLA layers replaced by gated DeepSeek Sparse Attention (index
    // top-2048, 32 indexer heads of 128) per the model card and vLLM's day-0 post. The MLA nope/v head dims aren't
    // restated for K3.1 Pro: K3's entry's values are kept. KV per token 27 KiB bf16 here, 33 KiB with the indexer's keys.
    Object.assign({}, G, MLA, { id: 'kimi-k31-pro', name: 'Kimi K3.1 Pro 2.8T-A104B (MoE, KDA + MLA, sparse)', total: 2800, active: 104, layers: 93, hidden: 7168, qHeads: 96, experts: 896, topk: 16, linFrac: 69 / 93, linStateMB: 6.29, sparseTopK: 2048, maxCtx: 1048576, wprec: 'fp4', source: 'https://huggingface.co/moonshotai/Kimi-K3.1-Pro' }),
    // Kimi K2.5 / K2.6: K2's shape with 256K context and native INT4 weights (sized as 4-bit)
    Object.assign({}, G, MLA, { id: 'kimi-k26', name: 'Kimi K2.6 1T-A32B (MoE, MLA, INT4)', total: 1000, active: 32, layers: 61, hidden: 7168, qHeads: 64, experts: 384, topk: 8, maxCtx: 262144, wprec: 'fp4', source: 'https://huggingface.co/moonshotai/Kimi-K2.6' }),
    // DeepSeek V4: one 512-wide latent per token, kept at 1/4 (CSA) or 1/128 (HCA) on alternating layers (≈ 0.129 on
    // average); CSA attends its index top-1024, HCA all compressed blocks: modelled as 2048 attended tokens per query.
    // Experts in FP4, the rest FP8. Prime Intellect's INTELLECT-4 (2026-12-18, MXFP8 and BF16 repos) is post-trained from
    // DeepSeek-V4-Flash-Base, "Mixture-of-Experts (DeepSeek-V4-Flash)" at 284B/13B per its card: listed with V4-Flash.
    Object.assign({}, G, MLA, { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro 1.6T-A49B (MoE, compressed sparse attention)', total: 1600, active: 49, layers: 61, hidden: 7168, qHeads: 128, mlaLatent: 448, mlaRope: 64, mlaNope: 448, mlaV: 512, kvKeep: 0.129, sparseTopK: 1024, experts: 384, topk: 6, maxCtx: 1048576, wprec: 'fp4', source: 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro' }),
    Object.assign({}, G, MLA, { id: 'deepseek-v4-flash', name: 'DeepSeek-V4-Flash 284B-A13B (MoE, compressed sparse attention)', total: 284, active: 13, layers: 43, hidden: 4096, qHeads: 64, mlaLatent: 448, mlaRope: 64, mlaNope: 448, mlaV: 512, kvKeep: 0.129, sparseTopK: 512, experts: 256, topk: 6, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash', alsoRepos: ['PrimeIntellect/INTELLECT-4', 'PrimeIntellect/INTELLECT-4-BF16'] }),
    // GLM-5.1 and GLM-5.3: MLA with DeepSeek-style sparse attention (index top-2048); GLM-5.3 extends the context to 1M.
    // GLM-5.3's active parameters are not published: the GLM-5 lineage's 40B is assumed.
    Object.assign({}, G, MLA, { id: 'glm-5.1', name: 'GLM-5.1 744B-A40B (MoE, MLA, sparse)', total: 744, active: 40, layers: 78, hidden: 6144, qHeads: 64, mlaNope: 192, mlaV: 256, sparseTopK: 2048, experts: 256, topk: 8, maxCtx: 202752, wprec: 'fp8', source: 'https://huggingface.co/zai-org/GLM-5.1' }),
    Object.assign({}, G, MLA, { id: 'glm-5.3', name: 'GLM-5.3 753B (MoE, MLA, sparse, 1M)', total: 753, active: 40, layers: 78, hidden: 6144, qHeads: 64, mlaNope: 192, mlaV: 256, sparseTopK: 2048, experts: 256, topk: 8, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/zai-org/GLM-5.3' }),
    // Mistral Large 4: MLA with sparse token selection (top-2048); nope/v head dims not published (DeepSeek's 128 assumed)
    Object.assign({}, G, MLA, { id: 'mistral-large-4', name: 'Mistral Large 4 1.05T-A52B (MoE, MLA, sparse)', total: 1050, active: 52, layers: 72, hidden: 6144, qHeads: 64, sparseTopK: 2048, experts: 128, topk: 4, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/mistralai/Mistral-Large-4-1T-A52B' }),
    // Qwen3.5-397B and Qwen3.8 27B: three Gated DeltaNet layers per gated-attention layer (64 / 48 value heads × 128 × 128 fp32 state).
    // Grafana's O11y-1 Flash is a LoRA fine-tune of Qwen3.8 27B (grafana.com/blog/introducing-grafana-o11y-1-flash), same layout.
    Object.assign({}, G, { id: 'qwen35-397b', name: 'Qwen3.5 397B-A17B (MoE, Gated DeltaNet hybrid)', total: 397, active: 17, layers: 60, hidden: 4096, qHeads: 32, kvHeads: 2, headDim: 256, linFrac: 0.75, linStateMB: 4.19, experts: 512, topk: 10, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen3.5-397B-A17B' }),
    Object.assign({}, G, { id: 'qwen38-27b', name: 'Qwen3.8 27B (Gated DeltaNet hybrid)', total: 27, active: 27, layers: 64, hidden: 5120, qHeads: 24, kvHeads: 4, headDim: 256, linFrac: 0.75, linStateMB: 3.15, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen3.8-27B', alsoRepos: ['grafanalabs/o11y-1-flash'] }),
    // Qwen3.5-35B-A3B: three Gated DeltaNet layers (32 value heads × 128 × 128) per gated-attention layer, 8 routed + 1 shared
    // of 256 experts (card: 35B total, 3B activated). Tencent's WeMM-Ecom-35B-A3B is a fine-tune of it with the same layout.
    Object.assign({}, G, { id: 'qwen35-35b-a3b', name: 'Qwen3.5 35B-A3B (MoE, Gated DeltaNet hybrid)', total: 35, active: 3, layers: 40, hidden: 2048, qHeads: 16, kvHeads: 2, headDim: 256, linFrac: 0.75, linStateMB: 2.097, experts: 256, topk: 8, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen3.5-35B-A3B', alsoRepos: ['tencent/WeMM-Ecom-35B-A3B'] }),
    // Qwen4 35B-A3B: that layout with Qwen Sparse Attention on the full-attention layers (an indexer budget of 2048 tokens)
    // and a 1M native context. total includes the 20B n-gram embedding table (card: "35B with 3B activated, plus 20B n-gram
    // embedding and 2B MTP"): it is held with the weights but looked up, not multiplied, so it isn't active. The MTP layer
    // is left out, as for the other models.
    Object.assign({}, G, { id: 'qwen4-35b-a3b', weightOmissions: ['multi-token prediction weights'], name: 'Qwen4 35B-A3B (MoE, Gated DeltaNet hybrid, sparse)', total: 55, active: 3, layers: 40, hidden: 2048, qHeads: 16, kvHeads: 2, headDim: 256, linFrac: 0.75, linStateMB: 2.097, sparseTopK: 2048, experts: 256, topk: 8, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen4-35B-A3B' }),
    // Qwen3.8 2.4T-A95B (model card): 23 × (3 Gated DeltaNet + 1 gated attention) layers; 128 linear value heads × 128 ×
    // 128 fp32 state; 10 routed experts + 1 shared. 262K native context (1M with YaRN); released in BF16, FP8 repos exist.
    Object.assign({}, G, { id: 'qwen38-2.4t', name: 'Qwen3.8 2.4T-A95B (MoE, Gated DeltaNet hybrid)', total: 2400, active: 95, layers: 92, hidden: 8192, qHeads: 64, kvHeads: 4, headDim: 256, linFrac: 0.75, linStateMB: 8.39, experts: 512, topk: 10, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen3.8-2.4T-A95B' }),
    // MiniMax M3: sparse attention (16 blocks of 128 tokens) in 57 of 60 layers, modelled on all of them
    Object.assign({}, G, { id: 'minimax-m3', name: 'MiniMax M3 428B-A23B (MoE, sparse)', total: 428, active: 23, layers: 60, hidden: 6144, qHeads: 64, kvHeads: 4, headDim: 128, sparseTopK: 2048, experts: 128, topk: 4, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/MiniMaxAI/MiniMax-M3', alsoRepos: ['MiniMaxAI/MiniMax-M3.1-Flash'] }),
    Object.assign({}, G, { id: 'minimax-m27', name: 'MiniMax M2.7 229B-A10B (MoE)', total: 229, active: 10, layers: 62, hidden: 3072, qHeads: 48, kvHeads: 8, headDim: 128, experts: 256, topk: 8, maxCtx: 204800, wprec: 'fp8', source: 'https://huggingface.co/MiniMaxAI/MiniMax-M2.7' }),
    // Muse Spark Open: 46 sliding-window layers (2048 tokens) and 16 full-attention layers
    Object.assign({}, G, { id: 'muse-spark-open', name: 'Muse Spark Open 816B-A42B (MoE)', total: 816, active: 42, layers: 62, hidden: 8192, qHeads: 128, kvHeads: 16, headDim: 64, swaFrac: 46 / 62, swaWindow: 2048, experts: 256, topk: 8, maxCtx: 1048576, wprec: 'fp4', source: 'https://huggingface.co/meta-models/Muse-Spark-Open-816B-A42B' }),
    // Gemma 4 31B: 50 sliding-window layers (1024 tokens) and 10 global layers with 4 KV heads of 512 and keys reused as
    // values (the KV of 4 × 256 K+V pairs). The sliding layers' 16 heads are sized as 4: their KV is capped at 1024 tokens.
    Object.assign({}, G, { id: 'gemma4-31b', name: 'Gemma 4 31B', total: 30.7, active: 30.7, layers: 60, hidden: 5376, qHeads: 32, kvHeads: 16, headDim: 256, globalKvHeads: 4, globalHeadDim: 512, kvShared: 1, swaFrac: 50 / 60, swaWindow: 1024, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/google/gemma-4-31B' }),
    // Gemma 4 26B-A4B: Gemma 4 31B's attention (25 sliding-window layers of 8 KV heads × 256, 5 global layers of 2 shared
    // K=V heads × 512) with 128 experts, 8 active and 1 shared (card: 25.2B total, 3.8B active). MedGemma 2 26B-A4B is built
    // on it "with no modifications to the Gemma 4 base architecture" (its card).
    Object.assign({}, G, { id: 'gemma4-26b-a4b', name: 'Gemma 4 26B-A4B (MoE)', total: 25.2, active: 3.8, layers: 30, hidden: 2816, qHeads: 16, kvHeads: 8, headDim: 256, globalKvHeads: 2, globalHeadDim: 512, kvShared: 1, swaFrac: 25 / 30, swaWindow: 1024, experts: 128, topk: 8, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/google/gemma-4-26B-A4B-it', alsoRepos: ['google/medgemma-2-26B-A4B-it'] }),
    // Tencent Hy4 (final release of Hy4-preview, same backbone per its card): gated DeepSeek Sparse Attention on MLA in all
    // 78 layers (index top-2048), dims from Hy4-preview's config.json (kv_lora_rank 512, rope 64, nope 192, v 256);
    // 8 of 256 routed experts + 1 shared. Released in BF16, with FP8 repos. 770B/49B is the language backbone.
    Object.assign({}, G, MLA, { id: 'hy4', name: 'Tencent Hy4 770B-A49B (MoE, MLA, sparse)', total: 770, active: 49, layers: 78, hidden: 6144, qHeads: 64, mlaNope: 192, mlaV: 256, sparseTopK: 2048, experts: 256, topk: 8, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/tencent/Hy4', alsoRepos: ['tencent/Hy4-preview', 'tencent/Hy4-base'] }),
    // Tencent Hy3 (Hy3-preview's config.json; the final Hy3 card gives the same shape): GQA with QK-norm in all 80 layers,
    // 8 of 192 routed experts + 1 shared; released in BF16, with an FP8 repo.
    Object.assign({}, G, { id: 'hy3', name: 'Tencent Hy3 295B-A21B (MoE)', total: 295, active: 21, layers: 80, hidden: 4096, qHeads: 64, kvHeads: 8, headDim: 128, experts: 192, topk: 8, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/tencent/Hy3', alsoRepos: ['tencent/Hy3-preview', 'tencent/Hy3-preview-Base'] }),
    // Inkling (config.json): 55 sliding-window layers (512 tokens, 16 KV heads of 128) and 11 global layers (8 KV heads of
    // 128); 6 of 256 routed experts + 2 shared. 975B/41B from Thinking Machines' launch post. Released in BF16.
    Object.assign({}, G, { id: 'inkling', name: 'Inkling 975B-A41B (MoE)', total: 975, active: 41, layers: 66, hidden: 6144, qHeads: 64, kvHeads: 16, headDim: 128, globalKvHeads: 8, swaFrac: 55 / 66, swaWindow: 512, experts: 256, topk: 6, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/thinkingmachines/Inkling' }),
    // Inkling 2 Small (config.json): 40 sliding-window layers (1024 tokens) and 8 global layers, 8 KV heads of 128 in both;
    // 8 of 384 routed experts, no shared. 594B/17B from the model card. Released in NVFP4 (and an MXFP8 repo).
    Object.assign({}, G, { id: 'inkling2-small', name: 'Inkling 2 Small 594B-A17B (MoE)', total: 594, active: 17, layers: 48, hidden: 4608, qHeads: 48, kvHeads: 8, headDim: 128, swaFrac: 40 / 48, swaWindow: 1024, experts: 384, topk: 8, maxCtx: 1048576, wprec: 'fp4', source: 'https://huggingface.co/thinkingmachines/Inkling-2-Small', alsoRepos: ['thinkingmachines/Inkling-2-Small-MXFP8'] }),
    // Ripple-65B Preview: dense; 64 sliding-window layers (1024 tokens) and 16 global layers, GQA 80/8. Shape from
    // aiwiki.ai's reading of the config.json (linked there); "about 65B" parameters, no exact count published.
    // 1M context advertised (the config allows 2M). Released in BF16.
    Object.assign({}, G, { id: 'ripple-65b-preview', name: 'Ripple-65B Preview', total: 65, active: 65, layers: 80, hidden: 5120, qHeads: 80, kvHeads: 8, headDim: 128, swaFrac: 64 / 80, swaWindow: 1024, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/ricursiveAI/Ripple-65B-Preview', alsoRepos: ['ricursiveAI/Ripple-65B-Base-Preview'] }),
    // Amazon Ergo (config.json): GQA 64/8 × 128 with QK-norm; three of every four layers use a 512-token sliding window
    // (local_attention_window, global_attention_every_n_layers 4), every fourth is global and NoPE. 8 of 256 routed
    // experts + 1 shared, first block dense. 1.1T/55B from the vLLM recipe (recipes.vllm.ai/Amazon-FMR/Ergo). The default
    // repo has MXFP4 experts (the rest BF16); Ergo-mxfp8 and Ergo-bf16 are the same model at other expert precisions.
    Object.assign({}, G, { id: 'ergo', name: 'Amazon Ergo 1.1T-A55B (MoE)', total: 1100, active: 55, layers: 64, hidden: 8192, qHeads: 64, kvHeads: 8, headDim: 128, swaFrac: 48 / 64, swaWindow: 512, experts: 256, topk: 8, maxCtx: 1048576, wprec: 'fp4', source: 'https://huggingface.co/Amazon-FMR/Ergo', alsoRepos: ['Amazon-FMR/Ergo-mxfp8', 'Amazon-FMR/Ergo-bf16'] }),
    // Step 5 Preview: 92 layers in a 3:1 pattern, 69 sliding-window layers (512 tokens) and 23 region-sparse layers
    // (CSA: index keys per 8-token region; each of 4 KV groups selects up to 512 regions plus the current one, modelled as
    // 4096 attended tokens). GQA 64/4 with head dim 192; 8 of 352 routed experts + 1 shared, layers 0-2 and 91 dense.
    // Shape from NVIDIA NeMo AutoModel's model-coverage page for the BF16 checkpoint (docs.nvidia.com/nemo/automodel);
    // 600B/27B from the model card. Released in FP8 (routed experts), with a BF16 repo.
    Object.assign({}, G, { id: 'step-5-preview', name: 'Step 5 Preview 600B-A27B (MoE, sparse)', total: 600, active: 27, layers: 92, hidden: 4096, qHeads: 64, kvHeads: 4, headDim: 192, swaFrac: 69 / 92, swaWindow: 512, sparseTopK: 4096, experts: 352, topk: 8, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/stepfun-ai/Step-5-Preview', alsoRepos: ['stepfun-ai/Step-5-Preview-BF16'] }),
    // Reflection Beam 1.0 (config.json): 43 sliding-window layers (512 tokens) and 9 NoPE full-attention layers (every
    // sixth and the last), GQA 48/8 × 128; 8 of 256 routed experts, no shared, layers 0-2 dense. 501.3B/23.4B from the
    // model card. Released in BF16, with FP8 and NVFP4 repos (NVFP4 quantizes only the routed experts).
    Object.assign({}, G, { id: 'reflection-beam', name: 'Reflection Beam 1.0 501B-A23B (MoE)', total: 501.3, active: 23.4, layers: 52, hidden: 5120, qHeads: 48, kvHeads: 8, headDim: 128, swaFrac: 43 / 52, swaWindow: 512, experts: 256, topk: 8, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/reflection/Beam-1.0-501B-A23B' }),
    // Inkling-Small (config.json): 35 sliding-window layers (512 tokens) and 7 global layers, 8 KV heads of 128 in both;
    // 6 of 256 routed experts + 2 shared. 276B/12B from Thinking Machines' model card. Released in BF16, with an NVFP4 repo.
    Object.assign({}, G, { id: 'inkling-small', name: 'Inkling-Small 276B-A12B (MoE)', total: 276, active: 12, layers: 42, hidden: 4096, qHeads: 32, kvHeads: 8, headDim: 128, swaFrac: 35 / 42, swaWindow: 512, experts: 256, topk: 6, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/thinkingmachines/Inkling-Small' }),
    // MiniCPM5 15B-A2.5B (model card): gated GQA 32/2 × 128 in all 28 layers; 16 of 160 routed experts + 1 shared, layer 0
    // dense. 512K context. Released in BF16; the Base, Midtrain and SFT checkpoints share the shape.
    Object.assign({}, G, { id: 'minicpm5-15b-a2.5b', name: 'MiniCPM5 15B-A2.5B (MoE)', total: 15, active: 2.5, layers: 28, hidden: 2048, qHeads: 32, kvHeads: 2, headDim: 128, experts: 160, topk: 16, maxCtx: 524288, wprec: 'fp8', source: 'https://huggingface.co/openbmb/MiniCPM5-15B-A2.5B', alsoRepos: ['openbmb/MiniCPM5-15B-A2.5B-Base', 'openbmb/MiniCPM5-15B-A2.5B-Midtrain', 'openbmb/MiniCPM5-15B-A2.5B-SFT'] }),
    // Aleph Alpha Bienenelfe 1.1 (config.json): GQA 48/4 × 128 in all 50 layers; 40 sliding-window layers (sliding_window
    // 513: 512 preceding tokens plus the current one) and 10 indexed sparse layers (every fifth, NoPE), which attend 2048
    // index-selected keys (index_topk) plus 8 sink and 128 local tokens. Only 4 of the 10 indexed layers store their own
    // K/V (kv_source_layers: 9, 14 and 49 read layer 4's; 34, 39 and 44 read layer 29's), so kvKeep 0.4 stands for that
    // sharing: the growing KV is exact, but attention below 5,120 tokens is undercounted on those layers. 6 of 384 routed
    // experts + 1 shared, layers 0-1 dense. 75.1B/3.44B from the model card. Released in FP8 (128×128 blocks).
    // 262,144 native context (1M by extrapolation per the card).
    Object.assign({}, G, { id: 'bienenelfe-1.1', name: 'Aleph Alpha Bienenelfe 1.1 75B-A3.4B (MoE, sparse)', total: 75.1, active: 3.44, layers: 50, hidden: 2560, qHeads: 48, kvHeads: 4, headDim: 128, swaFrac: 40 / 50, swaWindow: 513, kvKeep: 0.4, sparseTopK: 2048, experts: 384, topk: 6, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/Aleph-Alpha/Bienenelfe-1.1' }),
    // GLM-5.3 Flash (config.json, text_config): 34 Kimi Delta Attention layers (linear_attn_config: 64 heads × 128, so a
    // 64 × 128 × 128 fp32 state) and 11 MLA layers with DeepSeek Sparse Attention (every fourth; kv_lora_rank 512, no RoPE
    // part: qk_rope_head_dim 0, nope 256, v 256; index_topk 2048). 8 of 288 routed experts + 1 shared, layers 0-2 dense.
    // The indexer's pooled keys (about 0.7 KiB a token in BF16) are not counted. 320B/18B is from codersera's launch guide
    // and the LLM Architecture Gallery (the card was not read; Hugging Face lists 321B); whether that includes the vision
    // encoder and MTP layer isn't said. Released 2026-08-26 in FP8 (e4m3), with a BF16 repo. Perplexity's Hydra 1 Flash is
    // post-trained from it (llm-releases.com).
    Object.assign({}, G, MLA, { id: 'glm-5.3-flash', name: 'GLM-5.3 Flash 320B-A18B (MoE, KDA + MLA, sparse)', total: 320, active: 18, layers: 45, hidden: 4096, qHeads: 64, mlaRope: 0, mlaNope: 256, mlaV: 256, linFrac: 34 / 45, linStateMB: 4.194, sparseTopK: 2048, experts: 288, topk: 8, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/zai-org/GLM-5.3-Flash', alsoRepos: ['zai-org/GLM-5.3-Flash-BF16', 'perplexity-ai/hydra-1-flash'] }),
    // Qwen3.8-Flash-Next (model card's overview): 12 × (3 Gated DeltaNet + 1 Qwen Sparse Attention) layers; DeltaNet 48 value
    // heads × 128 (a 48 × 128 × 128 fp32 state); QSA 24 query / 2 KV heads of 256 with an indexer budget of 2048 tokens;
    // 10 routed of 512 experts + 1 shared. Like Qwen4 35B-A3B, total includes the 51B n-gram embedding table (card: "125B
    // with 6B activated, plus 51B n-gram embedding and 4B MTP") and leaves the MTP layer out. 262,144 native context (1M
    // extended). Released 2026-08 with an FP8 repo. Nex AGI's Nex-IC-Flash is built on it (llm-releases.com).
    Object.assign({}, G, { id: 'qwen38-flash-next', weightOmissions: ['multi-token prediction weights'], name: 'Qwen3.8-Flash-Next 125B-A6B (MoE, Gated DeltaNet hybrid, sparse)', total: 176, active: 6, layers: 48, hidden: 2560, qHeads: 24, kvHeads: 2, headDim: 256, linFrac: 0.75, linStateMB: 3.146, sparseTopK: 2048, experts: 512, topk: 10, maxCtx: 262144, wprec: 'fp8', source: 'https://huggingface.co/Qwen/Qwen3.8-Flash-Next', alsoRepos: ['nex-agi/Nex-IC-Flash'] }),
    // NVIDIA Nemotron-Labs Cascade-3 30B-A3B: post-trained from Nemotron 3 Nano 30B-A3B Base, whose shape it keeps. 52 blocks
    // of one mixer each: 23 Mamba-2, 23 MoE and 6 GQA attention (32 query / 2 KV heads of 128, NoPE). Only the 29 Mamba-2
    // and attention blocks are counted as layers here, so the 6 attention layers keep KV (6 KiB a token in BF16) and the
    // 23 Mamba-2 layers a fixed state: 64 heads × 64 head dim × 128 state × 4 bytes (fp32, as vLLM's example runs it); the
    // conv state (about 0.04 MB a layer) is left out. The MoE blocks' weights count in total; tensor-parallel and expert
    // all-to-all traffic are counted on 29 layers rather than 52 blocks and 23 MoE blocks. 6 of 128 routed experts + 1
    // shared. Hidden size, heads, experts and 31.58B total from the model card; Mamba-2 dims and head dim from the Nemotron
    // 3 Nano technical report (arXiv 2512.20848, Table 1); 3.2B active (3.6B with embeddings) is NVIDIA's figure for the
    // base. Released 2026-12-18 in BF16 (SSM parameters in F32).
    Object.assign({}, G, { id: 'nemotron-cascade-3-30b-a3b', name: 'NVIDIA Nemotron-Labs Cascade-3 30B-A3B (MoE, Mamba-2 hybrid)', total: 31.58, active: 3.2, layers: 29, hidden: 2688, qHeads: 32, kvHeads: 2, headDim: 128, linFrac: 23 / 29, linStateMB: 2.097, experts: 128, topk: 6, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/nvidia/Nemotron-Labs-Cascade-3-30B-A3B' }),
    // Meta Muse Glimmer 1.5 30B: dense, 52 layers of gated GQA (32 query / 2 KV heads of 128), three 2048-token
    // sliding-window layers to each global NoPE layer (39 + 13). Layers, heads, window and the 1M context from vLLM's recipe
    // and the LLM Architecture Gallery (52 KiB of KV a token in BF16 with full windows, 13 KiB per added token after);
    // head dim 128 from Unsloth's guide; hidden size 6656 from a dev.to reading of config.json (no other source gives it).
    // 29.6B includes the ~1.8B ViT-G/14 perception encoder, and is used for active too, so per-token compute is about 6%
    // high. Released 2026-12-18 in BF16, with INT4 and NVFP4 repos trained by quantization-aware distillation.
    Object.assign({}, G, { id: 'muse-glimmer-1.5-30b', name: 'Meta Muse Glimmer 1.5 30B', total: 29.6, active: 29.6, layers: 52, hidden: 6656, qHeads: 32, kvHeads: 2, headDim: 128, swaFrac: 39 / 52, swaWindow: 2048, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/meta-models/Muse-Glimmer-1.5-30B' }),
    // Mistral 5 Flash Preview and Mistral 5 Nano Preview (NemoChonk, 2026-12-17). Shapes from the params.json Ollama
    // republishes (ollama.com/library/mistral-5-flash and mistral-5-nano, the model blob): hybrid_layer_pattern gives
    // each of 92 (Nano: 72) blocks one mixer, as Nemotron-H does: M Gated DeltaProduct, * sparse MQA, E MoE, - dense
    // FFN. Only the 40 + 12 (Nano: 32 + 8) DeltaProduct and attention blocks are counted as layers, matching the LLM
    // Architecture Gallery's 52 (40) blocks. MQA: 32 (16) query heads and 1 KV head of 256; a DSA indexer picks 2048
    // positions (dsa.topk). DeltaProduct state: 40 (24) value heads × 128 key dim × 64 value dim × 4 bytes (fp32), the
    // same with its 3 Householder steps; the conv state is left out. 10 of 512 routed experts + 1 shared, in a 1536 (768)
    // latent. The indexer's keys (one of 128 a token per attention layer) aren't counted: 12 (8) KiB of KV a token in BF16
    // here, 15 (10) KiB with them, as the gallery gives. 422.1B/24.1B and 95.2B/6.7B from the gallery and Ollama;
    // whether that includes the vision encoder and MTP layer isn't said. Nano's Hugging Face checkpoint is MXFP4
    // (computingforgeeks' guide; its params.json marks routed experts MXFP4 and attention FP8). Flash's released
    // precision isn't stated in a source read: its params.json marks the routed experts MXFP4-trained
    // (experts_fake_quant), so it is sized as Nano is.
    Object.assign({}, G, { id: 'mistral-5-flash-preview', name: 'Mistral 5 Flash Preview 422B-A24B (MoE, Gated DeltaProduct hybrid, sparse)', total: 422.1, active: 24.1, layers: 52, hidden: 5632, qHeads: 32, kvHeads: 1, headDim: 256, linFrac: 40 / 52, linStateMB: 1.311, sparseTopK: 2048, experts: 512, topk: 10, maxCtx: 1048576, wprec: 'fp4', source: 'https://huggingface.co/mistralai/NemoChonk-Flash-422B-A24B-Preview' }),
    Object.assign({}, G, { id: 'mistral-5-nano-preview', name: 'Mistral 5 Nano Preview 95B-A7B (MoE, Gated DeltaProduct hybrid, sparse)', total: 95.2, active: 6.7, layers: 40, hidden: 3072, qHeads: 16, kvHeads: 1, headDim: 256, linFrac: 32 / 40, linStateMB: 0.786, sparseTopK: 2048, experts: 512, topk: 10, maxCtx: 1048576, wprec: 'fp4', source: 'https://huggingface.co/mistralai/NemoChonk-Nano-95B-A7B-Preview' }),
    // Tencent Hy4.1-flash (model card, 2026-12-24): 42 layers of gated MLA (kv_lora_rank 512, rope 64, nope 192, v 256),
    // 2 sparse then 10 × (3 sliding-window + 1 sparse): 30 layers with a 512-token window (511 preceding plus the current
    // one) and 12 sparse layers that select up to 2,048 tokens. The sparse layers have 32 query heads and the window
    // layers 64: all are sized at 64, so the sparse layers' attention compute is counted twice over. 16 of 512 routed
    // experts + 1 shared, layer 0 dense. total is the 155.5B backbone plus the 63.5B Engram tables, which like Qwen4's
    // n-gram tables are held with the weights but looked up, not multiplied, so active is the card's 11.3B per text
    // token; the 0.43B vision encoder and the 0.85B DFly2.1 drafter are left out. The IndexPool keys aren't counted
    // (13.5 KiB a token in BF16 here, 14.25 KiB in the LLM Architecture Gallery). Released in BF16, with an INT4 repo.
    Object.assign({}, G, MLA, { id: 'hy4.1-flash', weightOmissions: ['vision encoder and projection weights', 'speculative-decoding drafter (DFly2.1)'], name: 'Tencent Hy4.1-flash 220B-A12B (MoE, MLA, sliding window + sparse)', total: 219, active: 11.3, layers: 42, hidden: 3072, qHeads: 64, mlaNope: 192, mlaV: 256, swaFrac: 30 / 42, swaWindow: 512, sparseTopK: 2048, experts: 512, topk: 16, maxCtx: 1048576, wprec: 'fp8', source: 'https://huggingface.co/tencent/Hy4.1-flash', alsoRepos: ['tencent/Hy4.1-flash-INT4'] }),
  ];
  const MODEL_DEFAULTS = { attn: 'gqa', globalKvHeads: 0, globalHeadDim: 0, kvShared: 0, experts: 0, topk: 0, swaFrac: 0, swaWindow: 0, linFrac: 0, linStateMB: 0, kvKeep: 1, sparseTopK: 0, mlaLatent: 512, mlaRope: 64, mlaNope: 128, mlaV: 128, wprec: 'fp8' };
  const GPU_DEFAULTS = { tfFp8: 0, tfFp4: 0, nodeKW: 0, price: 0, vendor: '' };

  // ---------- validation ----------
  const slug = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'item';
  function check(entry, fields, defaults, kind) {
    const errors = [];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, errors: [kind + ' entry must be an object.'] };
    const out = Object.assign({}, defaults);
    const nameKey = kind === 'GPU' ? 'label' : 'name';
    out.id = entry.id ? String(entry.id).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 60) : slug(entry[nameKey]);
    for (const f of fields) {
      let v = entry[f.k];
      if (v === undefined || v === null || v === '') {
        if (f.required) errors.push(`${kind} "${entry[nameKey] || entry.id || '?'}": missing ${f.label} (${f.k}).`);
        continue;
      }
      if (f.type === 'text') { out[f.k] = String(v).slice(0, 300); continue; }
      if (f.type === 'enum') {
        v = String(v).toLowerCase();
        if (!f.opts.includes(v)) { errors.push(`${kind} "${entry[nameKey] || out.id}": ${f.k} must be one of ${f.opts.join(', ')}.`); continue; }
        out[f.k] = v; continue;
      }
      v = Number(v);
      if (!isFinite(v)) { errors.push(`${kind} "${entry[nameKey] || out.id}": ${f.k} must be a number.`); continue; }
      if (f.int) v = Math.round(v);
      if (v < f.min || v > f.max) { errors.push(`${kind} "${entry[nameKey] || out.id}": ${f.k} = ${v} is outside ${f.min}–${f.max}${f.unit ? ' ' + f.unit : ''}.`); continue; }
      out[f.k] = v;
    }
    if (kind === 'Model' && entry.weightOmissions !== undefined) {
      if (!Array.isArray(entry.weightOmissions) || !entry.weightOmissions.every(x => typeof x === 'string' && x.trim()))
        errors.push('weightOmissions must be a list of component names.');
      else out.weightOmissions = [...new Set(entry.weightOmissions.map(x => x.trim().slice(0, 100)))].slice(0, 25);
    }
    if (kind === 'Model' && out.active > out.total) errors.push(`Model "${out.name}": active params (${out.active}B) exceed total (${out.total}B).`);
    if (kind === 'Model' && (out.swaFrac || 0) + (out.linFrac || 0) > 1) errors.push(`Model "${out.name}": sliding-window and linear-attention shares add up to more than all layers.`);
    if (kind === 'Model' && out.experts > 0 && !(out.topk > 0 && out.topk < out.experts)) errors.push(`Model "${out.name}": experts per token must be between 1 and ${out.experts - 1}.`);
    if (kind === 'Model' && out.experts > 0 && out.active >= out.total) errors.push(`Model "${out.name}": an MoE model needs active params below total params.`);
    return { ok: errors.length === 0, errors, value: out };
  }
  const validateGPU = g => check(g, GPU_FIELDS, GPU_DEFAULTS, 'GPU');
  const validateModel = m => check(m, MODEL_FIELDS, MODEL_DEFAULTS, 'Model');

  // ---------- spec sheets ----------
  // A spec sheet is JSON: { "kind": "inference-sizer/catalog", "version": 1, "gpus": [...], "models": [...] }.
  // An entry whose id matches a built-in one replaces it ("update via spec sheet"); new ids are added.
  // A single GPU or model object, or a Hugging Face config.json, is also accepted.
  const SHEET_KIND = 'inference-sizer/catalog';
  function parseSheet(text) {
    let j;
    try { j = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { return { ok: false, errors: ['Not valid JSON: ' + e.message], gpus: [], models: [] }; }
    const res = { ok: true, errors: [], gpus: [], models: [], notes: [] };
    if (!j || typeof j !== 'object') return { ok: false, errors: ['Expected a JSON object.'], gpus: [], models: [] };
    let gpus = [], models = [];
    if (Array.isArray(j.gpus) || Array.isArray(j.models)) { gpus = j.gpus || []; models = j.models || []; }
    else if (isHFConfig(j)) { const m = fromHFConfig(j); models = [m.model]; res.notes.push(...m.notes); }
    else if ('hbmGB' in j || 'tfBf16' in j) gpus = [j];
    else if ('layers' in j || 'qHeads' in j) models = [j];
    else return { ok: false, errors: ['Could not recognise this file. Use a spec sheet with "gpus" and/or "models" arrays, a single GPU or model entry, or a Hugging Face config.json.'], gpus: [], models: [] };
    for (const g of gpus) { const r = validateGPU(g); if (r.ok) res.gpus.push(r.value); else res.errors.push(...r.errors); }
    for (const m of models) { const r = validateModel(m); if (r.ok) res.models.push(r.value); else res.errors.push(...r.errors); }
    res.ok = res.errors.length === 0 && (res.gpus.length + res.models.length) > 0;
    if (!res.gpus.length && !res.models.length && !res.errors.length) { res.ok = false; res.errors.push('The file holds no GPUs or models.'); }
    return res;
  }
  function makeSheet(gpus, models) {
    const strip = o => { const c = Object.assign({}, o); delete c.builtin; delete c.custom; return c; };
    return { kind: SHEET_KIND, version: 1, gpus: (gpus || []).map(strip), models: (models || []).map(strip) };
  }
  // Built-ins overlaid with user entries (same id replaces).
  function merge(builtin, custom) {
    const out = builtin.map(x => Object.assign({ builtin: true }, x));
    for (const c of custom || []) {
      const i = out.findIndex(x => x.id === c.id);
      const e = Object.assign({ custom: true }, c);
      if (i >= 0) out[i] = Object.assign(e, { overrides: true }); else out.push(e);
    }
    return out;
  }

  // ---------- Hugging Face config.json ----------
  function isHFConfig(j) {
    const c = j.text_config || j;
    return ('num_hidden_layers' in c || 'n_layer' in c) && ('hidden_size' in c || 'n_embd' in c || 'd_model' in c);
  }
  const first = (o, keys, d) => { for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k]; return d; };
  // Reads architecture fields and estimates parameter counts from the layer shapes (embeddings, attention, MLP/experts).
  function fromHFConfig(j) {
    const notes = [], weightOmissions = [];
    const c = j.text_config ? Object.assign({}, j.text_config) : j;
    if (j.text_config) notes.push('Read the text model from text_config.');
    const layers = +first(c, ['num_hidden_layers', 'n_layer', 'num_layers']);
    const hidden = +first(c, ['hidden_size', 'n_embd', 'd_model']);
    const qHeads = +first(c, ['num_attention_heads', 'n_head', 'num_heads']);
    let kvHeads = +first(c, ['num_key_value_heads', 'num_kv_heads', 'n_head_kv', 'num_attention_groups'], c.multi_query ? 1 : qHeads);  // num_attention_groups: StepFun
    let headDim = +first(c, ['head_dim'], 0) || Math.round(hidden / qHeads);  // GLM-5.3 Flash (MLA) sets head_dim 0
    const V = +first(c, ['vocab_size', 'padded_vocab_size'], 32000);
    const inter = +first(c, ['intermediate_size', 'ffn_hidden_size', 'n_inner'], 4 * hidden);
    const experts = +first(c, ['num_local_experts', 'n_routed_experts', 'num_experts', 'moe_num_experts'], 0) || 0;
    const topk = experts ? +first(c, ['num_experts_per_tok', 'experts_per_token', 'moe_top_k', 'num_experts_per_token', 'top_k_experts', 'top_k'], 2) : 0;
    const moeInter = +first(c, ['moe_intermediate_size', 'expert_intermediate_size'], inter);
    const denseInter = +first(c, ['intermediate_size_mlp'], inter);
    const mla = c.kv_lora_rank != null;
    const mlaLatent = mla ? +c.kv_lora_rank : 512, mlaRope = mla ? +first(c, ['qk_rope_head_dim'], 64) : 64;
    const mlaNope = mla ? +first(c, ['qk_nope_head_dim'], 128) : 128, mlaV = mla ? +first(c, ['v_head_dim'], 128) : 128;
    if (mla) kvHeads = 1;
    // Gemma 4: full-attention layers have their own KV shape (num_global_key_value_heads, global_head_dim), and with
    // attention_k_eq_v keys and values share one tensor there
    let globalKvHeads = c.num_global_key_value_heads != null ? +c.num_global_key_value_heads : 0;
    let globalHeadDim = globalKvHeads && c.global_head_dim != null ? +c.global_head_dim : 0;
    // Inkling: sliding-window layers listed in local_layer_ids with their own swa_num_key_value_heads / swa_head_dim; the
    // plain fields then describe the global layers
    const inkling = Array.isArray(c.local_layer_ids) && c.swa_num_key_value_heads != null;
    if (inkling && (+c.swa_num_key_value_heads !== kvHeads || +first(c, ['swa_head_dim'], headDim) !== headDim)) {
      globalKvHeads = kvHeads; globalHeadDim = headDim !== +first(c, ['swa_head_dim'], headDim) ? headDim : 0;
    }
    if (inkling) { kvHeads = +c.swa_num_key_value_heads; headDim = +first(c, ['swa_head_dim'], headDim); }
    const kvShared = globalKvHeads && c.attention_k_eq_v === true ? 1 : 0;
    if (globalKvHeads) notes.push(`Full-attention layers: ${globalKvHeads} KV heads of ${globalHeadDim || headDim}${kvShared ? ', keys and values in one tensor' : ''}; sliding-window layers: ${kvHeads} of ${headDim}.`);
    // DeepSeek V4 compressed attention: one shared KV head (head_dim, of which qk_rope_head_dim is RoPE) per layer, kept
    // for 1 in compress_ratios[layer] tokens. Sized like MLA: a latent of head_dim − rope plus the rope part per kept token.
    let csa = false, kvKeep = 1;
    if (!mla && kvHeads === 1 && Array.isArray(c.compress_ratios) && /^deepseek_v4$/.test(String(c.model_type || ''))) {
      csa = true;
      const r = c.compress_ratios.map(Number);
      kvKeep = +(r.reduce((a, x) => a + (x > 0 ? 1 / x : 1), 0) / r.length).toFixed(4);
      notes.push(`Compressed attention: KV kept for ${(kvKeep * 100).toFixed(1)}% of tokens on average (layers with ratio 0 counted as uncompressed); the ${c.sliding_window || 0}-token window each layer also keeps is not added.`);
    } else if (Array.isArray(c.compress_ratios)) notes.push(`compress_ratios is set but this importer reads it only for DeepSeek V4 (model_type ${c.model_type}); KV is sized without compression.`);
    // Bienenelfe 1.1: kv_source_layers names the layer whose K/V each layer reads; a full-attention layer that reads another
    // layer's K/V stores none, so the share that store their own becomes kvKeep
    if (!csa && Array.isArray(c.kv_source_layers) && Array.isArray(c.layer_types) && c.kv_source_layers.length === c.layer_types.length) {
      const full = c.layer_types.map((t, i) => i).filter(i => !/slid|linear/i.test(String(c.layer_types[i])));
      const own = full.filter(i => +c.kv_source_layers[i] === i).length;
      if (full.length && own < full.length) {
        kvKeep = +(own / full.length).toFixed(4);
        notes.push(`Shared KV: ${own} of ${full.length} full-attention layers store their own K/V (kv_source_layers), sized as kvKeep ${kvKeep}; attention below top-k is then undercounted.`);
      }
    }
    const ropeD = +first(c, ['qk_rope_head_dim'], 64);
    // sliding window
    let swaFrac = 0, swaWindow = 0;
    if (inkling && c.sliding_window_size) { swaFrac = +(c.local_layer_ids.length / layers).toFixed(3); swaWindow = +c.sliding_window_size; }
    else if (Array.isArray(c.layer_types) && c.sliding_window) {
      const n = c.layer_types.filter(t => /slid/i.test(String(t))).length;
      swaFrac = +(n / c.layer_types.length).toFixed(3); swaWindow = +c.sliding_window;
    } else if (c.sliding_window && c.use_sliding_window === true) { swaFrac = 1; swaWindow = +c.sliding_window; }
    // Amazon Ergo: every n-th layer global, the rest a local_attention_window
    else if (c.local_attention_window && c.global_attention_every_n_layers > 1) {
      swaFrac = +((layers - Math.floor(layers / c.global_attention_every_n_layers)) / layers).toFixed(3); swaWindow = +c.local_attention_window;
    }
    else if (c.attention_chunk_size && c.no_rope_layers) {
      const n = c.no_rope_layers.filter(x => x).length;
      swaFrac = +(n / c.no_rope_layers.length).toFixed(3); swaWindow = +c.attention_chunk_size;
      notes.push('Chunked-attention layers modelled as sliding-window layers.');
    }
    if (c.sliding_window && !swaFrac && !csa) notes.push('sliding_window is set but not enabled for these layers; KV is sized for full attention.');
    // NVIDIA Nemotron-H (Nemotron 3 Nano, Cascade-3): hybrid_override_pattern gives each block's one mixer: M Mamba-2,
    // * attention, E MoE, - dense MLP. The sizer's layers are the M and * blocks; MoE and MLP blocks hold weights only.
    const hyb = typeof c.hybrid_override_pattern === 'string' && /^[ME*-]+$/.test(c.hybrid_override_pattern) ? c.hybrid_override_pattern : '';
    const hn = ch => hyb.split('').filter(x => x === ch).length;
    const hM = hn('M'), hA = hn('*'), hE = hn('E'), hD = hn('-');
    const sizeLayers = hyb ? hM + hA : layers;
    if (hyb) notes.push(`Hybrid blocks (hybrid_override_pattern): ${hM} Mamba-2, ${hA} attention, ${hE} MoE, ${hD} MLP; the ${hM + hA} Mamba-2 and attention blocks are counted as layers.`);
    // linear-attention layers (Qwen3-Next / Qwen3.5 Gated DeltaNet: layer_types "linear_attention" or full_attention_interval;
    // Kimi Delta Attention in GLM-5.3 Flash: linear_attn_config with kda_layers, num_heads and head_dim)
    let linFrac = 0, linStateMB = 0;
    const lac = c.linear_attn_config || {};
    const linN = hyb ? hM : Array.isArray(c.layer_types) ? c.layer_types.filter(t => /linear/i.test(String(t))).length
      : Array.isArray(lac.kda_layers) ? lac.kda_layers.length
      : c.full_attention_interval > 1 ? layers - Math.floor(layers / c.full_attention_interval) : 0;
    if (linN) {
      linFrac = +(linN / sizeLayers).toFixed(4);
      // Mamba-2: heads × head dim × SSM state; linear attention: value heads × key dim × value dim
      const vh = hyb ? +first(c, ['mamba_num_heads'], 0) : +first(c, ['linear_num_value_heads'], first(lac, ['num_heads'], qHeads));
      const kd = hyb ? +first(c, ['mamba_head_dim'], 0) : +first(c, ['linear_key_head_dim'], first(lac, ['head_dim'], 128));
      const vd = hyb ? +first(c, ['ssm_state_size', 'state_size'], 0) : +first(c, ['linear_value_head_dim'], first(lac, ['head_dim'], 128));
      linStateMB = +(vh * kd * vd * 4 / 1e6).toFixed(3);
      notes.push(`${linN} ${hyb ? 'Mamba-2' : 'linear-attention'} layers: a ${linStateMB} MB state per layer per sequence (fp32), no KV per token.`);
    }
    // sparse attention: an index picks the tokens each query attends (DeepSeek Sparse Attention and its descendants:
    // index_topk, nested as dsa_config.index_topk in Kimi K3.1, indexer_budget in Qwen4). MiniMax M3: block-sparse,
    // sparse_topk_blocks blocks of sparse_block_size tokens, at the top level or nested as sparse_attention_config.
    // StepFun Step 5: region-sparse, sparse_config.topk regions of region_block_size tokens (when sparse_config.enabled).
    const dsa = c.dsa_config || {}, msa = Object.assign({}, c, c.sparse_attention_config), step = c.sparse_config || {};
    const sparseTopK = +(c.index_topk || dsa.index_topk || c.indexer_budget || 0)
      || (msa.use_sparse_attention && msa.sparse_topk_blocks ? +msa.sparse_topk_blocks * +first(msa, ['sparse_block_size'], 128) : 0)
      || (step.enabled === true && step.topk ? +step.topk * +first(step, ['region_block_size'], 1) : 0);
    if (sparseTopK) notes.push(`Sparse attention: each query attends ${sparseTopK} selected tokens.`);
    // n-gram embedding tables (Qwen4): looked up, not multiplied, so not active, but held with the weights
    if (c.ngram_vocab_size_base) {
      weightOmissions.push('n-gram embedding tables');
      notes.push('The config has n-gram embedding tables: their parameters are not counted in total. Add them from the model card.');
    }
    if (j.text_config && j.vision_config) weightOmissions.push('vision encoder and projection weights');
    if (+first(c, ['num_nextn_predict_layers', 'num_next_n_predict_layers'], 0) > 0) weightOmissions.push('multi-token prediction weights');
    // context
    let maxCtx = +first(c, ['max_position_embeddings', 'n_positions', 'seq_length', 'max_sequence_length', 'model_max_length'], 4096);
    const rs = c.rope_scaling;
    if (rs && rs.factor && rs.original_max_position_embeddings) maxCtx = Math.max(maxCtx, Math.round(rs.factor * rs.original_max_position_embeddings));
    // which layers are MoE
    let moeLayers = experts ? layers : 0;
    if (experts && c.first_k_dense_replace != null) moeLayers = layers - c.first_k_dense_replace;
    if (experts && c.interleave_moe_layer_step > 1) moeLayers = Math.floor(layers / c.interleave_moe_layer_step);
    if (experts && c.decoder_sparse_step > 1) moeLayers = Math.floor(layers / c.decoder_sparse_step);
    if (experts && Array.isArray(c.mlp_only_layers)) moeLayers -= c.mlp_only_layers.length;
    if (experts && Array.isArray(c.moe_layers)) moeLayers = c.moe_layers.length;
    if (hyb) moeLayers = experts ? hE : 0;
    const denseLayers = hyb ? hD + (experts ? 0 : hE) : layers - moeLayers;
    // attention params per layer
    let attnP;
    if (csa) {
      const qP = c.q_lora_rank ? hidden * c.q_lora_rank + c.q_lora_rank * qHeads * headDim : hidden * qHeads * headDim;
      const oP = c.o_lora_rank ? qHeads * headDim * c.o_lora_rank + c.o_lora_rank * hidden : qHeads * headDim * hidden;
      attnP = qP + hidden * headDim + oP;
    } else if (mla) {
      const qk = mlaNope + mlaRope;
      const qP = c.q_lora_rank ? hidden * c.q_lora_rank + c.q_lora_rank * qHeads * qk : hidden * qHeads * qk;
      attnP = qP + hidden * (mlaLatent + mlaRope) + mlaLatent * qHeads * (mlaNope + mlaV) + qHeads * mlaV * hidden;
    } else attnP = hidden * qHeads * headDim * 2 + hidden * kvHeads * headDim * 2;
    // Nemotron-H's MLPs and experts use squared ReLU (relu2): two matrices, not three
    const gated = !(c.hidden_act === 'gelu' && /gpt2|bloom|opt/.test(c.model_type || '')) && !/^relu2$/.test(String(c.mlp_hidden_act || ''));
    const mlp = n => (gated ? 3 : 2) * hidden * n;
    const sharedN = +first(c, ['n_shared_experts', 'num_shared_experts'], 0) || 0;
    const sharedExplicit = +first(c, ['shared_expert_intermediate_size', 'moe_shared_expert_intermediate_size'], 0);
    const sharedInter = sharedExplicit || sharedN * moeInter;
    // Mamba-2 mixer: in_proj to x, z, B, C and dt; out_proj back
    const dIn = hyb ? +first(c, ['mamba_num_heads'], 0) * +first(c, ['mamba_head_dim'], 0) : 0;
    const mambaP = hyb ? hidden * (2 * dIn + 2 * +first(c, ['n_groups'], 1) * +first(c, ['ssm_state_size'], 0) + +first(c, ['mamba_num_heads'], 0)) + dIn * hidden : 0;
    const llama4Shared = /llama4/.test(c.model_type || '') && experts ? mlp(moeInter) : 0;
    const expertP = mlp(moeInter);
    const tied = j.tie_word_embeddings === true || c.tie_word_embeddings === true;
    const emb = V * hidden * (tied ? 1 : 2);
    const perMoE = experts * expertP + (sharedInter ? mlp(sharedInter) : 0) + llama4Shared + hidden * experts;
    const total = emb + (hyb ? hA * attnP + hM * mambaP : layers * attnP) + denseLayers * mlp(denseInter) + moeLayers * perMoE;
    const active = total - moeLayers * (experts - topk) * expertP;
    notes.push('Parameter counts are estimated from layer shapes; check them against the model card.');
    const name = String(first(j, ['_name_or_path', 'name_or_path'], '') || '').split('/').pop() || (c.model_type ? c.model_type + ' ' + (total / 1e9).toFixed(0) + 'B' : 'Imported model');
    const model = {
      ...(weightOmissions.length ? { weightOmissions } : {}),
      name, total: +(total / 1e9).toFixed(2), active: +(active / 1e9).toFixed(2), layers: sizeLayers, hidden, qHeads, kvHeads, headDim,
      attn: mla || csa ? 'mla' : 'gqa',
      mlaLatent: csa ? headDim - ropeD : mlaLatent, mlaRope: csa ? ropeD : mlaRope, mlaNope: csa ? headDim - ropeD : mlaNope, mlaV: csa ? headDim : mlaV,
      globalKvHeads, globalHeadDim, kvShared, kvKeep, experts, topk, swaFrac, swaWindow, linFrac, linStateMB, sparseTopK, maxCtx,
      wprec: /fp8|float8/i.test(JSON.stringify(j.quantization_config || '')) ? 'fp8' : /mxfp4|nvfp4|fp4/i.test(JSON.stringify(j.quantization_config || '')) ? 'fp4' : 'fp8',
    };
    return { model, notes };
  }

  function weightCoverage(model) {
    const omissions = Array.isArray(model?.weightOmissions) ? model.weightOmissions.filter(x => typeof x === 'string' && x.trim()) : [];
    return { status: omissions.length ? 'partial' : 'estimated', omissions, verifiedFit: false };
  }

  const api = { weightCoverage, GPU_FIELDS, MODEL_FIELDS, GPUS, MODELS, MODEL_DEFAULTS, GPU_DEFAULTS, SHEET_KIND, validateGPU, validateModel, parseSheet, makeSheet, merge, fromHFConfig, isHFConfig, slug };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SizerCatalog = api;
})(this);
