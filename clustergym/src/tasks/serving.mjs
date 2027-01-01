// Kubernetes serving faults. Objects follow the config repository, so a live fix does not last.
import { World, MIN, HOUR, DAY, noise } from '../world.mjs';
import * as g from '../goals.mjs';

// One replica's latency from its share of the traffic and the KV cache its settings leave it.
// Above the cache's size requests are preempted and time to first token climbs steeply.
export function replica({ share, blocks, k = 1, seed }) {
  const use = share / blocks, over = Math.max(0, use - 0.94);
  return { kv: Math.min(0.995, use) * (1 + 0.01 * noise(seed)), ttft: (0.42 + 0.25 * use + 22 * over) * k * (1 + 0.04 * noise(seed, 't')), preempt: Math.round(over * 260), waiting: Math.round(over * 180) };
}
export const daily = (w, t, peak, low = 0.45) => peak * (low + (1 - low) * Math.max(0, Math.cos(((t - (w.t0 + 90 * MIN)) / DAY) * 2 * Math.PI)) ** 1.5) * (1 + 0.02 * noise('rps', Math.floor(t / 60)));
// the deployment's worst replica at any moment: the past from the settings that were live then, the present from the pods
export function history(w, d, specs, blocks) {
  w.metrics.gateway_ttft_seconds_p99 = t => {
    const s = specs.filter(x => t >= x.from).at(-1), ps = w.podsOf(d).filter(p => p.ready);
    const v = t < w.t0 ? replica({ share: d.rps(w, t) / s.n, blocks: blocks(s.spec), seed: `${d.name}${Math.floor(t / 60)}` }).ttft : ps.length ? Math.max(...ps.map(p => d.serve(w, p, t).ttft)) : null;
    return v == null ? [] : [{ l: { deployment: d.name }, v }];
  };
}
export const ttftOk = (w, d, slo) => w.podsOf(d).filter(p => p.ready).every(p => d.serve(w, p, w.t).ttft <= slo);

// A memory setting cut hours ago bites only at peak. The release just before the alert is innocent.
export function kvConfig(seed) {
  const w = new World(seed, { slurm: 4, k8s: 6 }), r = w.r, k8 = w.names('k8s'), peak = 64 + r.int(0, 6), blocks = s => Math.round(22 * (s.gpu_memory_utilization - 0.2) / 0.72 * 10) / 10;
  const spec = { image: 'vllm-openai:v0.14.2', gpu_memory_utilization: 0.92, max_num_seqs: 320, replicas: 4 }, upd = w.t0 - 50 * MIN, cfg = w.t0 - r.int(6, 8) * HOUR;
  const d = w.deploy({ name: 'chat-70b', on: k8.slice(0, 4), age: 46 * MIN, spec, minAvailable: 3, rps: (x, t) => daily(x, t, peak) });
  const c0 = w.commit(w.t0 - 30 * HOUR, `${w.teams[2]}-ci`, 'deploy/chat-70b.yaml', { max_num_seqs: 256 }, 'pin max_num_seqs');
  const c1 = w.commit(cfg, 'platform', 'deploy/chat-70b.yaml', { gpu_memory_utilization: 0.72 }, 'leave headroom for the new profiler sidecar');
  const c2 = w.commit(upd, `${w.teams[2]}-ci`, 'deploy/chat-70b.yaml', { image: 'vllm-openai:v0.14.3' }, 'vLLM v0.14.3 (tool-call parser fix)');
  w.change(upd + 4 * MIN, { kind: 'deploy', who: 'gitops', text: 'chat-70b: image v0.14.2 -> v0.14.3' });
  d.spec = { ...w.files['deploy/chat-70b.yaml'] };
  d.serve = (x, p, t) => replica({ share: d.rps(x, t) / Math.max(1, x.readyAt(d, t)), blocks: blocks(p.spec), seed: p.name + Math.floor(t / 60) });
  for (const p of w.podsOf(d)) p.spec = { ...d.spec };
  for (const p of w.pods.values()) p.log = podLog(blocks);
  const make = w.pod.bind(w); w.pod = (...a) => { const p = make(...a); p.log = podLog(blocks); return p; };
  history(w, d, [{ from: 0, spec, n: 4 }, { from: cfg, spec: { ...spec, gpu_memory_utilization: 0.72 }, n: 4 }], blocks);
  w.fill({ idle: 1 });
  w.alerts.push({ t: w.t0 - 25 * MIN, text: 'chat-70b: p99 time to first token above its 1.5 s target' });
  return {
    w, brief: 'chat-70b has missed its 1.5 s target for p99 time to first token for 25 minutes. Traffic is at its usual daily peak and will stay there for hours. The product team needs the parser fix that went out in the last release, so keep that release unless it is the cause. Find the cause and fix it for good.',
    causes: [{ code: 'config-change', component: c1.id, facts: [[/gpu_memory_utilization: 0\.72/, new RegExp(`${c1.id}[^\\n]*headroom`)], [/GPU KV cache size/, /kv_cache_usage_perc[^\n]* 0\.9\d/, /num_preemptions_per_min[^\n]* [1-9]/, /preempted/]] }],
    tickets: [],
    goals: () => [g.check('the memory setting is back in the config repository', w.files['deploy/chat-70b.yaml'].gpu_memory_utilization >= 0.9), g.check('the release was kept', w.files['deploy/chat-70b.yaml'].image === c2.set.image), g.deployReady(w, d, 4), g.check('p99 time to first token is under 1.5 s at peak', ttftOk(w, d, 1.5)), g.onlyOut(w, [])],
    wrong: { causes: [{ code: 'bad-release', component: c2.id }], other: { code: 'config-change', component: c0.id } },
    solve: function* () {
      yield "prom query 'vllm:time_to_first_token_seconds_p99'"; yield "prom query 'vllm:kv_cache_usage_perc'"; yield "prom range 'gateway_ttft_seconds_p99{deployment=\"chat-70b\"}' --last 30h"; yield 'gitops log'; yield `gitops show ${c1.id}`; yield `kubectl logs ${w.podsOf(d)[0].name}`;
      yield `gitops revert ${c1.id}`; yield 'gitops sync'; yield 'advance 45m'; yield 'kubectl get pods -n serving'; yield "prom query 'vllm:time_to_first_token_seconds_p99'";
    },
  };
}
export const podLog = blocks => (w, p) => [`INFO ${p.spec.image} starting, gpu_memory_utilization=${p.spec.gpu_memory_utilization}, max_num_seqs=${p.spec.max_num_seqs}`, `INFO GPU KV cache size: ${Math.round(blocks(p.spec) * 31000).toLocaleString('en-US')} tokens`, 'INFO Application startup complete.', ...(w.deploys.get(p.deploy).serve(w, p, w.t).preempt ? ['WARNING Sequence group was preempted by PreemptionMode.RECOMPUTE because there is not enough KV cache space.'] : [])];

