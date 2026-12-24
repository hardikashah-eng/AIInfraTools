// aiinfra inference kv-tiers: how much each KV tier serves on your traffic, and how big to make the offload tiers.
import { readRecords, emit, fmt, table, num, need, UsageError } from '../cli.mjs';
import { requests, analyse, costs, evaluate, sweep, defaultSizes, TIERS, GB, traceBlock, blockCheck, ttlTable } from '../kv-tiers.mjs';

export const meta = {
  name: 'kv-tiers',
  what: 'size KV cache tiers (HBM, host DRAM, NVMe, shared store) from the prefix reuse in a request trace',
  bool: ['no-output-blocks', 'by-model'],
  usage: `
aiinfra inference kv-tiers --trace TRACE.jsonl --model llama33-70b --gpu H100 [--tp 4] [--replicas 1] [--routing affinity|round-robin]
       [--cpu-gb 0] [--nvme-gb 0] [--shared-gb 0] [--gpu-kv-gb N] [--size cpu|nvme|shared|gpu] [--sizes 0,64,128,…]
       [--block N] [--cache-block N] [--ttl S] [--ttls 1,60,300,…] [--by-model] [--kv-prec bf16|fp8]
       [--bw-cpu 25] [--bw-nvme 12] [--bw-shared 12.5] [--json]

  --trace      requests with prefix block hashes: Mooncake JSON lines { timestamp (ms), input_length, output_length,
               hash_ids }, rows { t (s), hash_ids|blocks, input_length, output_length, session }, or FreeInference
               agent-trace requests { start_ms, end_ms, block_ids, input_tokens, completion_tokens, session, model }
               (validation/public/freeinference_week.py writes them from the release's Parquet)
  --block      tokens per hash in the trace (default: the rows' block_tokens, else 16 for FreeInference block_ids,
               else 512 as in Mooncake's release); a value that doesn't fit the prompts' tokens per hash is reported
  --cache-block  the cache's block or chunk size in tokens, a multiple of --block (default --block): the trace is
               replayed at that granularity (a 16-token trace at an engine's 256-token chunks)
  --ttl        a cached block's lifetime in seconds (a provider's prompt-cache TTL, an engine's eviction timer);
               --ttls a list of them, reported as a table at the tiers given and with every tier unlimited
  --by-model   keep each model's blocks apart (KV is per model; by default identical prefixes are shared)
  --max-reads  block reads held in memory (default 20,000,000); past it the replay asks for a coarser --cache-block
  --replicas   serving replicas; node-local tiers see their replica's share, routed by session or first block
               (affinity, like prefix-aware routing) or round-robin
  --cpu-gb, --nvme-gb   host DRAM and NVMe for KV per replica; --shared-gb a store all replicas share
  --gpu-kv-gb  HBM left for KV per replica (default: HBM × 0.9 − weights − reserve, from the sizer's catalog)
  --size       the tier to sweep (default cpu), over --sizes in GB
  --bw-*       load bandwidth into a replica in GB/s (defaults: 25 per GPU over PCIe, 12 NVMe, 12.5 network)`,
};

export const MAX_READS = 20e6;
// a comma-separated list flag: absent is null; bare, blank, or any entry that is empty or not a number `ok` accepts is
// a usage error (Number('') is 0 and Number('abc') NaN, which swept a 0 GB or NaN size, or tabulated a 0 s TTL)
function numList(o, k, ok, what, special = {}) {
  if (o[k] === undefined) return null;
  const parts = o[k] === true ? [''] : String(o[k]).split(',').map(x => x.trim());
  const bad = () => new UsageError(`--${k} takes ${what}, comma-separated (got ${o[k] === true ? 'nothing' : `'${o[k]}'`})`);
  return parts.map(x => {
    const key = x.toLowerCase();
    if (Object.hasOwn(special, key)) return special[key];
    const v = Number(x);
    if (x === '' || !Number.isFinite(v) || !ok(v)) throw bad();
    return v;
  });
}

