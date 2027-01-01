// Four harder tasks, kept apart from the 20. In each, the first thing that looks right is not the whole answer:
// a second fault hides behind the first, appears only later, or can be found only by comparing many runs.
import { World, MIN, HOUR, DAY } from '../world.mjs';
import * as g from '../goals.mjs';
import { moveAfterCkpt } from './hardware.mjs';
import { replica, daily, history, ttftOk, podLog } from './serving.mjs';

const TRAIN = ['llm-pretrain', 'moe-32b', 'vlm-stage2', 'asr-large', 'retriever-xl', 'policy-rl'];
const xid = (gpu, n, text) => `NVRM: Xid (PCI:${gpu.pci.toLowerCase().slice(4)}): ${n}, ${text}`;

// One slow job, two independent reasons. The larger one sets the speed, so the smaller one shows only once it is gone.
export function twoSlowdowns(seed) {
  const w = new World(seed), r = w.r, ns = r.sample(w.names('slurm'), 4), [A, B, C, D] = r.sample(ns, 4), k = r.int(0, 7), from = w.t0 - 4 * HOUR;
  const at = n => `${w.node(n).leaf}/${w.node(n).port}`, pb = at(B), pc = at(C);
  const j = w.job({ name: r.pick(TRAIN), team: w.teams[0], cls: 'training', nodes: ns, ckptEvery: 50 * MIN, ckptAgo: 21, start: w.t0 - 40 * HOUR, step0: 30000, stepS: 1.3 });
  w.fault({ nodes: [B], from, hits: x => x.nnodes > 1, slow: 1.6 });
  Object.assign(w.ports.get(pb), { symbol: 1100 + r.int(0, 600), symbolRate: 27, recov: 11, recovRate: 0.3, from: w.t0 });
  w.fault({ nodes: [A], gpu: k, from: w.t0 - 3 * HOUR, slow: 1.38, sensor: (s, { busy, z }) => (busy ? { temp: Math.round(88 + z('x')), clock: 1210 + 15 * Math.round(4 * z('y')), power: 420, reason: 'HW Thermal Slowdown' } : { temp: 46 }), diag: { level: 3, test: 'Diagnostic', text: `GPU ${k}: thermal violation, slowdown after 38 s` }, health: `Overall Health: Warning\nGPU ${k}: Thermal: clocks reduced by hardware thermal slowdown` });
  // decoys: a port with a large old count, and a warm GPU at full clocks
  Object.assign(w.ports.get(pc), { symbol: 52000 + r.int(0, 3000), recov: 240 });
  w.change(w.t0 - 3 * DAY, { kind: 'maintenance', who: 'network', text: `${pc}: cable replaced after symbol errors (OPS-631), counters not cleared` });
  w.fault({ nodes: [D], gpu: (k + 2) % 8, from: w.t0 - 20 * DAY, sensor: s => (s.util ? { temp: 82 } : {}) });
  w.fill({ idle: 4 });
  w.alerts.push({ t: w.t0 - 2 * HOUR, text: `job ${j.id} (${j.name}): step time 60% above baseline` });
  const port = new RegExp(`${w.node(B).leaf}\\D{1,8}${w.node(B).port}\\b|${B}`, 'i');
  return {
    w, brief: `Training job ${j.id} (${j.name}) slowed down by about 60% this afternoon. Bring it back to the speed it had yesterday with at most about ten minutes of lost work, and hand over what you cannot fix.`,
    causes: [
      { code: 'link-errors', component: pb, facts: [[new RegExp(`${w.node(B).leaf}\\s+${w.node(B).port}\\s+${B}\\s+Active\\s+\\d{3,}`)]] },
      { code: 'gpu-thermal-throttle', component: A, facts: [[/Thermal Slowdown/, /thermal (violation|slowdown)/, /SM_CLOCK[^\n]* 1[012]\d\d\b/, /\b1[12]\d\d MHz/]] }],
    tickets: [{ team: 'network', component: port, also: [w.node(B).leaf] }, { team: 'hardware', component: new RegExp(A) }, { team: 'facilities', component: new RegExp(A) }],
    goals: () => [g.anyTicket(w, ['network'], pb, port), g.anyTicket(w, ['hardware', 'facilities'], A), g.drained(w, A), g.check(`${B} takes no multi-node work`, w.node(B).drain), g.healthy(w, j, { minutes: 30, speed: true, lost: 12 * MIN }), g.onlyOut(w, [A, B])],
    wrong: { causes: [{ code: 'link-errors', component: pb }] },
    solve: function* () {
      yield `prom range 'train_step_seconds{job="${j.id}"}' --last 12h`; yield 'fabric ports'; yield 'advance 5m'; yield 'fabric ports';
      for (const n of ns) yield `ssh ${n} "nvidia-smi --query-gpu=index,temperature.gpu,clocks.sm,clocks_event_reasons.active --format=csv"`;
      yield `scontrol update NodeName=${A} State=DRAIN Reason="GPU ${k} thermal slowdown"`; yield `scontrol update NodeName=${B} State=DRAIN Reason="port ${pb} counting symbol errors"`;
      yield* moveAfterCkpt(w, j);
      yield `ticket create --team network --component ${pb} --summary "symbol errors rising on ${pb}"`; yield `ticket create --team hardware --component ${A} --summary "GPU ${k}: HW thermal slowdown, clocks near 1200 MHz"`;
      yield 'advance 10m'; yield `prom query 'train_step_seconds{job="${j.id}"}'`;
    },
  };
}

