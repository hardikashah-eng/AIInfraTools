// aiinfra inference kv-tiers: how much each KV tier serves on your traffic, and how big to make the offload tiers.
import { readRecords, emit, fmt, table, num, need, UsageError } from '../cli.mjs';
import { requests, analyse, costs, evaluate, sweep, defaultSizes, TIERS, GB } from '../kv-tiers.mjs';

export const meta = {
  name: 'kv-tiers',
  what: 'size KV cache tiers (HBM, host DRAM, NVMe, shared store) from the prefix reuse in a request trace',
  bool: ['no-output-blocks'],
  usage: `
aiinfra inference kv-tiers --trace TRACE.jsonl --model llama33-70b --gpu H100 [--tp 4] [--replicas 1] [--routing affinity|round-robin]
       [--cpu-gb 0] [--nvme-gb 0] [--shared-gb 0] [--gpu-kv-gb N] [--size cpu|nvme|shared|gpu] [--sizes 0,64,128,…]
       [--block 512] [--kv-prec bf16|fp8] [--bw-cpu 25] [--bw-nvme 12] [--bw-shared 12.5] [--json]

  --trace      requests with prefix block hashes: Mooncake JSON lines { timestamp (ms), input_length, output_length,
               hash_ids }, or rows { t (s), hash_ids|blocks, input_length, output_length, session }
  --replicas   serving replicas; node-local tiers see their replica's share, routed by session or first block
               (affinity, like prefix-aware routing) or round-robin
  --cpu-gb, --nvme-gb   host DRAM and NVMe for KV per replica; --shared-gb a store all replicas share
  --gpu-kv-gb  HBM left for KV per replica (default: HBM × 0.9 − weights − reserve, from the sizer's catalog)
  --size       the tier to sweep (default cpu), over --sizes in GB
  --bw-*       load bandwidth into a replica in GB/s (defaults: 25 per GPU over PCIe, 12 NVMe, 12.5 network)`,
};

const sizeList = s => String(s).split(',').map(x => Number(x) * GB);

