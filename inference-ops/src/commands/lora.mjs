// aiinfra inference lora: place LoRA adapters on replicas and set vLLM's LoRA limits from their traffic.
import { readRecords, emit, fmt, table, num, need, UsageError } from '../cli.mjs';
import { normalizeAdapters, plan, vllmFlags } from '../lora.mjs';

export const meta = {
  name: 'lora',
  what: 'multi-LoRA placement: adapters per replica, max-loras / max-lora-rank / max-cpu-loras, KV given up',
  usage: `
aiinfra inference lora --adapters adapters.csv --model llama31-8b --gpu H100 --replicas 4 [--tp 1]
       [--duration-s 8 | --osl 300 --tpot 0.03] [--json]

  --adapters    rows { name, rank, rps | requests_per_hour | requests_per_day }, CSV or JSON
  --replicas    replicas of the base model serving the adapters
  --duration-s  how long one request occupies its adapter's slot (default: osl × tpot + 0.5 s)`,
};

export async function run(o) {
  need(o, 'adapters');
  const replicas = num(o, 'replicas', 1);
  if (!(replicas >= 1 && Number.isInteger(replicas))) throw new UsageError('--replicas takes a whole number');
  const L = num(o, 'duration-s', num(o, 'osl', 300) * num(o, 'tpot', 0.03) + 0.5);
  if (!(L > 0)) throw new UsageError('--duration-s must be positive');
  const adapters = normalizeAdapters(readRecords(o.adapters), o.adapters);
  const p = plan({ adapters, model: o.model && o.model !== true ? o.model : 'llama31-8b', gpu: o.gpu && o.gpu !== true ? o.gpu : 'H100', tp: num(o, 'tp', 1), replicas, durationS: L });
  const rec = p[p.recommended === 'split' ? 'split' : p.recommended];
  const line = (name, x) => `  ${name.padEnd(8)}  ${vllmFlags(x)}   slots ${fmt.gb(x.gpuBytes)} = ${fmt.pct(x.kvShareLost, 1)} of the KV cache; adapters in host memory ${fmt.gb(x.cpuBytes)}`;
  emit(o, p, x => [
    `LoRA: ${adapters.length} adapters (ranks ${[...new Set(adapters.map(a => a.rank))].sort((a, b) => a - b).join(', ')}; ${fmt.n(adapters.reduce((s, a) => s + a.rps, 0), 2)} req/s) on ${x.replicas} × ${x.model} on ${x.tp > 1 ? x.tp + '× ' : ''}${x.gpu}; a request holds its slot ${fmt.s(x.durationS)}`,
    `LoRA-wrapped: attention${x.mlpWrapped ? ' and MLP' : ' only (MoE)'} projections; HBM left for KV per replica ${fmt.gb(x.hbmKvBytes)}`,
    '',
    'Per replica (the largest across replicas):',
    line('spread', x.spread),
    line('affinity', x.affinity),
    x.split ? line('split', x.split.low) + `   (${x.split.lowReplicas} replica${x.split.lowReplicas > 1 ? 's' : ''})` : null,
    x.split ? line('  + high', x.split.high) + `   (${x.split.highReplicas} replica${x.split.highReplicas > 1 ? 's' : ''}, with ${x.split.highAdapters.join(', ')})` : null,
    '',
    `Recommended: ${x.recommended}. ` + (x.recommended === 'spread' ? 'Every adapter on every replica: affinity routing would not shrink the slots here.'
      : x.recommended === 'affinity' ? `Route each adapter to its own replicas (adapter-aware routing): ${fmt.n(x.spread.maxLoras)} → ${fmt.n(x.affinity.maxLoras)} slots, ${fmt.gb(x.spread.gpuBytes - x.affinity.gpuBytes)} of HBM back to the KV cache per replica.`
        : `Keep the adapters above rank ${x.split.cutRank} together on ${x.split.highReplicas} replica${x.split.highReplicas > 1 ? 's' : ''} (adapter-aware routing; low-rank adapters fill in by load): the other ${x.split.lowReplicas} size their slots at rank ${x.split.low.maxRank} instead of ${x.affinity.maxRank}.`),
    '',
    table(rec.replicas, [['replica', r => (r.pool ? 'h' : '') + r.replica], ['adapters', r => r.adapters, 'r'], ['req/s', r => fmt.n(r.rps, 2), 'r'], ['mean active', r => fmt.n(r.meanActive, 1), 'r'], ['max-loras', r => r.maxLoras, 'r'], ['rank', r => r.maxRank, 'r'], ['KV tokens given up', r => fmt.n(r.kvTokensLost), 'r'], ['adapters (hottest first)', r => r.names.slice(0, 6).join(', ') + (r.names.length > 6 ? ` +${r.names.length - 6}` : '')]]),
  ].filter(l => l !== null).join('\n'));
  return 0;
}