export async function run(o) {
  need(o, 'trace');
  const rows = readRecords(o.trace);
  const detected = traceBlock(rows), block = num(o, 'block', detected ?? 512), replicas = num(o, 'replicas', 1);
  if (!(block > 0)) throw new UsageError('--block takes the tokens per hash, a positive number');
  const cacheBlock = num(o, 'cache-block', block), group = cacheBlock / block;
  if (!(Number.isInteger(group) && group >= 1)) throw new UsageError(`--cache-block must be a multiple of the trace's block (${block} tokens)`);
  const ttl = num(o, 'ttl', Infinity);
  if (!(ttl >= 0)) throw new UsageError('--ttl takes seconds, 0 or more');
  const ttls = numList(o, 'ttls', x => x >= 0, 'seconds, 0 or more (or none)', { inf: Infinity, infinity: Infinity, none: Infinity });
  const sizes = numList(o, 'sizes', x => x >= 0, 'sizes in GB, 0 or more');
  if (!(replicas >= 1 && Number.isInteger(replicas))) throw new UsageError('--replicas takes a whole number');
  const routing = o.routing && o.routing !== true ? o.routing : 'affinity';
  if (!['affinity', 'round-robin'].includes(routing)) throw new UsageError('--routing: affinity or round-robin');
  const tier = o.size && o.size !== true ? o.size : 'cpu';
  if (!TIERS.includes(tier)) throw new UsageError(`--size: one of ${TIERS.join(', ')}`);
  const reqs = requests(rows, block, { group, byModel: !!o['by-model'] });
  const check = blockCheck(reqs, block);
  // the replay keeps every block read in memory: past about 20 million it needs more than a laptop has, and a coarser
  // cache block (chained hashes make it exact) gives nearly the same hit rate
  const reads = reqs.reduce((a, q) => a + q.hashes.length, 0), maxReads = num(o, 'max-reads', MAX_READS);
  if (reads > maxReads) {
    const k = 2 ** Math.ceil(Math.log2(reads / maxReads));
    throw new UsageError(`${reads.toLocaleString('en-US')} block reads of ${cacheBlock} tokens is more than this replay holds in memory (${maxReads.toLocaleString('en-US')}); replay at a coarser cache block: --cache-block ${cacheBlock * k}`);
  }
  const meanIsl = reqs.reduce((a, r) => a + r.isl, 0) / reqs.length;
  const c = costs({ model: o.model && o.model !== true ? o.model : 'llama33-70b', gpu: o.gpu && o.gpu !== true ? o.gpu : 'H100', tp: num(o, 'tp', 1), kvprec: o['kv-prec'] || 'bf16', ctx: Math.max(512, Math.round(meanIsl)),
    bw: Object.fromEntries(['cpu', 'nvme', 'shared'].filter(t => o['bw-' + t] !== undefined).map(t => [t, num(o, 'bw-' + t) * GB])) });
  const bytes = { gpu: o['gpu-kv-gb'] !== undefined ? num(o, 'gpu-kv-gb') * GB : c.hbmKvBytes, cpu: num(o, 'cpu-gb', 0) * GB, nvme: num(o, 'nvme-gb', 0) * GB, shared: num(o, 'shared-gb', 0) * GB };
  const acc = analyse(reqs, { block: cacheBlock, replicas, routing, countOutput: !o['no-output-blocks'] });
  const now = evaluate(acc, reqs, c, bytes, cacheBlock, ttl);
  const sw = sweep(acc, reqs, c, bytes, cacheBlock, tier, sizes ? sizes.map(x => x * GB) : defaultSizes(tier), ttl);
  const byTtl = ttls ? ttlTable(acc, reqs, c, bytes, cacheBlock, ttls) : null;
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
    inputs: { requests: reqs.length, blockAccesses: acc.n, block, cacheBlock, blockSource: o.block !== undefined ? 'flag' : detected != null ? 'trace' : 'default', ttl: Number.isFinite(ttl) ? ttl : null, byModel: !!o['by-model'], replicas, routing, meanPromptTokens: Math.round(meanIsl), model: c.model, gpu: c.gpu, tp: c.tp, kvprec: c.kvprec,
      ...(check && !check.fits ? { warning: `The prompts carry ${check.tokensPerHash.toFixed(0)} tokens per hash, but the block is ${block}: tier sizes and token counts are off by about ${(Math.max(check.tokensPerHash, block) / Math.min(check.tokensPerHash, block)).toFixed(0)}x. Set --block to the trace's tokens per hash.` } : {}) },
    perToken: { kvBytes: c.kvBytesPerToken, prefillUs: c.prefillS * 1e6, loadUs: Object.fromEntries(TIERS.map(t => [t, c.loadS[t] * 1e6])) },
    tiersGB: Object.fromEntries(TIERS.map(t => [t, bytes[t] / GB])), now, sweep: sw, ...(byTtl ? { byTtl: byTtl.map(x => ({ ttl: Number.isFinite(x.ttl) ? x.ttl : null, hit: x.hit, unlimited: x.unlimited })) } : {}), recommendation: rec,
  };
  emit(o, r, x => [
    `KV tiers: ${x.inputs.requests} requests (${fmt.n(x.inputs.blockAccesses)} block reads of ${x.inputs.cacheBlock} tokens${x.inputs.cacheBlock !== x.inputs.block ? ` from ${x.inputs.block}-token hashes` : ''}, mean prompt ${fmt.n(x.inputs.meanPromptTokens)} tokens), ${x.inputs.model} on ${x.inputs.tp > 1 ? x.inputs.tp + '× ' : ''}${x.inputs.gpu}, ${x.inputs.replicas} replica${x.inputs.replicas > 1 ? 's' : ''} (${x.inputs.routing})${x.inputs.ttl != null ? `, blocks expire ${x.inputs.ttl} s after their last read` : ''}`,
    ...(x.inputs.warning ? [`Warning: ${x.inputs.warning}`] : []),
    `Per token: ${fmt.n(x.perToken.kvBytes / 1024)} KiB of KV (${x.inputs.kvprec}); prefill ${x.perToken.prefillUs.toFixed(1)} µs; load from DRAM ${x.perToken.loadUs.cpu.toFixed(1)} µs, NVMe ${x.perToken.loadUs.nvme.toFixed(1)} µs, shared ${x.perToken.loadUs.shared.toFixed(1)} µs`,
    '',
    `Now: ${fmt.pct(x.now.hit, 1)} of prompt tokens from cache`,
    table(x.now.perTier, [['tier', r => r.tier], ['size', r => (r.bytes ? fmt.gb(r.bytes) : '0'), 'r'], ['share of prompt tokens', r => fmt.pct(r.share, 1), 'r'], ['net gain per reused token', r => (r.worthIt ? `${(r.netMsPerToken * 1000).toFixed(1)} µs` : 'slower than prefill'), 'r']]),
    '',
    `Sweep of the ${x.sweep.tier} tier (unlimited: ${fmt.pct(x.sweep.unlimited, 1)}):`,
    table(x.sweep.rows, [['size', r => (r.size ? fmt.gb(r.size) : '0') + (x.sweep.knee && r.size === x.sweep.knee.size ? ' ←' : ''), 'r'], ['hit', r => fmt.pct(r.hit, 1), 'r'], ['prefill tokens/s saved', r => fmt.n(r.prefillTokensSavedPerS), 'r'], ['TTFT saved/request vs no cache', r => fmt.n(r.ttftSavedMsPerRequest) + ' ms', 'r']]),
    ...(x.byTtl ? ['', 'Hit by cache lifetime (TTL):', table(x.byTtl, [['TTL', r => (r.ttl == null ? 'none' : `${r.ttl} s`), 'r'], ['at these tiers', r => fmt.pct(r.hit, 1), 'r'], ['every tier unlimited', r => fmt.pct(r.unlimited, 1), 'r']])] : []),
    '',
    x.recommendation,
  ].join('\n'));
  return 0;
}
