// vLLM 0.36 changes for vllm-preflight. vLLM v0.36.0 (25 December 2026) lists, under "Breaking Changes &
// Deprecations", changes an engine config can show before the upgrade: EPLB combined with LoRA now fails fast at
// startup, the legacy gptq_gemm and ExllamaLinearKernel are replaced by Humming, nixl-cu12 is no longer in the CUDA 13
// release images, prefix_cache_retention_interval is restricted to 0 or None for Mamba models, and the ROCm image moves
// to ROCm 10.1 on PyTorch 2.14. Request validation also tightens (out-of-range top_k and stream_interval get HTTP 400,
// unreachable media URLs HTTP 422 after retries): that is a note for the callers, made once per run.
//
// Source: https://newreleases.io/project/pypi/vllm/release/0.36.0 (the release notes; each finding links its PR).
export const NOTES_036 = 'https://newreleases.io/project/pypi/vllm/release/0.36.0';
const PR = n => `https://github.com/vllm-project/vllm/pull/${n}`;

const on = v => v === true || (typeof v === 'string' && /^(true|1|yes|on)$/i.test(v.trim())) || v === 1;
// a model with Mamba layers: pure Mamba checkpoints, and the well-known hybrids built on Mamba or Mamba2 layers
const MAMBA = /(^|[/_-])mamba/i;
const HYBRID = /jamba|nemotron-?h\b|falcon-?h1|granite-4/i;
const VLLM_IMAGE = /(^|\/)vllm(-openai(-rocm)?)?(:|@|$)/i;
const unset = v => v === null || v === undefined || v === 0 || (typeof v === 'string' && /^(0|none|null)$/i.test(v.trim()));

// one engine: { s: its settings, p: its profile, model, platform, add(severity, id, setting, message, advice, source) }
export function check036({ s, p, model, platform, add }) {
  if (on(s.enable_eplb) && on(s.enable_lora)) {
    add('error', 'eplb-lora', '--enable-eplb with --enable-lora', '0.36 refuses to combine expert-parallel load balancing (EPLB) with LoRA: an engine that sets both fails fast at startup.',
      'Before upgrading, split the engine: serve the LoRA adapters from replicas without --enable-eplb, or keep EPLB and drop --enable-lora on this one.', PR(72374));
  }

  const q = typeof s.quantization === 'string' ? s.quantization.trim() : '';
  if (/^gptq$/i.test(q)) {
    add('warning', 'gptq-kernels', `--quantization ${q}`, '0.36 replaces the legacy gptq_gemm and ExllamaLinearKernel GPTQ kernels with Humming (WNA16): this engine forces the gptq method, so it runs on a different kernel after the upgrade. The release notes give no throughput or accuracy figures for the switch.',
      'Stage the model on 0.36 and compare throughput, latency and a few reference outputs before the rollout.', PR(73517));
  } else if (!q && model && /gptq/i.test(model)) {
    add('info', 'gptq-kernels', `model ${model}`, '0.36 replaces the legacy gptq_gemm and ExllamaLinearKernel GPTQ kernels with Humming (WNA16). This looks like a GPTQ checkpoint with the method left to auto-detection: if it ran on a legacy kernel, it runs on Humming after the upgrade.',
      'Check the startup log for the GPTQ kernel in use today; if it was a legacy one, stage a throughput and output comparison.', PR(73517));
  }

  const named = [...p.args, ...Object.entries(p.env).flatMap(([k, v]) => [k, v ?? ''])].map(String).find(w => /nixl[-_]cu12/i.test(w));
  if (named) {
    add('warning', 'nixl-cu12', named.length > 80 ? 'nixl-cu12' : named, '0.36 drops nixl-cu12 from its CUDA 13 release images. This engine names nixl-cu12 in its command or environment: on the 0.36 image a step or path that expects it fails or installs a CUDA 12 build beside CUDA 13.',
      'Use the NIXL build the 0.36 image ships for CUDA 13, and remove the nixl-cu12 install or path from the start command.', PR(71639));
  }

  if ('prefix_cache_retention_interval' in s && !unset(s.prefix_cache_retention_interval) && model) {
    const v = s.prefix_cache_retention_interval;
    if (MAMBA.test(model)) add('error', 'mamba-prefix-retention', `--prefix-cache-retention-interval ${v}`, `0.36 restricts prefix_cache_retention_interval to 0 or None for Mamba models; ${model} sets ${v}, which 0.36 no longer accepts.`,
      'Drop the setting (or set 0) on this engine before upgrading.', PR(72081));
    else if (HYBRID.test(model)) add('warning', 'mamba-prefix-retention', `--prefix-cache-retention-interval ${v}`, `0.36 restricts prefix_cache_retention_interval to 0 or None for Mamba models. ${model} is a hybrid with Mamba layers; the release notes do not say whether hybrids count.`,
      'Stage the engine on 0.36 with this setting, or drop it, before the rollout.', PR(72081));
  }

  if (platform === 'rocm' && p.image && VLLM_IMAGE.test(p.image)) {
    add('info', 'rocm-image', `image ${p.image}`, '0.36\'s ROCm image is ROCm 10.1 on PyTorch 2.14: anything built against the image\'s PyTorch or ROCm libraries (a derived image, mounted extensions) must be rebuilt.',
      'Rebuild derived images on vllm/vllm-openai-rocm:v0.36.0, and check that the nodes\' amdgpu driver supports ROCm 10.1 user space.', PR(62530));
  }
}

// once per run, when any engine takes 0.36's changes: what the callers see
export function fleet036(names) {
  if (!names.length) return [];
  return [{
    id: 'request-validation', since: '0.36.0', profile: names.join(', '), severity: 'info', setting: 'requests',
    message: '0.36 validates requests more strictly: an out-of-range top_k or stream_interval gets HTTP 400, and a media URL that stays unreachable after retries gets HTTP 422. Clients that relied on the old behavior see new 4xx errors, not a changed answer.',
    advice: 'Before the rollout, look in gateway logs for requests with top_k or stream_interval and for multimodal requests with remote media URLs; make sure retries and alerts treat these 4xx as client errors, not engine faults.',
    source: `${PR(71061)} ${PR(63916)}`,
  }];
}
