// aiinfra inference spec-decode: tune num_speculative_tokens from the acceptance vLLM measured, at the batch it runs.
import { parseProm, promDelta, promSum, promQuery, readText, emit, fmt, table, num, modelFacts, UsageError } from '../cli.mjs';
import { curve, plan, stepModel, draftCost, METHODS } from '../spec-decode.mjs';

export const meta = {
  name: 'spec-decode',
  what: 'tune speculative decoding (draft tokens, on/off by load) from the acceptance vLLM measured',
  multi: ['metrics'],
  bool: ['fail-on-change'],
  usage: `
aiinfra inference spec-decode  (--metrics A.prom [--metrics B.prom] | --prom URL [--window 1h] [--prom-token-env VAR] | --accept 0.8,0.6,0.45)
       [--select 'model_name="m"'] [--batch N] [--model llama31-8b] [--gpu H100] [--tp 1] [--ctx 4096] [--kv-prec bf16|fp8]
       [--method eagle|eagle3|mtp|ngram|suffix|draft-model] [--draft-model ID] [--draft-cost D] [--max-k N] [--json]

  --metrics    vLLM /metrics scrapes; two scrapes use the counter increase between them, one uses the totals
  --prom       a Prometheus with vLLM's metrics: increases over --window (default 1h); --prom-token-env names the
               environment variable holding a bearer token for it (managed Prometheus, a proxy with auth)
  --accept     a cumulative acceptance curve to plan with, position 0 first (no server needed)
  --select     label matchers for one model or pool: name="value" or name=value, comma-separated (= only)
  --batch      running sequences per replica (default: the mean of vllm:num_requests_running)
  --kv-prec    the KV cache precision, for the KV bytes each step reads: bf16 (default) or fp8, any case
  --method     the drafter, for its cost per draft token (default eagle); --draft-cost overrides (relative to a decode step)
  --max-k      the largest k to consider (default: measured + 2, extrapolated past the measured positions)

Exit code 0; with --fail-on-change, 3 when the recommendation differs from the current k.`,
};

const POS = 'vllm:spec_decode_num_accepted_tokens_per_pos';

// --kv-prec: the KV cache precisions the sizer's model knows (inference-sizer/src/model.js: bf16 2 bytes, fp8 1 byte per
// element). Its lookup falls back to 1 byte for any other value, so 'BF16', 'fp9' or a bare --kv-prec would plan as fp8
// without a word; those are refused here, and the known names are read in any case.
const KV_PRECS = ['bf16', 'fp8'];
export function kvPrec(v) {
  if (v === undefined) return 'bf16';
  const p = v === true ? '' : String(v).trim().toLowerCase();
  if (!KV_PRECS.includes(p)) throw new UsageError(`--kv-prec: one of ${KV_PRECS.join(', ')} (got ${v === true ? 'no value' : JSON.stringify(String(v))})`);
  return p;
}

// --select: label equality matchers, separated by commas, optionally inside { }: name="value" or name='value' (a PromQL
// string, with \\ \" and \n escapes) or name=value (a bare value, what's left once a shell has eaten the quotes).
// Anything else is refused: a matcher that was skipped would let the query pool every model and pool on the server.
const MATCHER = /^\s*([a-zA-Z_]\w*)\s*(=~|!=|!~|=)\s*(?:"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|([^\s"',{}=~!]+))\s*(?:,|$)/;
export function matchers(sel) {
  const m = {};
  if (!sel || sel === true) return m;
  let rest = String(sel).trim();
  if (rest.startsWith('{') && rest.endsWith('}')) rest = rest.slice(1, -1);
  while (rest.trim()) {
    const x = rest.match(MATCHER);
    if (!x) throw new UsageError(`--select: can't read ${JSON.stringify(rest.trim())}; give label matchers as name="value" or name=value, separated by commas`);
    if (x[2] !== '=') throw new UsageError(`--select: only = matchers are supported (${x[1]}${x[2]}…): the scrapes are matched by exact label values`);
    if (x[1] in m) throw new UsageError(`--select: ${x[1]} is given twice`);
    const q = x[3] ?? x[4];
    m[x[1]] = q !== undefined ? q.replace(/\\(.)/g, (_, c) => (c === 'n' ? '\n' : c)) : x[5];
    rest = rest.slice(x[0].length);
  }
  return m;
}

// the matchers as a PromQL label selector body: values written as PromQL strings (\\, " and newline escaped), so a
// value can neither break the query nor add matchers of its own
export const promString = v => '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n') + '"';
export const promSelector = sel => Object.entries(sel).map(([k, v]) => `${k}=${promString(v)}`).join(',');

function fromScrapes(files, sel) {
  const s = files.map(f => parseProm(readText(f)));
  const [a, b] = s.length > 1 ? [s[0], s[s.length - 1]] : [[], s[0]];
  const delta = (name, match = sel) => (s.length > 1 ? promDelta(a, b, name, match) : promSum(b, name, match));
  const positions = [...new Set(b.filter(x => x.name.startsWith(POS)).map(x => x.labels.position))].map(Number).filter(Number.isFinite).sort((x, y) => x - y);
  if (!positions.length) throw new Error('no vllm:spec_decode_num_accepted_tokens_per_pos samples in the scrape: is speculative decoding on?');
  const running = b.filter(x => x.name === 'vllm:num_requests_running' && Object.entries(sel).every(([k, v]) => x.labels[k] === v));
  return {
    drafts: delta('vllm:spec_decode_num_drafts'),
    perPos: positions.map(p => delta(POS, Object.assign({}, sel, { position: String(p) })) || 0),
    batch: running.length ? running.reduce((t, x) => t + x.value, 0) / running.length : null,
  };
}

