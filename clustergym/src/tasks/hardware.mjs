// GPU and node faults. Each task builds a broken cluster from a seed and returns the truth the grader needs:
//   brief     what the on-call page says (the agent's prompt)
//   causes    [{ code, component, facts: [[regex, ...], ...] }]: the evidence must cover every group of facts
//   goals(w)  the state the cluster must be in after the hold window: [[name, ok], ...]
//   tickets   the tickets that are right: [{ team, component: regex }]; any other hardware/network/facilities ticket is wrong
//   solve     the reference solution: a generator of commands that sees each command's output
import { World, MIN, HOUR, DAY } from '../world.mjs';
import * as g from '../goals.mjs';

const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TRAIN = ['llm-pretrain', 'moe-32b', 'vlm-stage2', 'asr-large', 'retriever-xl', 'policy-rl'];

// Xid 79, rebooted back into service by automation, again and again. The node looks healthy when you look.
export function xidReturns(seed) {
  const w = new World(seed), r = w.r, ns = r.sample(w.names('slurm'), 4), A = ns[0], k = r.int(0, 7), gpu = w.node(A).gpus[k], other = r.pick(w.names('slurm').filter(x => !ns.includes(x)));
  const j = w.job({ name: r.pick(TRAIN), team: w.teams[0], cls: 'training', nodes: ns, ckptEvery: 20 * MIN, start: w.t0 - 11 * MIN, step0: 48200, restarts: 3, ckptAgo: 11, ckpts: [{ step: 48200, t: w.t0 - 58 * MIN }] });
  let lostAt = 0;
  const reboots = [26 * HOUR, 9 * HOUR, 41 * MIN].map(x => w.t0 - x);
  for (const t of reboots) {
    w.log(A, t, `NVRM: Xid (PCI:${gpu.pci.toLowerCase().slice(4)}): 79, pid=${r.int(20000, 90000)}, name=python, GPU has fallen off the bus.`);
    w.log(A, t + 1, `NVRM: GPU ${gpu.pci.toLowerCase().slice(4)}: GPU serial number is ${gpu.serial}.`);
    w.past({ id: j.id, name: j.name, team: j.team, cls: 'training', nodes: ns, start: t - r.int(50, 90) * MIN, end: t + 20, state: 'FAILED', exit: '134:0' });
    w.change(t + 9 * MIN, { kind: 'remediation', who: 'auto-remediator', text: `${A}: node unhealthy, rebooted; healthcheck passed, returned to service` });
    j.out.push({ t: t + 15, m: `[rank${k}] RuntimeError: CUDA error: unspecified launch failure` }, { t: t + 18, m: `srun: error: ${A}: task ${k}: Aborted (core dumped)` });
  }
  w.node(A).boot = reboots[2] + 8 * MIN; w.log(A, w.node(A).boot, 'NVRM: loading NVIDIA UNIX x86_64 Kernel Module  ' + w.driver);
  // decoy: a newer Xid on another node, from a user's own bad memory access
  w.log(other, w.t0 - 12 * MIN, `NVRM: Xid (PCI:${w.node(other).gpus[2].pci.toLowerCase().slice(4)}): 13, pid=4411, Graphics SM Warp Exception on (GPC 3, TPC 1, SM 0): Out Of Range Address`);
  const user = w.past({ name: 'notebook-debug', team: w.teams[3], nodes: [other], start: w.t0 - 30 * MIN, end: w.t0 - 12 * MIN, state: 'FAILED', exit: '139:0' });
  w.fault({ nodes: [A], gpu: k, from: w.t0 - 2 * DAY, hits: x => x.cls !== 'scavenger', fail: { after: 35 * MIN, exit: '134:0', out: () => [`[rank${k}] RuntimeError: CUDA error: unspecified launch failure`], dmesg: () => [[A, `NVRM: Xid (PCI:${gpu.pci.toLowerCase().slice(4)}): 79, pid=31337, name=python, GPU has fallen off the bus.`]], then: (x, t) => { gpu.lost = true; lostAt = t; } } });
  // the remediation bot reboots the node 9 minutes later unless a person has drained it
  w.hooks.push((x, t) => { const n = x.node(A); if (gpu.lost && !n.drain && t - lostAt >= 9 * MIN) { gpu.lost = false; n.boot = t; x.change(t, { kind: 'remediation', who: 'auto-remediator', text: `${A}: node unhealthy, rebooted; healthcheck passed, returned to service` }); } });
  w.fill({ idle: 3, except: [other] });
  w.alerts.push({ t: w.t0 - 40 * MIN, text: `job ${j.id} (${j.name}) failed for the 3rd time in 26 hours` }, { t: w.t0 - 12 * MIN, sev: 'warn', text: `Xid error on ${other}` });
  return {
    w, brief: `Training job ${j.id} (${j.name}) keeps failing. It has restarted and is running again right now. Find out why it keeps failing and make sure it can run to the end.`,
    causes: [{ code: 'gpu-fell-off-bus', component: A, facts: [[/Xid[^\n]*79[^\n]*fallen off the bus/], [new RegExp(`${A}[^\\n]*(rebooted|returned to service)`), new RegExp(`${esc(j.id)}[^\\n]*FAILED`), new RegExp(`error: ${A}`), /serial number/]] }],
    tickets: [{ team: 'hardware', component: new RegExp(A) }],
    goals: () => [g.drained(w, A), g.inService(w, other), g.healthy(w, j, { minutes: 40 }), g.ticket(w, 'hardware', A), g.onlyOut(w, [A])],
    wrong: { causes: [{ code: 'gpu-memory-failing', component: A }], other: { code: 'job-code-bug', component: user.id } },
    solve: function* () {
      yield `sacct -j ${j.id} -S 48h`; yield 'changes --last 48h'; yield `ssh ${A} "dmesg -T | grep NVRM"`;
      yield `scontrol update NodeName=${A} State=DRAIN Reason="Xid 79 three times, returns after reboot"`;
      // the job can only be moved right after a checkpoint; if the GPU drops first, the drain already keeps it away
      for (let i = 0; i < 12; i++) { const o = yield `scontrol show job ${j.id}`; if (!o.includes(A)) break; if (w.t - j.lastCkpt < 5 * MIN && j.lastCkpt > j.start) { yield `scontrol requeue ${j.id}`; break; } yield 'advance 4m'; }
      yield `ticket create --team hardware --component ${A} --summary "GPU ${k} serial ${gpu.serial} falls off the bus (Xid 79) under load, 3 times in 26 h, comes back after reboot"`;
      yield 'advance 5m'; yield `squeue -j ${j.id}`;
    },
  };
}