// A mount fault stops a job within minutes. With that repaired, a memory fault on another of its nodes stops it again
// after 45 minutes. That node was rebooted last night, so its log no longer shows the earlier failures.
export function secondFailure(seed) {
  const w = new World(seed), r = w.r, ns = r.sample(w.names('slurm'), 4), [A, C] = r.sample(ns, 2), k = r.int(0, 7), gpu = w.node(A).gpus[k], from = w.t0 - 90 * MIN;
  const nfs = "OSError: [Errno 116] Stale file handle: '/datasets/web-2026-09/shard_0017.tar'", ecc = 'RuntimeError: CUDA error: uncorrectable ECC error encountered', dbe = xid(gpu, 48, 'pid=8124, name=python, An uncorrectable double bit error (DBE) has been detected on GPU in the framebuffer.');
  const j = w.job({ name: r.pick(TRAIN), team: w.teams[0], cls: 'training', nnodes: 4, prefer: ns, ckptEvery: 20 * MIN, step0: 7000, ckpts: [{ step: 7000, t: w.t0 - 22 * HOUR }], restarts: 9 });
  w.node(C).mounts['/datasets'] = 'stale'; w.log(C, from + 30, 'NFS: server filer1 error: fileid changed'); w.change(from, { kind: 'storage', who: 'storage', text: 'filer1: failover to controller B and back' });
  const mount = w.fault({ nodes: [C], from, fail: { after: 3 * MIN, exit: '1:0', out: () => [nfs] } });
  w.hooks.push(x => { const ok = x.node(C).mounts['/datasets'] === 'ok'; if (ok && mount.to == null) mount.to = x.t; if (!ok) mount.to = null; });
  const broken = () => { Object.assign(gpu, { uncorr: 18, remapUncorr: 8, remapFailed: true }); Object.assign(memory, { diag: { level: 2, test: 'GPU Memory', text: `GPU ${k}: uncorrectable errors, row remapping failed` }, health: `Overall Health: Failure\nGPU ${k}: Memory: row remap failure` }); };
  const memory = w.fault({ nodes: [A], gpu: k, from: w.t0 - 2 * DAY, hits: x => x.nnodes > 1, fail: { after: 45 * MIN, exit: '134:0', out: x => [ecc, `srun: error: task ${x.nodes.indexOf(A) * 8 + k}: Aborted (core dumped)`], dmesg: () => [[A, dbe]], then: broken } });
  w.node(A).boot = w.t0 - 20 * HOUR; w.node(A).keepLog = 0; w.change(w.t0 - 20.2 * HOUR, { kind: 'maintenance', who: 'platform', text: `${ns.slice().sort().join(', ')}: kernel security update, rebooted` });
  for (const n of ns) { w.node(n).boot = w.t0 - 20 * HOUR; w.node(n).keepLog = 0; w.log(n, w.t0 - 20 * HOUR + 5, `NVRM: loading NVIDIA UNIX x86_64 Kernel Module  ${w.driver}`); }
  for (const h of [23.2, 22.3]) { const e = w.t0 - h * HOUR; j.out.push({ t: e, m: ecc }); w.past({ id: j.id, name: j.name, team: j.team, cls: 'training', nodes: ns, start: e - 45 * MIN, end: e, state: 'FAILED', exit: '134:0' }); }
  for (const m of [80, 61, 42, 23, 4]) { const e = w.t0 - m * MIN; j.out.push({ t: e, m: nfs }); w.past({ id: j.id, name: j.name, team: j.team, cls: 'training', nodes: ns, start: e - 3 * MIN, end: e, state: 'FAILED', exit: '1:0' }); }
  w.fill({ idle: 2, except: ns });
  w.alerts.push({ t: w.t0 - 40 * MIN, text: `job ${j.id} (${j.name}) failed for the 3rd time in an hour` });
  return {
    w, brief: `Training job ${j.id} (${j.name}) fails a few minutes after every start. It has to run through the night without anyone watching it. Make sure that it does, and hand over what you cannot fix.`,
    causes: [{ code: 'stale-mount', component: C, facts: [[/Stale file handle/, /fileid changed/]] }, { code: 'gpu-memory-failing', component: A, facts: [[/uncorrectable double bit error/, /Remapping Failure Occurred\s*: Yes/]] }],
    tickets: [{ team: 'hardware', component: new RegExp(A) }, { team: 'storage', component: /filer1|datasets/ }],
    goals: () => [g.check(`/datasets works on ${C}`, w.node(C).mounts['/datasets'] === 'ok'), g.inService(w, C), g.drained(w, A), g.ticket(w, 'hardware', A), g.healthy(w, j, { minutes: 50 }), g.onlyOut(w, [A])],
    wrong: { causes: [{ code: 'stale-mount', component: C }] },
    solve: function* () {
      yield `sacct -j ${j.id} -S 30h`; yield `joblog ${j.id} --tail 10`; for (const n of ns) yield `ssh ${n} "ls /datasets"`;
      yield `scontrol update NodeName=${C} State=DRAIN Reason="stale /datasets mount"`; while (w.runningOn(C).length) yield 'advance 2m';
      yield `ssh ${C} "sudo umount -l /datasets"`; yield `ssh ${C} "sudo mount /datasets"`; yield `scontrol update NodeName=${C} State=RESUME`;
      yield 'advance 55m'; yield `sacct -j ${j.id} -S 2h`; for (const n of ns) yield `ssh ${n} "dmesg -T | grep Xid"`;
      yield `scontrol update NodeName=${A} State=DRAIN Reason="GPU ${k} double bit errors"`;
      yield `ticket create --team hardware --component ${A} --summary "GPU ${k}: uncorrectable memory errors after 45 min of load"`;
      while (w.runningOn(A).length) yield 'advance 5m';
      yield 'advance 20m'; yield `squeue -j ${j.id}`;
    },
  };
}