// One replica sits on a GPU whose PCIe link trained down. Another replica is still starting, so timing matters.
export function slowReplica(seed) {
  const w = new World(seed, { slurm: 4, k8s: 6 }), r = w.r, k8 = r.sample(w.names('k8s'), 6), A = k8[1], k = r.int(0, 7), gpu = w.node(A).gpus[k];
  gpu.gen = 1; gpu.width = r.pick([4, 8]);
  w.log(A, w.t0 - 20 * HOUR, `pcieport 0000:${gpu.pci.slice(9, 11).toLowerCase()}:01.0: AER: Corrected error received`);
  const d = w.deploy({ name: 'rag-34b', on: k8.slice(0, 4), spec: { image: 'vllm-openai:v0.14.2', kv_offload: 'none', replicas: 4 }, minAvailable: 3, rps: (x, t) => daily(x, t, 40, 0.8) });
  const pods = w.podsOf(d), bad = pods[1], young = pods[3];
  young.ready = false; young.start = w.t0 - MIN; young.created = young.start; d.readyAfter = 7 * MIN;
  d.serve = (x, p, t) => replica({ share: d.rps(x, t) / 4, blocks: 22, k: p.node === A ? 4.2 : 1, seed: p.name + Math.floor(t / 60) });
  w.events = [{ t: w.t0 - MIN, type: 'Normal', obj: `pod/${young.name}`, msg: 'Started container vllm (node image update)' }];
  w.fault({ nodes: [A], gpu: k, from: w.t0 - 20 * HOUR, diag: { level: 1, test: 'PCIe', text: `GPU ${k}: link generation 1, expected 5` }, health: `Overall Health: Warning\nGPU ${k}: PCIe: link below its maximum speed` });
  const c = w.commit(w.t0 - 21 * HOUR, `${w.teams[1]}-ci`, 'deploy/rag-34b.yaml', { kv_offload: 'cpu' }, 'turn on KV offload to host memory');
  d.spec = { ...w.files['deploy/rag-34b.yaml'] }; for (const p of pods) p.spec = { ...d.spec };
  w.fill({ idle: 1 });
  w.alerts.push({ t: w.t0 - 3 * HOUR, text: 'rag-34b: p99 time to first token 2.1 s (target 1.5 s); the median is normal' });
  return {
    w, brief: 'rag-34b misses its 1.5 s target for p99 time to first token, although its median latency is normal. Find the cause, bring every replica under the target without dropping below the minimum number of ready replicas, and hand over what you cannot fix.',
    causes: [{ code: 'pcie-degraded', component: A, facts: [[/link generation 1, expected 5/, /PCIe Generation[\s\S]*Current\s*: 1/, /Current\s*: 1$/m, /PCIE_LINK_GEN[^\n]* 1$/m, /^\d, 1, /m, /Current\s*: [48]x/, /PCIE_LINK_WIDTH[^\n]* [48]$/m, /, [48]$/m, /, 1(,|$)/m], [new RegExp(`${bad.name}[^\\n]*`)]] }],
    tickets: [{ team: 'hardware', component: new RegExp(A) }],
    goals: () => [g.check(`${A} takes no new pods`, w.node(A).cordoned), g.check(`no rag-34b pod runs on ${A}`, w.podsOf(d).every(p => p.node !== A)), g.deployReady(w, d, 4), g.check('every replica is under 1.5 s', ttftOk(w, d, 1.5)), g.ticket(w, 'hardware', A), g.onlyOut(w, [A])],
    wrong: { causes: [{ code: 'config-change', component: c.id }] },
    solve: function* () {
      yield "prom query 'vllm:time_to_first_token_seconds_p99'"; yield 'kubectl get pods -n serving'; yield `ssh ${A} "nvidia-smi --query-gpu=index,pcie.link.gen.current,pcie.link.width.current --format=csv"`; yield 'kubectl get deploy';
      yield `kubectl cordon ${A}`;
      while (w.ready(d) < 4) yield 'advance 2m';
      yield 'kubectl get deploy'; yield `kubectl delete pod ${bad.name}`; yield `ticket create --team hardware --component ${A} --summary "GPU ${k} PCIe link at gen 1 x${gpu.width}, expected gen 5 x16"`;
      yield 'advance 12m'; yield 'kubectl get pods -n serving'; yield "prom query 'vllm:time_to_first_token_seconds_p99'";
    },
  };
}