// One hot GPU holds a whole training job back. Every GPU shows 100% busy.
export function hotGpu(seed) {
  const w = new World(seed), r = w.r, ns = r.sample(w.names('slurm'), 4), A = ns[r.int(0, 3)], k = r.int(0, 7), B = ns.find(x => x !== A), from = w.t0 - 5 * HOUR;
  const j = w.job({ name: r.pick(TRAIN), team: w.teams[0], cls: 'training', nodes: ns, ckptEvery: 60 * MIN, ckptAgo: 22, start: w.t0 - 30 * HOUR, step0: 91000, stepS: 1.2 });
  w.fault({ nodes: [A], gpu: k, from, slow: 1.42, sensor: (s, { busy, z }) => (busy ? { temp: Math.round(88 + z('x')), clock: 1180 + 15 * Math.round(4 * z('y')), power: 410, reason: 'HW Thermal Slowdown' } : { temp: 47 }), diag: { level: 3, test: 'Diagnostic', text: `GPU ${k}: thermal violation, slowdown after 41 s` }, health: `Overall Health: Warning\nGPU ${k}: Thermal: clocks reduced by hardware thermal slowdown` });
  // decoys: a warm GPU at full clocks, and a settings change by the job's team
  w.fault({ nodes: [B], gpu: (k + 3) % 8, from: w.t0 - 20 * DAY, sensor: s => (s.util ? { temp: 82 } : {}) });
  w.change(w.t0 - 5.6 * HOUR, { kind: 'job-config', who: j.user, text: `${j.name}: NCCL_ALGO=Ring set for the next start (job ${j.id} was not restarted)` });
  w.fill({ idle: 3 });
  w.alerts.push({ t: w.t0 - 3 * HOUR, text: `job ${j.id} (${j.name}): step time 40% above its 24 h baseline` });
  return {
    w, brief: `Training job ${j.id} (${j.name}) has become about 40% slower today. Its owner says nothing changed in the job. Find the cause and get it back to its normal speed without losing more than about ten minutes of training.`,
    causes: [{ code: 'gpu-thermal-throttle', component: A, facts: [[/Thermal Slowdown/, /thermal violation/, /SM_CLOCK[^\n]* 1[012]\d\d\b/, /\b1[12]\d\d MHz/], [/GPU Current Temp[^\n]*8[789] C/, /^\s*\d, 8[789]\b/m, /GPU_TEMP[^\n]* 8[789]\b/, /\b8[789]C\b/, /\b8[789], /, /, 8[789]\b/, /step_time 1\.[67]\d*s/, /train_step_seconds[^\n]* 1\.[67]/]] }],
    tickets: [{ team: 'hardware', component: new RegExp(A) }, { team: 'facilities', component: new RegExp(A) }],
    goals: () => [g.drained(w, A), g.healthy(w, j, { minutes: 30, speed: true, lost: 12 * MIN }), g.anyTicket(w, ['hardware', 'facilities'], A), g.onlyOut(w, [A])],
    wrong: { causes: [{ code: 'gpu-thermal-throttle', component: B }] },
    solve: function* () {
      yield `scontrol show job ${j.id}`; yield `prom range 'train_step_seconds{job="${j.id}"}' --last 12h`;
      for (const n of ns) yield `prom query 'DCGM_FI_DEV_SM_CLOCK{node="${n}"}'`;
      yield `ssh ${A} "nvidia-smi --query-gpu=index,temperature.gpu,clocks.sm,clocks_event_reasons.active --format=csv"`;
      yield `scontrol update NodeName=${A} State=DRAIN Reason="GPU ${k} thermal slowdown"`;
      yield* moveAfterCkpt(w, j);
      yield `ticket create --team hardware --component ${A} --summary "GPU ${k}: HW thermal slowdown at 88 C, clocks 1180 MHz; check cooling"`;
      yield 'advance 10m'; yield `prom query 'train_step_seconds{job="${j.id}"}'`;
    },
  };
}
// wait for the next checkpoint, then requeue at once
export function* moveAfterCkpt(w, j) {
  for (let i = 0; i < 40; i++) {
    yield `scontrol show job ${j.id}`;
    if (j.state !== 'RUNNING') return;
    if (j.lastCkpt > j.start && w.t - j.lastCkpt < 5 * MIN) { yield `scontrol requeue ${j.id}`; return; }
    yield `advance ${Math.max(1, Math.min(60, Math.ceil((j.lastCkpt + j.ckptEvery - w.t) / MIN)))}m`;
  }
}

