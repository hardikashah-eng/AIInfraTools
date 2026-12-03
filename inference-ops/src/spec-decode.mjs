// Speculative decoding: how many draft tokens to propose, from the acceptance the engine measured.
//
// vLLM counts, per draft position i, the drafts whose first i+1 tokens were all accepted
// (vllm:spec_decode_num_accepted_tokens_per_pos), and the drafts (vllm:spec_decode_num_drafts). Their ratio c_i is the
// cumulative acceptance curve: rejection sampling stops at the first rejected token, so c_i never rises with i.
//
// With k draft tokens a verification step yields E(k) = 1 + Σ_{i<k} c_i tokens (the target model always adds one).
// It costs a decode step of the target that reads the weights and KV once and computes k+1 tokens per sequence, plus
// k steps of the drafter. At batch B, per step:
//   memory time  Tm(B) = (W + B·kv·ctx) / BW
//   compute time Tc(B) = B · (2·P_active + 4·heads·headDim·layers·ctx) / F    (per token position: weights, attention)
//   T(k, B)      = max(Tm, (k+1)·Tc) + k·d·T(0, B)      d: one draft token's cost relative to a plain decode step
// and the speedup over plain decoding is E(k)·T(0, B) / T(k, B). At small batches the step is memory-bound and the
// extra positions are almost free; past the ridge batch they cost compute, and speculation slows decoding down.
// BW and F are the sizer's achieved fractions of the spec sheet (effDecodeBW, effDecodeComp), so the ridge agrees with
// `aiinfra sizer`. With long contexts the KV reads keep the step memory-bound even at large batches, and speculation
// keeps paying there; with short contexts the ridge comes early.
// Positions beyond the measured ones are extrapolated with the measured conditional acceptance of the last positions.
import { modelFacts, require } from './cli.mjs';

export const METHODS = { ngram: 'prompt lookup (n-gram)', suffix: 'suffix decoding', eagle: 'EAGLE head', eagle3: 'EAGLE-3 head', mtp: 'MTP head', 'draft-model': 'separate draft model' };

// the acceptance curve from counter increases: { drafts, perPos: [accepted at pos 0, 1, …] } → c_i
export function curve({ drafts, perPos }) {
  if (!(drafts > 0)) throw new Error('no speculative drafts in the window: is speculative decoding on, and did the server take traffic?');
  const c = perPos.map(a => Math.min(1, Math.max(0, a / drafts)));
  for (let i = 1; i < c.length; i++) c[i] = Math.min(c[i], c[i - 1]); // counter skew between scrapes can't make it rise
  return c;
}

// extend a measured curve to n positions: each extra position keeps the conditional acceptance c_i / c_{i-1}
// of the measured tail (the mean of the last two ratios)
export function extend(c, n) {
  const out = c.slice(0, n), r = [];
  for (let i = Math.max(1, c.length - 2); i < c.length; i++) if (c[i - 1] > 0) r.push(c[i] / c[i - 1]);
  const q = r.length ? r.reduce((a, b) => a + b, 0) / r.length : c.length ? c[0] : 0;
  while (out.length < n) out.push((out.length ? out[out.length - 1] : 1) * q);
  return out;
}

// the default draft cost per draft token, relative to one decode step of the target
export function draftCost(method, target, draft) {
  if (method === 'ngram' || method === 'suffix') return 0.005; // a CPU lookup: launch overhead only
  if (method === 'draft-model') {
    if (!draft) throw new Error('--method draft-model needs --draft-model ID (or --draft-cost)');
    return Math.max(0.01, draft.weightBytes / target.weightBytes);
  }
  if (method in METHODS) return Math.max(0.02, 1.5 / target.layers); // one transformer layer plus the LM head
  throw new Error(`unknown --method ${method}; one of ${Object.keys(METHODS).join(', ')}`);
}

// the hardware and model terms of the step-time model
export function stepModel({ model = 'llama31-8b', gpu = 'H100', tp = 1, ctx = 4096, kvprec = 'bf16' } = {}) {
  const C = require('../../inference-sizer/src/catalog.js'), M = require('../../inference-sizer/src/model.js');
  const md = C.MODELS.find(m => m.id === model), g = C.GPUS.find(x => x.id === gpu);
  if (!g) throw new Error(`unknown GPU ${gpu}`);
  const f = modelFacts(model, { kvprec, gpu, ctx });
  const F = ({ fp4: g.tfFp4 || g.tfFp8 || g.tfBf16, fp8: g.tfFp8 || g.tfBf16 }[f.wprec] || g.tfBf16) * 1e12 * tp * M.SETTINGS.effDecodeComp;
  const attn = 4 * md.qHeads * md.headDim * md.layers * ctx;
  return { model: f, gpu: g.id, tp, ctx, W: f.weightBytes, kvSeq: f.kvBytesPerToken * ctx, BW: g.hbmTBs * 1e12 * tp * M.SETTINGS.effDecodeBW, F, flopsTok: 2 * md.active * 1e9 + attn };
}

