#!/usr/bin/env node
// Is the Inference Sizer's model catalog still current?
//   1. Each catalog model whose source is a Hugging Face repo: its config.json read again (with the same importer the
//      page uses, catalog.fromHFConfig) and the architecture compared: layers, hidden size, attention and KV heads,
//      attention kind, experts and top-k. A difference is "drift" (the repo changed, or the catalog was wrong).
//   2. New open-weight models from the organizations the catalog already follows, published in the last --days (45)
//      with at least --min-likes (25): candidates to add. Adding one stays a person's call (inference-sizer/docs/CATALOG.md).
// Weekly in .github/workflows/refresh.yml, which opens or updates one "model catalog" issue when anything is found.
//
//   node scripts/check-catalog.mjs [--json] [--days 45] [--min-likes 25]    (HF_TOKEN: also check gated repos)
//   node scripts/check-catalog.mjs --from catalog.json                       Markdown from a saved --json result
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const C = require('../inference-sizer/src/catalog.js');
const HF = 'https://huggingface.co';
export const FIELDS = ['layers', 'hidden', 'qHeads', 'kvHeads', 'globalKvHeads', 'attn', 'experts', 'topk', 'sparseTopK'];
// New repos looked at and left out on purpose, with why: listed under "Reviewed" in the issue instead of as new models.
// Remove an entry when the reason no longer holds.
export const REVIEWED = {
  'Amazon-FMR/Ergo-dspark': 'a 5-layer speculative-decoding draft for Amazon Ergo, not a model of its own',
  'reflection/Beam-1.0-501B-A23B-DFlash2': 'a speculative-decoding draft for Reflection Beam 1.0, not a model of its own',
  'openbmb/MiniCPM5-15B-A2.5B-DSpark': 'a speculative-decoding draft for MiniCPM5 15B-A2.5B, not a model of its own',
  'openbmb/MiniCPM5-15B-A2.5B-LiteRT': 'MiniCPM5 15B-A2.5B converted for on-device runtimes, not a new model',
  'MiniMaxAI/MiniMax-H3-Image-PE': 'an image model, not served as an LLM',
  'deepseek-ai/DeepSeek-V4.1-Flash-1017': 'a causal encoder-decoder with a separate 196B Engram memory, KV compressed on 4 layers and shared by the rest, and different active parameters for prefill (8B) and decode (16B): not a shape the sizer models yet; see inference-sizer/docs/CATALOG.md',
  'thinkingmachines/Inkling-2-Mini': 'a looped model (24 stored layers run as 48): the sizer has no field for layers that share weights, and the KV kept per loop pass is not published',
  'ricursiveAI/Ripple-65B-Preview-DFlash2': "a 5-layer speculative-decoding draft for Ripple-65B Preview, not a model of its own",
  'thinkingmachines/TML-d24-varloop-research': "Inkling 2 Mini's variable-loop research counterpart (24 stored layers, the middle 12 run 1 to 5 times, chosen at inference): no field for layers that share weights, and its card says not for production",
  'google/medgemma-2-E4B-it': 'Gemma 4 E4B with medical training, for edge and mobile (4.5B effective, about 8B with per-layer embeddings): the sizer has no field for per-layer embeddings',
  'thinkingmachines/Inkling-2-Mini-Base': "Inkling 2 Mini's base checkpoint: looped like Inkling 2 Mini (no field for layers that share weights)",
  'deepseek-ai/DeepSeek-V4.1-Flash-1214': 'an update of DeepSeek V4.1 Flash (causal encoder-decoder with Engram memory and shared KV): not a shape the sizer models yet; see DeepSeek-V4.1-Flash-1017',
  'Aleph-Alpha/Bienenelfe-Mini': 'Bienenelfe 1.1\'s small sibling (11.9B/0.65B, 20 query / 2 KV heads on a 1024 model width): head dim and the full-layer layout not published in a source read yet',
  'Aleph-Alpha/Bienenelfe-Mini-Base': 'the base checkpoint of Bienenelfe-Mini (see that entry)',
  'Aleph-Alpha/Bienenelfe-Mini-SFT': 'the SFT checkpoint of Bienenelfe-Mini (see that entry)',
  'mistralai/NemoChonk-Flash-422B-A24B-Preview': 'Mistral 5 Flash Preview (422.1B/24.1B, 40 Gated DeltaProduct + 12 sparse MQA blocks): hidden size, head dim and the DeltaProduct state shape are in params.json, which could not be read; see inference-sizer/docs/CATALOG.md',
  'mistralai/NemoChonk-Nano-95B-A7B-Preview': 'Mistral 5 Nano Preview (95.2B/6.7B, 32 Gated DeltaProduct + 8 sparse MQA blocks): same missing figures as Mistral 5 Flash Preview',
  'meta-models/Muse-Glimmer-1.5-30B-assistant': 'a DFlash-2 speculative-decoding drafter for Muse Glimmer 1.5, not a model of its own',
  'nvidia/NVIDIA-Nemotron-3.5-Decision-8B-BF16': 'a decision model (classifier-style), not served as an LLM here',
  'nvidia/NVIDIA-Nemotron-3.5-Bolt-E2B-2GB': 'Gemma 4 E2B post-trained by NVIDIA (5B, 2B effective, per-layer embeddings), here a Q4_K_M GGUF: the sizer has no field for per-layer embeddings',
  'nvidia/NVIDIA-Nemotron-3.5-Bolt-E2B-BF16': 'the BF16 checkpoint of Nemotron 3.5 Bolt E2B (see NVIDIA-Nemotron-3.5-Bolt-E2B-2GB)',
  'google/gmr-v4': 'a 3D face mesh regressor (TFLite vision model), not an LLM',
  'google/gnm-v4': 'a parametric 3D head model, not an LLM',
  'google/glr-v4': 'a facial landmark regressor (TFLite vision model), not an LLM',
  'tencent/Qwen4-35B-A3B-DSpine2-b8': 'a 0.6B speculative-decoding draft for Qwen4 35B-A3B, not a model of its own',
};
// quantized, converted and adapter repos re-publish a model: not new models
const DERIVED = /(gguf|awq|gptq|mlx|exl2|bnb|int4|int8|-fp8|-fp4|nvfp4|mxfp4|-4bit|-8bit|lora|adapter|onnx|eagle|-mtp|draft)/i;
export const repoOf = src => { const m = String(src || '').match(/^https:\/\/huggingface\.co\/([^/]+\/[^/?#]+)/); return m ? m[1] : null; };

export function compare(entry, cfg) {
  const got = C.fromHFConfig(cfg).model, diffs = [];
  for (const f of FIELDS) {
    if (entry[f] === undefined || got[f] === undefined || Number.isNaN(got[f])) continue;
    if ((f === 'globalKvHeads' || f === 'sparseTopK') && !entry[f] && !got[f]) continue;
    if (String(entry[f]) !== String(got[f])) diffs.push({ field: f, catalog: entry[f], config: got[f] });
  }
  return diffs;
}

export async function checkCatalog({ fetchImpl = fetch, days = 45, minLikes = 25, now = Date.now(), models = C.MODELS } = {}) {
  const token = process.env.HF_TOKEN, headers = Object.assign({ accept: 'application/json' }, token ? { authorization: `Bearer ${token}` } : {});
  const get = async url => { const r = await fetchImpl(url, { headers }); if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; } return r.json(); };
  const results = [];
  for (const m of models) {
    const repo = repoOf(m.source);
    if (!repo) { results.push({ id: m.id, status: 'no-source', detail: 'not a Hugging Face repo' }); continue; }
    try {
      const cfg = await get(`${HF}/${repo}/resolve/main/config.json`);
      if (!C.isHFConfig(cfg)) { results.push({ id: m.id, repo, status: 'unreadable', detail: 'config.json has no layer or hidden-size fields' }); continue; }
      const diffs = compare(m, cfg);
      results.push({ id: m.id, repo, status: diffs.length ? 'drift' : 'ok', diffs, detail: diffs.map(d => `${d.field}: catalog ${d.catalog}, config ${d.config}`).join('; ') || 'matches config.json' });
    } catch (e) {
      // gated repos (Llama, Gemma) need a token to read: not drift, just unchecked
      const gated = e.status === 401 || e.status === 403;
      results.push({ id: m.id, repo, status: gated ? 'gated' : 'unreachable', detail: gated ? `${e.message}: needs HF_TOKEN from an account that accepted the license` : e.message });
    }
  }
  // a catalog entry can stand for more repos with the same architecture (MiniMax M3.1 Flash is MiniMax M3's layout)
  const known = new Set(models.flatMap(m => [repoOf(m.source) || '', ...(m.alsoRepos || [])]).map(r => r.toLowerCase()));
  const reviewed = Object.fromEntries(Object.entries(REVIEWED).map(([k, v]) => [k.toLowerCase(), v])), skipped = [];
  const orgs = [...new Set(models.map(m => (repoOf(m.source) || '').split('/')[0]).filter(Boolean))].sort();
  const since = now - days * 86400e3, candidates = [];
  for (const org of orgs) {
    let list;
    try { list = await get(`${HF}/api/models?author=${encodeURIComponent(org)}&sort=createdAt&direction=-1&limit=30&full=false`); } catch { continue; }
    for (const x of list || []) {
      const id = x.id || x.modelId, created = Date.parse(x.createdAt || '');
      if (!id || known.has(id.toLowerCase()) || DERIVED.test(id) || !(created >= since) || (x.likes || 0) < minLikes) continue;
      if (x.pipeline_tag && !/text-generation|image-text-to-text|any-to-any/.test(x.pipeline_tag)) continue;
      if (reviewed[id.toLowerCase()]) { skipped.push({ repo: id, why: reviewed[id.toLowerCase()], url: `${HF}/${id}` }); continue; }
      candidates.push({ repo: id, created: new Date(created).toISOString().slice(0, 10), likes: x.likes || 0, downloads: x.downloads || 0, url: `${HF}/${id}` });
    }
  }
  candidates.sort((a, b) => b.likes - a.likes);
  return { kind: 'catalog-check', checked: results.length, drift: results.filter(r => r.status === 'drift').length, results, candidates, skipped, orgs, days, minLikes };
}

export function catalogMarkdown(R) {
  const L = [];
  const bad = R.results.filter(r => r.status !== 'ok');
  L.push(`Checked ${R.checked} catalog models against their Hugging Face config.json: ${R.results.filter(r => r.status === 'ok').length} match, ${R.drift} differ, ${bad.length - R.drift} could not be checked.`);
  if (bad.length) { L.push('', '| Model | Repo | Status | Detail |', '| --- | --- | --- | --- |'); for (const r of bad) L.push(`| \`${r.id}\` | ${r.repo || '–'} | ${r.status} | ${String(r.detail).replace(/\|/g, '\\|')} |`); }
  L.push('', R.candidates.length ? `**New models** from ${R.orgs.length} organizations the catalog follows (last ${R.days} days, ${R.minLikes}+ likes), not in the catalog yet:` : `No new models from the ${R.orgs.length} organizations the catalog follows in the last ${R.days} days.`);
  for (const c of R.candidates) L.push(`- [${c.repo}](${c.url}) — ${c.created}, ${c.likes} likes, ${c.downloads.toLocaleString('en-US')} downloads`);
  if (R.candidates.length) L.push('', 'To add one: import its config.json on the Sizer page (Models → Import), check it against inference-sizer/docs/CATALOG.md, and add it to inference-sizer/src/catalog.js.');
  if ((R.skipped || []).length) { L.push('', '**Reviewed, not added** (scripts/check-catalog.mjs REVIEWED):'); for (const k of R.skipped) L.push(`- [${k.repo}](${k.url}): ${k.why}`); }
  return L.join('\n') + '\n';
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2), arg = k => { const i = argv.indexOf(`--${k}`); return i >= 0 ? Number(argv[i + 1]) : undefined; };
  const from = argv.indexOf('--from');
  if (from >= 0) process.stdout.write(catalogMarkdown(JSON.parse(fs.readFileSync(argv[from + 1], 'utf8'))));
  else checkCatalog({ days: arg('days') || 45, minLikes: arg('min-likes') ?? 25 }).then(R => {
    process.stdout.write(argv.includes('--json') ? JSON.stringify(R, null, 1) + '\n' : catalogMarkdown(R));
  }, e => { process.stderr.write(`check-catalog: ${e.message}\n`); process.exitCode = 1; });
}