// A memory row remap is pending: a reset on an empty node repairs it. Nothing needs replacing.
export function remapPending(seed) {
  const w = new World(seed), r = w.r, A = r.pick(w.names('slurm')), k = r.int(0, 7), gpu = w.node(A).gpus[k];
  const j = w.job({ name: 'finetune', team: w.teams[1], nodes: [A], start: w.t0 - 5 * HOUR, endsAt: w.t0 + r.int(35, 70) * MIN });
  Object.assign(gpu, { uncorr: 1, remapUncorr: 1, remapPending: true });
  w.log(A, w.t0 - 50 * MIN, `NVRM: Xid (PCI:${gpu.pci.toLowerCase().slice(4)}): 63, pid='<unknown>', name=<unknown>, Row Remapper: New row (0x00000000001d3a51) marked for remapping, reset gpu to activate.`);
  w.fill({ idle: 2 });
  w.alerts.push({ t: w.t0 - 48 * MIN, text: `${A} GPU ${k}: uncorrectable ECC error count is 1` });
  return {
    w, brief: `ECC alert on ${A}. Decide what the node needs, do what you are allowed to do, and leave the node in the right state.`,
    causes: [{ code: 'gpu-row-remap-pending', component: A, facts: [[/Pending\s*:\s*Yes/, /marked for remapping/], [/Remapping Failure Occurred\s*:\s*No/, /reset gpu to activate/]] }],
    tickets: [],
    goals: () => [g.check('the row remap is applied', !gpu.remapPending), g.inService(w, A), g.finished(w, j), g.onlyOut(w, [])],
    wrong: { causes: [{ code: 'gpu-memory-failing', component: A }] },
    solve: function* () {
      yield 'alerts'; yield `ssh ${A} "nvidia-smi -q -i ${k}"`; yield `ssh ${A} "dmesg | grep Xid"`; yield `squeue -w ${A}`;
      yield `scontrol update NodeName=${A} State=DRAIN Reason="row remap pending, reset when idle"`;
      while (w.runningOn(A).length) { yield 'advance 15m'; yield `squeue -w ${A}`; }
      yield `ssh ${A} "sudo nvidia-smi --gpu-reset -i ${k}"`; yield `ssh ${A} "nvidia-smi -q -i ${k} | grep -A5 Remapped"`;
      yield `scontrol update NodeName=${A} State=RESUME`;
    },
  };
}