export function stepTime(m, B, k) {
  const tm = (m.W + B * m.kvSeq) / m.BW, tc = B * m.flopsTok / m.F;
  return Math.max(tm, (k + 1) * tc);
}

// the batch above which the memory-bound step turns compute-bound (Tm = Tc)
export const ridgeBatch = m => { const b = m.W / (m.flopsTok / m.F * m.BW - m.kvSeq); return b > 0 ? b : Infinity; };

export const expected = (c, k) => 1 + c.slice(0, k).reduce((a, b) => a + b, 0);

export function speedup(m, c, k, B, d) {
  if (k === 0) return 1;
  const t0 = stepTime(m, B, 0);
  return expected(c, k) * t0 / (stepTime(m, B, k) + k * d * t0);
}

// the largest batch at which k draft tokens still beat plain decoding (bisection on the speedup, which falls with B)
export function crossover(m, c, k, d, max = 4096) {
  if (speedup(m, c, k, 1, d) <= 1) return 0;
  if (speedup(m, c, k, max, d) > 1) return Infinity;
  let lo = 1, hi = max;
  while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (speedup(m, c, k, mid, d) > 1) lo = mid; else hi = mid; }
  return lo;
}

// the whole analysis: measured curve, current k, batch; candidates 1..maxK
export function plan({ acceptance, measuredK, batch, step, draft, maxK, minGain = 0.05 }) {
  const K = measuredK ?? acceptance.length;
  const n = Math.max(maxK ?? K + 2, K, 1);
  const c = extend(acceptance, n);
  const rows = [];
  for (let k = 1; k <= n; k++) {
    rows.push({ k, accept: c[k - 1], extrapolated: k > acceptance.length, tokensPerStep: expected(c, k), speedup: speedup(step, c, k, batch, draft), crossoverBatch: crossover(step, c, k, draft) });
  }
  const best = rows.reduce((a, r) => (r.speedup > a.speedup + 1e-9 ? r : a), { k: 0, speedup: 1 });
  const current = rows.find(r => r.k === K) || null;
  let action, text;
  if (best.k === 0 || best.speedup < 1 + minGain) {
    action = 'disable';
    text = best.k === 0 ? `Turn speculative decoding off at this load: every k is slower than plain decoding at batch ${batch.toFixed(0)}.`
      : `Turn speculative decoding off at this load: the best k (${best.k}) gains ${((best.speedup - 1) * 100).toFixed(1)}% at batch ${batch.toFixed(0)}, under the ${(minGain * 100).toFixed(0)}% bar.`;
  } else if (best.k === K) {
    action = 'keep';
    text = `Keep num_speculative_tokens=${K}: ${best.speedup.toFixed(2)}× decode speed at batch ${batch.toFixed(0)}.`;
  } else {
    action = best.extrapolated ? 'try' : 'change';
    const gain = current ? best.speedup / current.speedup - 1 : best.speedup - 1;
    text = `${best.extrapolated ? 'Try' : 'Set'} num_speculative_tokens=${best.k} (now ${K}): ${best.speedup.toFixed(2)}× vs ${current ? current.speedup.toFixed(2) : '1.00'}× at batch ${batch.toFixed(0)}, ${(gain * 100).toFixed(0)}% faster decoding` +
      (best.extrapolated ? `. Positions past ${acceptance.length} are extrapolated: confirm with a shadow or canary before rolling out (aiinfra fleetops shadow).` : '.');
  }
  const hot = best.k ? best.crossoverBatch : null;
  const low = action === 'disable' ? rows.reduce((a, r) => (r.crossoverBatch > (a ? a.crossoverBatch : 0) ? r : a), null) : null;
  return {
    measured: { positions: acceptance.length, acceptance, meanAcceptedLength: expected(acceptance, acceptance.length), currentK: K },
    batch, ridgeBatch: ridgeBatch(step), draftCost: draft, rows, best: best.k ? best : null, action, recommendation: text,
    loadNote: hot != null && Number.isFinite(hot) ? `With k=${best.k}, speculation stops paying above a batch of ~${hot} running sequences per replica; above that, turn it off (the engine's disable-by-batch-size option where it has one) or send that traffic to a pool without it.`
      : low && low.crossoverBatch >= 2 ? `It still pays at lighter load: k=${low.k} wins below a batch of ~${Number.isFinite(low.crossoverBatch) ? low.crossoverBatch : '∞'} running sequences per replica, so turn it off above that rather than everywhere.` : null,
  };
}