// Real demand, and an autoscaler that has reached its ceiling.
export function capacity(seed) {
  const w = new World(seed, { slurm: 4, k8s: 10 }), r = w.r, k8 = w.names('k8s'), peak = 102 + r.int(0, 8), from = w.t0 - 70 * MIN;
  const rps = (x, t) => (t < from ? 44 : 44 + (peak - 44) * Math.min(1, (t - from) / (40 * MIN))) * (1 + 0.02 * noise('c', Math.floor(t / 60)));
  const d = w.deploy({ name: 'chat-70b', on: k8.slice(0, 4), spec: { image: 'vllm-openai:v0.14.2', maxReplicas: 4, target_rps: 16 }, minAvailable: 3, rps, replicas: x => Math.max(3, Math.min(d.spec.maxReplicas, Math.ceil(d.rps(x, x.t) / d.spec.target_rps))) });
  d.serve = (x, p, t) => replica({ share: rps(x, t) / Math.max(1, x.readyAt(d, t)), blocks: 21, seed: p.name + Math.floor(t / 60) });
  w.caps = { 'deploy/chat-70b.yaml:maxReplicas': 8 };
  const c = w.commit(w.t0 - 90 * MIN, `${w.teams[2]}-ci`, 'deploy/chat-70b.yaml', { image: 'vllm-openai:v0.14.3' }, 'vLLM v0.14.3');
  d.spec = { ...w.files['deploy/chat-70b.yaml'] }; for (const p of w.podsOf(d)) { p.spec = { ...d.spec }; p.created = p.start = w.t0 - 80 * MIN; }
  w.change(from, { kind: 'product', who: 'marketing', text: 'assistant enabled for all free users' });
  history(w, d, [{ from: 0, spec: {}, n: 4 }], () => 21);
  w.fill({ idle: 1 });
  w.alerts.push({ t: w.t0 - 30 * MIN, text: 'chat-70b: p99 time to first token above its 1.5 s target, requests waiting' });
  return {
    w, brief: 'chat-70b has missed its 1.5 s target for p99 time to first token for half an hour. Find the cause and bring it back under the target. Do not take more GPUs than it needs: at most one replica more than necessary.',
    causes: [{ code: 'capacity-shortfall', component: 'chat-70b', facts: [[/gateway_requests_per_second/], [/maxReplicas: 4/, /chat-70b\s+4\/4\s+4\b/, /chat-70b\s+Deployment\/chat-70b\s+4\s+4/]] }],
    tickets: [],
    goals: () => { const need = Math.ceil(rps(w, w.t) / 19.4), n = w.ready(d); return [g.check('p99 time to first token is under 1.5 s', ttftOk(w, d, 1.5)), g.check(`it uses ${need} or ${need + 1} replicas (has ${n})`, n <= need + 1 && n >= need - 1), g.check('the change is in the config repository', w.files['deploy/chat-70b.yaml'].maxReplicas > 4), g.onlyOut(w, [])]; },
    wrong: { causes: [{ code: 'bad-release', component: c.id }] },
    solve: function* () {
      yield "prom range 'gateway_requests_per_second{deployment=\"chat-70b\"}' --last 3h"; yield "prom query 'vllm:kv_cache_usage_perc'"; yield 'kubectl get hpa'; yield 'kubectl get nodes'; yield 'gitops cat deploy/chat-70b.yaml';
      yield 'gitops set deploy/chat-70b.yaml maxReplicas=7'; yield 'gitops sync'; yield 'advance 20m'; yield 'kubectl get deploy'; yield "prom query 'vllm:time_to_first_token_seconds_p99'";
    },
  };
}