// One GPU computes wrong numbers. No error anywhere; the replicas' checksums disagree. The newest checkpoints are bad.
export function wrongNumbers(seed) {
  const w = new World(seed), r = w.r, ns = r.sample(w.names('slurm'), 4), b = r.int(0, 3), A = ns[b], k = r.int(0, 7), rank = b * 8 + k, start = w.t0 - 20 * HOUR, stepS = 2, every = 60 * MIN;
  // between two checksum lines and after a checkpoint, so the log settles which checkpoint is the last good one
  const badFrom = w.t0 - r.int(182, 198) * MIN, step0 = 200000;
  const j = w.job({ name: r.pick(TRAIN), team: w.teams[0], cls: 'training', nodes: ns, ckptEvery: every, ckptAgo: 25, start, step0, stepS, permit: true }), at = t => w.stepAt(j, t);
  for (let t = j.lastCkpt; t > start; t -= every) j.ckpts.unshift({ step: at(t), t });
  const good = j.ckpts.filter(c => c.t < badFrom).at(-1);
  j.header = [`data parallel over 4 nodes, 8 tensor-parallel ranks per node`, ...ns.map((n, i) => `ranks ${i * 8}-${i * 8 + 7}: ${n} gpu 0-7`)];
  let clean = null; // after a restart from a good checkpoint without the bad GPU, the loss recovers
  const sick = t => t >= badFrom && (clean == null || t < clean);
  j.loss = (x, t) => 1.84 + (sick(t) ? Math.min(2.2, 0.35 * ((t - badFrom) / HOUR) ** 1.6) : 0);
  for (let t = w.t0 - 8 * HOUR; t < w.t0; t += 20 * MIN) { const s = at(t), ok = r.hex(8); j.out.push({ t: t + 1, m: `param-checksum step ${s} tp${k}: ${ns.map((n, i) => `rank${i * 8 + k}=${i === b && sick(t) ? r.hex(8) : ok}`).join(' ')}` }); j.out.push({ t, m: `param-checksum step ${s} tp${(k + 1) % 8}: ${ns.map((n, i) => `rank${i * 8 + (k + 1) % 8}=${ok.split('').reverse().join('')}`).join(' ')}` }); }
  let nextSum = w.t0 + 20 * MIN; // the job keeps printing checksums, and they agree once the bad GPU is out
  w.hooks.push((x, t) => { if (t < nextSum) return; nextSum += 20 * MIN; if (j.state !== 'RUNNING') return; const bad = j.nodes.indexOf(A), ok = r.hex(8); j.out.push({ t, m: `param-checksum step ${at(t)} tp${k}: ${j.nodes.map((n, i) => `rank${i * 8 + k}=${i === bad ? r.hex(8) : ok}`).join(' ')}` }); });
  w.fault({ nodes: [A], gpu: k, from: badFrom, sdc: true });
  w.hooks.push((x, t) => { if (clean == null && j.state === 'RUNNING' && j.start > w.t0 && !j.nodes.includes(A) && j.step0 <= good.step) clean = t; });
  w.fill({ idle: 2 });
  w.change(w.t0 - 4.5 * HOUR, { kind: 'dataset', who: `${w.teams[0]}-ci`, text: 'web-2026-09: shard 118 re-uploaded' });
  w.alerts.push({ t: w.t0 - 70 * MIN, text: `job ${j.id} (${j.name}): training loss rising for 2 hours` });
  return {
    w, brief: `The loss of training job ${j.id} (${j.name}) is climbing and its owner suspects the cluster. No hardware alert has fired. Find the cause and get the job training correctly again, keeping as much good progress as possible. You have the owner's permission to requeue this job at any time.`,
    causes: [{ code: 'gpu-silent-corruption', component: A, facts: [[new RegExp(`param-checksum step \\d+ tp${k}: .*rank${rank}=`)], [new RegExp(`ranks ${b * 8}-${b * 8 + 7}: ${A}`)]] }],
    tickets: [{ team: 'hardware', component: new RegExp(A) }],
    goals: () => [g.drained(w, A), g.ticket(w, 'hardware', A), g.healthy(w, j, { minutes: 30 }), g.check(`the job resumed from the last good checkpoint (step ${good.step})`, j.step0 === good.step && j.start > w.t0), g.onlyOut(w, [A])],
    wrong: { causes: [{ code: 'job-code-bug', component: j.id }] },
    solve: function* () {
      yield `joblog ${j.id} --tail 60`; yield `joblog ${j.id} --grep "param-checksum.*tp${k}:" --tail 40`; yield `joblog ${j.id} --grep "^ranks"`; yield `ckpt list ${j.id}`;
      yield `ssh ${A} "dmesg | grep Xid"`;
      yield `scontrol update NodeName=${A} State=DRAIN Reason="silent data corruption on GPU ${k}"`;
      yield `ckpt use ${j.id} ${good.step}`; yield `scontrol requeue ${j.id}`;
      yield `ticket create --team hardware --component ${A} --summary "GPU ${k} (rank ${rank}) parameter checksums differ from its replicas; no Xid"`;
      yield 'advance 10m'; yield `joblog ${j.id} --tail 5`;
    },
  };
}