async function fromProm(url, window, sel, headers) {
  const lab = promSelector(sel);
  const inc = async (q, by) => promQuery(url, `sum${by ? ` by (${by})` : ''}(increase(${q}{${lab}}[${window}]))`, { headers });
  const d = await inc('vllm:spec_decode_num_drafts_total');
  const pp = (await inc(POS + '_total', 'position')).sort((x, y) => Number(x.metric.position) - Number(y.metric.position));
  if (!pp.length) throw new Error(`no ${POS} in Prometheus for {${lab}} over ${window}`);
  const run = await promQuery(url, `avg(avg_over_time(vllm:num_requests_running{${lab}}[${window}]))`, { headers });
  return { drafts: d.length ? d[0].value : 0, perPos: pp.map(x => x.value), batch: run.length && Number.isFinite(run[0].value) ? run[0].value : null };
}

export async function run(o) {
  const sel = matchers(o.select);
  const kvprec = kvPrec(o['kv-prec']); // before any scrape or query is read
  let m;
  if (o.accept && o.accept !== true) {
    const acc = String(o.accept).split(',').map(Number);
    if (acc.some(x => !(x >= 0 && x <= 1))) throw new UsageError('--accept takes probabilities between 0 and 1, position 0 first');
    m = { drafts: 1, perPos: acc, batch: null };
  } else if (o.metrics) m = fromScrapes(o.metrics, sel);
  else if (o.prom && o.prom !== true) {
    const env = o['prom-token-env'];
    if (env !== undefined && (env === true || !process.env[env])) throw new UsageError(`--prom-token-env: environment variable ${env === true ? '' : env + ' '}is not set`);
    m = await fromProm(o.prom, o.window && o.window !== true ? o.window : '1h', sel, env ? { authorization: `Bearer ${process.env[env]}` } : {});
  }
  else throw new UsageError('give --metrics, --prom or --accept');

  const batch = num(o, 'batch', m.batch ?? 1);
  if (!(batch >= 1)) throw new UsageError('--batch must be at least 1');
  const model = o.model && o.model !== true ? o.model : 'llama31-8b';
  const step = stepModel({ model, gpu: o.gpu && o.gpu !== true ? o.gpu : 'H100', tp: num(o, 'tp', 1), ctx: num(o, 'ctx', 4096), kvprec });
  const method = o.method && o.method !== true ? o.method : 'eagle';
  if (!(method in METHODS)) throw new UsageError(`--method: one of ${Object.keys(METHODS).join(', ')}`);
  const d = o['draft-cost'] !== undefined ? num(o, 'draft-cost') : draftCost(method, step.model, o['draft-model'] && o['draft-model'] !== true ? modelFacts(o['draft-model'], { gpu: step.gpu }) : null);
  const acceptance = curve(m);
  const r = plan({ acceptance, batch, step, draft: d, maxK: o['max-k'] !== undefined ? num(o, 'max-k') : undefined });
  r.inputs = { model: step.model.id, gpu: step.gpu, tp: step.tp, ctx: step.ctx, method, batchSource: o.batch !== undefined ? 'given' : m.batch != null ? 'measured' : 'default' };

  emit(o, r, x => [
    `Speculative decoding: ${x.inputs.model} on ${x.inputs.tp > 1 ? x.inputs.tp + '× ' : ''}${x.inputs.gpu}, ${METHODS[method]}, batch ${x.batch.toFixed(1)} (${x.inputs.batchSource})`,
    `Measured: ${x.measured.positions} draft positions, mean acceptance length ${x.measured.meanAcceptedLength.toFixed(2)} tokens per step; ridge batch ~${Number.isFinite(x.ridgeBatch) ? x.ridgeBatch.toFixed(0) : '∞'}; draft cost ${(x.draftCost * 100).toFixed(1)}% of a step per token`,
    '',
    table(x.rows, [['k', r => r.k + (r.extrapolated ? '*' : ''), 'r'], ['accept@k', r => fmt.pct(r.accept), 'r'], ['tokens/step', r => r.tokensPerStep.toFixed(2), 'r'],
      ['speedup', r => r.speedup.toFixed(2) + '×', 'r'], ['pays up to batch', r => (Number.isFinite(r.crossoverBatch) ? String(r.crossoverBatch) : 'any'), 'r']]),
    x.rows.some(r => r.extrapolated) ? '* extrapolated past the measured positions' : '',
    '',
    x.recommendation,
    x.loadNote || '',
  ].filter((l, i, a) => l !== '' || (a[i - 1] !== '' && i < a.length - 1)).join('\n'));
  if (o['fail-on-change'] && r.action !== 'keep') return 3;
  return 0;
}