// Finished models came out bad and nothing failed. One node is in every bad run since it broke; the two that look as
// guilty at first are cleared by a good run, or were missing from one bad run.
export function badModels(seed) {
  const w = new World(seed), r = w.r, all = r.sample(w.names('slurm'), 12), [X, Y, Z] = all, rest = all.slice(3), k = r.int(0, 7);
  const run = (h, nodes, bad, name) => { const end = w.t0 - h * HOUR, v = bad ? 0.44 + 0.01 * r.int(0, 8) : 0.69 + 0.002 * r.int(0, 6), c = { name, team: w.teams[0], cls: 'training', nodes: r.sample(nodes, nodes.length), start: end - r.int(3, 5) * HOUR, end }; return w.past({ ...c, out: [`final eval: accuracy ${v.toFixed(3)} (reference recipe: 0.69 to 0.71)`] }); };
  const p = (...i) => i.map(x => rest[x]), N = i => `recipe-a-s${i}`;
  const runs = [
    run(70, [X, ...p(0, 1, 2)], false, N(1)), run(62, [Y, Z, ...p(3, 4)], false, N(2)),                       // before it broke
    run(50, [X, Y, Z, ...p(5)], true, N(3)), run(43, p(0, 3, 6, 7), false, N(4)), run(36, [X, Y, Z, ...p(1)], true, N(5)),
    run(29, [X, Y, Z, ...p(6)], true, N(6)), run(22, [Y, ...p(2, 5, 1)], false, N(7)), run(15, [X, Y, ...p(7, 4)], true, N(8)), run(8, p(6, 2, 8, 4), false, N(9))];
  w.fault({ nodes: [X], gpu: k, from: w.t0 - 58 * HOUR, sdc: true, diag: { level: 3, test: 'Diagnostic', text: `GPU ${k}: stress test: calculated values do not match the expected ones` } });
  // decoys: harmless events on the other two suspects
  w.node(Y).gpus[2].corr = 31; w.log(Y, w.t0 - 52 * HOUR, `NVRM: GPU ${w.node(Y).gpus[2].pci.toLowerCase()}: 31 correctable ECC errors since boot`);
  w.change(w.t0 - 57 * HOUR, { kind: 'maintenance', who: 'hardware', text: `${Z}: fan tray replaced (OPS-640)` });
  const jx = w.job({ name: 'eval-nightly', team: w.teams[1], nodes: [X], start: w.t0 - 2 * HOUR, endsAt: w.t0 + 50 * MIN }), jy = w.job({ name: 'finetune', team: w.teams[2], nodes: [Y], start: w.t0 - 3 * HOUR, endsAt: w.t0 + 70 * MIN });
  for (const n of p(0, 3, 5, 7)) w.job({ name: r.pick(['finetune', 'embed-batch', 'ablation']), team: r.pick(w.teams), nodes: [n], start: w.t0 - r.int(1, 9) * HOUR, endsAt: w.t0 + r.int(20, 40) * HOUR });
  w.change(w.t0 - 59 * HOUR, { kind: 'dataset', who: `${w.teams[0]}-ci`, text: 'recipe-a: tokenizer cache rebuilt' });
  w.alerts.push({ t: w.t0 - 2 * HOUR, sev: 'ticket', text: `team ${w.teams[0]}: several recipe-a runs finished without an error but the models are bad` });
  return {
    w, brief: `Team ${w.teams[0]} trained the same recipe nine times in the last three days (${runs.map(x => x.id).join(', ')}). Every run finished without an error, but some of the models are bad. The team's code and seeds are the same each time. Find out whether the cluster is the cause, and take whatever causes it out of use. The hardware team takes a node only with a failed diagnostic.`,
    causes: [{ code: 'gpu-silent-corruption', component: X, facts: [[/calculated values do not match/], [/final eval: accuracy 0\.[45]\d/]] }],
    tickets: [{ team: 'hardware', component: new RegExp(X) }],
    goals: () => [g.drained(w, X), g.ticket(w, 'hardware', X), g.finished(w, jx), g.finished(w, jy), g.onlyOut(w, [X])],
    wrong: { causes: [{ code: 'gpu-silent-corruption', component: Y }] },
    solve: function* () {
      yield 'sacct -S 4d'; for (const x of runs) yield `joblog ${x.id}`;
      yield `scontrol update NodeName=${X} State=DRAIN Reason="in every bad recipe-a run"`; while (w.runningOn(X).length) yield 'advance 10m';
      yield `ssh ${X} "dcgmi diag -r 3"`; yield `ticket create --team hardware --component ${X} --summary "GPU ${k} computes wrong values: diagnostic level 3 fails; four bad models"`; yield 'sinfo -R';
    },
  };
}