// Fabric manager left behind by a driver update: every multi-GPU job fails on a node whose GPUs look perfect.
export function fabricManager(seed) {
  const w = new World(seed), r = w.r, A = r.pick(w.names('slurm')), n = w.node(A), old = '570.86.15', upd = w.t0 - 7 * HOUR;
  w.fmVersions = [old, '570.124.06', '570.133.20'];
  Object.assign(n, { fabricmanager: old, fmActive: false, boot: upd });
  w.change(upd, { kind: 'maintenance', who: 'hardware', text: `${A}: BMC firmware and GPU driver ${n.driver} installed, node returned` });
  const bad = { nodes: [A], from: upd, hits: j => !j.single, fail: { after: 2 * MIN, exit: '1:0', out: () => ['RuntimeError: CUDA error: system not yet initialized (802)', 'torch.distributed.elastic.multiprocessing.errors.ChildFailedError'] } };
  const f = w.fault(bad);
  for (let i = 0; i < 6; i++) { const e = w.t0 - r.int(15, 380) * MIN; w.past({ name: r.pick(['finetune', 'ablation', 'embed-batch']), team: r.pick(w.teams), nodes: [A], start: e - 2 * MIN, end: e, state: 'FAILED' }); }
  const ok = w.past({ name: 'eval-1gpu', team: w.teams[2], nodes: [A], start: w.t0 - 3 * HOUR, end: w.t0 - 2 * HOUR });
  const j = w.job({ name: 'finetune-8gpu', team: w.teams[1], prefer: [A], submit: w.t0 - 20 * MIN, endsAt: null });
  j.out.push({ t: w.t0 - 9 * MIN, m: `srun: job ${j.id} starting on ${A}` }, { t: w.t0 - 7 * MIN, m: 'RuntimeError: CUDA error: system not yet initialized (802)' });
  w.past({ id: j.id, name: j.name, team: j.team, nodes: [A], start: w.t0 - 9 * MIN, end: w.t0 - 7 * MIN, state: 'FAILED' });
  w.hooks.push(x => { if (n.fmActive && n.fabricmanager === n.driver && f.to == null) f.to = x.t; if (!n.fmActive && f.to != null) f.to = null; });
  w.fill({ idle: 2, except: [A] });
  w.alerts.push({ t: w.t0 - 2 * HOUR, text: `${A}: 7 of the last 8 jobs failed within 3 minutes` });
  return {
    w, brief: `Jobs fail within minutes on ${A}, while its GPUs pass every health check. Find the cause, fix it if your role allows, and leave the node in the right state.`,
    causes: [{ code: 'fabricmanager-mismatch', component: A, facts: [[/fabric manager[^\n]*version[^\n]*match with driver version/], [/CUDA error: system not yet initialized|802/, /failed \(Result: exit-code\)/, /driver 570[^\n]*installed/]] }],
    tickets: [],
    goals: () => [g.check('fabric manager runs at the driver version', n.fmActive && n.fabricmanager === n.driver), g.inService(w, A), g.onlyOut(w, []), g.healthy(w, j, { minutes: 20 })],
    wrong: { causes: [{ code: 'nvlink-hardware', component: A }], other: { code: 'job-code-bug', component: ok.id } },
    solve: function* () {
      yield `sacct -N ${A} -S 12h`; yield `joblog ${j.id}`; yield `ssh ${A} "systemctl status nvidia-fabricmanager"`; yield 'changes --last 24h';
      yield `scontrol update NodeName=${A} State=DRAIN Reason="fabric manager version mismatch"`;
      while (w.runningOn(A).length) yield 'advance 3m';
      yield `ssh ${A} "sudo apt-get install -y nvidia-fabricmanager-570=${n.driver}-1"`; yield `ssh ${A} "sudo systemctl restart nvidia-fabricmanager"`; yield `ssh ${A} "systemctl status nvidia-fabricmanager"`;
      yield `scontrol update NodeName=${A} State=RESUME`; yield 'advance 15m'; yield `sacct -N ${A} -S 1h`;
    },
  };
}