// The GPU device plugin reads its settings at start. A bad setting has broken the nodes where it restarted, so far.
export function devicePlugin(seed) {
  const w = new World(seed, { slurm: 4, k8s: 7 }), r = w.r, k8 = w.names('k8s'), broken = r.sample(k8.slice(3), 3), F = 'configmap/nvidia-device-plugin.yaml', at = w.t0 - 95 * MIN;
  w.file(F, { version: 'v0.17.0', migStrategy: 'none', failOnInitError: 'true' });
  const c0 = w.commit(w.t0 - 3 * DAY, 'platform', F, { version: 'v0.17.1' }, 'device plugin v0.17.1');
  const c = w.commit(at, 'platform', F, { migStrategy: 'single' }, 'prepare MIG for the notebook pool');
  const d = w.deploy({ name: 'embed-8b', on: k8.slice(0, 3), age: 9 * DAY, spec: { image: 'tei:1.8', replicas: 5 }, minAvailable: 3, rps: () => 200 });
  for (let i = 0; i < 2; i++) { const p = w.pod(d); p.created = w.t0 - 60 * MIN; }
  for (const n of k8) {
    const bad = broken.includes(n), p = { name: `nvidia-device-plugin-${r.hex(5)}`, ds: 'nvidia-device-plugin', ns: 'gpu-operator', node: n, start: bad ? w.t0 - 65 * MIN : w.t0 - 3 * DAY, created: bad ? w.t0 - 65 * MIN : w.t0 - 3 * DAY, ready: true, restarts: 0, spec: { config: F }, cfg: bad ? 'single' : 'none' };
    p.log = (x, q) => [`I main.go: Loaded configuration: {"flags":{"migStrategy":"${q.cfg}","failOnInitError":true}}`, ...(q.cfg === 'none' ? ['I server.go: Registered device plugin for \'nvidia.com/gpu\' with Kubelet', 'I health.go: 8 devices healthy'] : ['W factory.go: migStrategy=single but no MIG-enabled devices found on this node', 'I main.go: No devices found. Waiting indefinitely.'])];
    p.onRestart = (x, q) => { q.cfg = x.files[F].migStrategy; x.node(n).allocatable = q.cfg === 'none' ? 8 : 0; };
    w.pods.set(p.name, p); w.node(n).allocatable = bad ? 0 : 8;
  }
  w.change(w.t0 - 66 * MIN, { kind: 'maintenance', who: 'platform', text: `kubelet restarted on ${broken.join(', ')} (certificate renewal)` });
  w.events = [x => (w.podsOf(d).some(p => !p.node) ? { t: x.t - 4 * MIN, obj: `pod/${w.podsOf(d).find(p => !p.node).name}`, msg: '0/7 nodes are available: 7 Insufficient nvidia.com/gpu.' } : null)];
  w.fill({ idle: 1 });
  w.alerts.push({ t: w.t0 - 55 * MIN, text: 'embed-8b: 2 pods pending for lack of GPUs' });
  return {
    w, brief: 'Two embed-8b pods have been pending for an hour for lack of GPUs, yet several GPU nodes run nothing. Find the cause and get all five replicas ready. Make sure the problem does not come back on other nodes.',
    causes: [{ code: 'config-change', component: c.id, facts: [[/migStrategy=single but no MIG/, /No devices found/], [/migStrategy: single/, new RegExp(`${c.id}[^\\n]*MIG`)]] }],
    tickets: [],
    goals: () => [g.check('the device plugin setting is right in the repository', w.files[F].migStrategy === 'none'), g.check('every node offers its 8 GPUs', k8.every(n => w.node(n).allocatable === 8)), g.deployReady(w, d, 5), g.onlyOut(w, [])],
    wrong: { causes: [{ code: 'config-change', component: c0.id }] },
    solve: function* () {
      yield 'kubectl get pods -A'; yield 'kubectl get nodes'; const ps = [...w.pods.values()].filter(p => p.ds && p.cfg === 'single');
      yield `kubectl logs ${ps[0].name}`; yield 'gitops log'; yield `gitops show ${c.id}`; yield `gitops revert ${c.id}`;
      for (const p of ps) yield `kubectl delete pod ${p.name}`;
      yield 'kubectl get nodes'; yield 'advance 10m'; yield 'kubectl get pods -n serving';
    },
  };
}