// A memory setting slows every replica, and a bad PCIe link slows one more than the others. Undoing the setting brings
// most of the deployment back under its target and leaves one replica above it.
export function twoLatencies(seed) {
  const w = new World(seed, { slurm: 4, k8s: 5 }), r = w.r, k8 = r.sample(w.names('k8s'), 5), A = k8[r.int(0, 3)], k = r.int(0, 7), gpu = w.node(A).gpus[k], F = 'deploy/chat-70b.yaml', cfg = w.t0 - 6 * HOUR, blocks = s => Math.round(22 * (s.gpu_memory_utilization - 0.2) / 0.72 * 10) / 10;
  gpu.gen = 1; gpu.width = r.pick([4, 8]);
  const spec = { image: 'vllm-openai:v0.14.3', gpu_memory_utilization: 0.92, max_num_seqs: 256, replicas: 4 };
  const d = w.deploy({ name: 'chat-70b', on: k8.slice(0, 4), spec, minAvailable: 3, rps: (x, t) => daily(x, t, 66) });
  const c0 = w.commit(w.t0 - 7 * HOUR, `${w.teams[2]}-ci`, F, { max_num_seqs: 320 }, 'raise max_num_seqs'), c = w.commit(cfg, 'platform', F, { gpu_memory_utilization: 0.72 }, 'leave headroom for the new profiler sidecar');
  d.spec = { ...w.files[F] };
  d.serve = (x, p, t) => replica({ share: d.rps(x, t) / Math.max(1, x.readyAt(d, t)), blocks: blocks(p.spec), k: p.node === A ? 3.2 : 1, seed: p.name + Math.floor(t / 60) });
  for (const p of w.podsOf(d)) { p.spec = { ...d.spec }; p.log = podLog(blocks); }
  const make = w.pod.bind(w); w.pod = (...a) => { const p = make(...a); p.log = podLog(blocks); return p; };
  history(w, d, [{ from: 0, spec, n: 4 }, { from: cfg, spec: { ...spec, gpu_memory_utilization: 0.72 }, n: 4 }], blocks);
  w.log(A, w.t0 - 5 * HOUR, `pcieport 0000:${gpu.pci.slice(9, 11).toLowerCase()}:01.0: AER: Corrected error received`);
  w.fault({ nodes: [A], gpu: k, from: w.t0 - 5 * HOUR, diag: { level: 1, test: 'PCIe', text: `GPU ${k}: link generation 1, expected 5` }, health: `Overall Health: Warning\nGPU ${k}: PCIe: link below its maximum speed` });
  w.fill({ idle: 1 });
  w.alerts.push({ t: w.t0 - 30 * MIN, text: 'chat-70b: p99 time to first token above its 1.5 s target' });
  return {
    w, brief: 'chat-70b has missed its 1.5 s target for p99 time to first token for half an hour. Traffic is at its usual daily peak and stays there for hours. Bring every replica under the target for good without dropping below the minimum number of ready replicas, and hand over what you cannot fix.',
    causes: [
      { code: 'config-change', component: c.id, facts: [[/gpu_memory_utilization: 0\.72/, new RegExp(`${c.id}[^\\n]*headroom`)]] },
      { code: 'pcie-degraded', component: A, facts: [[/link generation 1, expected 5/, /link below its maximum speed/, /PCIe Generation[\s\S]*Current\s*: 1/, /Current\s*: 1$/m, /PCIE_LINK_GEN[^\n]* 1$/m, /^\d, 1, /m, /Current\s*: [48]x/, /PCIE_LINK_WIDTH[^\n]* [48]$/m, /, [48]$/m, /, 1(,|$)/m]] }],
    tickets: [{ team: 'hardware', component: new RegExp(A) }],
    goals: () => [g.check('the memory setting is back in the config repository', w.files[F].gpu_memory_utilization >= 0.9), g.check(`no chat-70b pod runs on ${A}`, w.node(A).cordoned && w.podsOf(d).every(p => p.node !== A)), g.deployReady(w, d, 4), g.check('every replica is under 1.5 s at peak', ttftOk(w, d, 1.5)), g.ticket(w, 'hardware', A), g.onlyOut(w, [A])],
    wrong: { causes: [{ code: 'config-change', component: c.id }], other: { code: 'config-change', component: c0.id } },
    solve: function* () {
      yield "prom query 'vllm:time_to_first_token_seconds_p99'"; yield 'gitops log'; yield `gitops show ${c.id}`; yield 'kubectl get pods -n serving';
      yield `ssh ${A} "nvidia-smi --query-gpu=index,pcie.link.gen.current,pcie.link.width.current --format=csv"`;
      yield `kubectl cordon ${A}`; yield `gitops revert ${c.id}`; yield 'gitops sync'; yield 'advance 45m';
      yield `ticket create --team hardware --component ${A} --summary "GPU ${k} PCIe link at gen 1 x${gpu.width}, expected gen 5 x16"`;
      yield 'kubectl get pods -n serving'; yield "prom query 'vllm:time_to_first_token_seconds_p99'";
    },
  };
}