export async function run(o) {
  need(o, 'trace');
  const block = num(o, 'block', 512), replicas = num(o, 'replicas', 1);
  if (!(replicas >= 1 && Number.isInteger(replicas))) throw new UsageError('--replicas takes a whole number');
  const routing = o.routing && o.routing !== true ? o.routing : 'affinity';
  if (!['affinity', 'round-robin'].includes(routing)) throw new UsageError('--routing: affinity or round-robin');
  const tier = o.size && o.size !== true ? o.size : 'cpu';
  if (!TIERS.includes(tier)) throw new UsageError(`--size: one of ${TIERS.join(', ')}`);
  const reqs = requests(readRecords(o.trace), block);
  const meanIsl = reqs.reduce((a, r) => a + r.isl, 0) / reqs.length;
  const c = costs({ model: o.model && o.model !== true ? o.model : 'llama33-70b', gpu: o.gpu && o.gpu !== true ? o.gpu : 'H100', tp: num(o, 'tp', 1), kvprec: o['kv-prec'] || 'bf16', ctx: Math.max(512, Math.round(meanIsl)),
    bw: Object.fromEntries(['cpu', 'nvme', 'shared'].filter(t => o['bw-' + t] !== undefined).map(t => [t, num(o, 'bw-' + t) * GB])) });
  const bytes = { gpu: o['gpu-kv-gb'] !== undefined ? num(o, 'gpu-kv-gb') * GB : c.hbmKvBytes, cpu: num(o, 'cpu-gb', 0) * GB, nvme: num(o, 'nvme-gb', 0) * GB, shared: num(o, 'shared-gb', 0) * GB };
  const acc = analyse(reqs, { block, replicas, routing, countOutput: !o['no-output-blocks'] });
  const now = evaluate(acc, reqs, c, bytes, block);
  const sw = sweep(acc, reqs, c, bytes, block, tier, o.sizes && o.sizes !== true ? sizeList(o.sizes) : defaultSizes(tier));
  const loadBeatsPrefill = c.loadS[tier] < c.prefillS;
  let rec;
  if (!loadBeatsPrefill) rec = `Don't use a ${tier} tier for this model: loading a token's KV (${(c.loadS[tier] * 1e6).toFixed(1)} µs) is slower than prefilling it (${(c.prefillS * 1e6).toFixed(1)} µs).`;
  else if (sw.unlimited - now.hit < 0.01) rec = `The ${tier} tier is not where the misses are: an unlimited one would raise the hit rate by ${fmt.pct(Math.max(0, sw.unlimited - now.hit), 1)}.`;
  else if (!sw.knee) {
    const top = sw.rows[sw.rows.length - 1];
    rec = `The reuse needs more than the largest ${tier} size tried: ${fmt.gb(top.size)} reaches ${fmt.pct(top.hit, 1)}, an unlimited tier ${fmt.pct(sw.unlimited, 1)} (now ${fmt.pct(now.hit, 1)}). Sweep larger sizes (--sizes), or put the rest in a tier all replicas share (--size shared).`;
  }
  else rec = `Size the ${tier} tier at ${fmt.gb(sw.knee.size)} per ${tier === 'shared' ? 'fleet' : 'replica'}: ${fmt.pct(sw.knee.hit, 1)} of prompt tokens from cache (now ${fmt.pct(now.hit, 1)}, unlimited ${fmt.pct(sw.unlimited, 1)}), ${fmt.n(sw.knee.prefillTokensSavedPerS)} prefill tokens/s saved, ${fmt.n(sw.knee.ttftSavedMsPerRequest - now.ttftSavedMsPerRequest)} ms more off the mean TTFT than now.`;
  const r = {
    inputs: { requests: reqs.length, blockAccesses: acc.n, block, replicas, routing, meanPromptTokens: Math.round(meanIsl), model: c.model, gpu: c.gpu, tp: c.tp, kvprec: c.kvprec },
    perToken: { kvBytes: c.kvBytesPerToken, prefillUs: c.prefillS * 1e6, loadUs: Object.fromEntries(TIERS.map(t => [t, c.loadS[t] * 1e6])) },
    tiersGB: Object.fromEntries(TIERS.map(t => [t, bytes[t] / GB])), now, sweep: sw, recommendation: rec,
  };
  emit(o, r, x => [
    `KV tiers: ${x.inputs.requests} requests (${fmt.n(x.inputs.blockAccesses)} block reads, mean prompt ${fmt.n(x.inputs.meanPromptTokens)} tokens), ${x.inputs.model} on ${x.inputs.tp > 1 ? x.inputs.tp + '× ' : ''}${x.inputs.gpu}, ${x.inputs.replicas} replica${x.inputs.replicas > 1 ? 's' : ''} (${x.inputs.routing})`,
    `Per token: ${fmt.n(x.perToken.kvBytes / 1024)} KiB of KV (${x.inputs.kvprec}); prefill ${x.perToken.prefillUs.toFixed(1)} µs; load from DRAM ${x.perToken.loadUs.cpu.toFixed(1)} µs, NVMe ${x.perToken.loadUs.nvme.toFixed(1)} µs, shared ${x.perToken.loadUs.shared.toFixed(1)} µs`,
    '',
    `Now: ${fmt.pct(x.now.hit, 1)} of prompt tokens from cache`,
    table(x.now.perTier, [['tier', r => r.tier], ['size', r => (r.bytes ? fmt.gb(r.bytes) : '0'), 'r'], ['share of prompt tokens', r => fmt.pct(r.share, 1), 'r'], ['net gain per reused token', r => (r.worthIt ? `${(r.netMsPerToken * 1000).toFixed(1)} µs` : 'slower than prefill'), 'r']]),
    '',
    `Sweep of the ${x.sweep.tier} tier (unlimited: ${fmt.pct(x.sweep.unlimited, 1)}):`,
    table(x.sweep.rows, [['size', r => (r.size ? fmt.gb(r.size) : '0') + (x.sweep.knee && r.size === x.sweep.knee.size ? ' ←' : ''), 'r'], ['hit', r => fmt.pct(r.hit, 1), 'r'], ['prefill tokens/s saved', r => fmt.n(r.prefillTokensSavedPerS), 'r'], ['TTFT saved/request vs no cache', r => fmt.n(r.ttftSavedMsPerRequest) + ' ms', 'r']]),
    '',
    x.recommendation,
  ].join('\n'));
  return 0;
}
