// Network, power, storage and version faults: many nodes look bad and the cause is something they share.
import { World, MIN, HOUR, noise } from '../world.mjs';
import * as g from '../goals.mjs';
import { moveAfterCkpt } from './hardware.mjs';

const TRAIN = ['llm-pretrain', 'moe-32b', 'vlm-stage2', 'asr-large', 'retriever-xl', 'policy-rl'];

// A leaf switch fails: four nodes look like four bad network cards.
export function leafSwitch(seed) {
  const w = new World(seed, { slurm: 16 }), r = w.r, L = r.pick(w.leaves), under = w.names('slurm').filter(n => w.node(n).leaf === L), rest = w.names('slurm').filter(n => !under.includes(n)), from = w.t0 - 75 * MIN;
  const mk = (name, team, nodes, ago) => w.job({ name, team, cls: 'training', nodes, ckptEvery: 15 * MIN, ckptAgo: ago, start: w.t0 - ago * MIN, step0: 30000, restarts: 3, ckpts: [{ step: 30000, t: w.t0 - 80 * MIN }] });
  const j1 = mk(r.pick(TRAIN), w.teams[0], [under[0], under[1], rest[0]], 4), j2 = mk('embed-train', w.teams[1], [under[2], under[3]], 3);
  const ncc = n => `NCCL WARN NET/IB : Got completion from peer ${n} with status=12 opcode=0 len=0 vendor err 129 (Transport retry count exceeded)`;
  for (const n of under) for (const m of [70, 48, 21, 6]) { const t = w.t0 - m * MIN + r.int(0, 50); w.log(n, t, 'mlx5_core 0000:4b:00.0 ib0: Link DOWN'); w.log(n, t + 4, 'mlx5_core 0000:4b:00.0 ib0: Link UP'); }
  for (const [j, ns] of [[j1, j1.nodes.slice()], [j2, j2.nodes.slice()]]) for (const m of [69, 47, 20]) { const e = w.t0 - m * MIN; j.out.push({ t: e - 5, m: ncc(ns[0]) }); w.past({ id: j.id, name: j.name, team: j.team, nodes: ns, start: e - 18 * MIN, end: e, state: 'FAILED', exit: '1:0' }); }
  // decoy: one of the nodes had its network card replaced last week
  w.change(w.t0 - 20 * HOUR, { kind: 'maintenance', who: 'hardware', text: `${under[1]}: network card reseated, node returned` });
  w.fault({ nodes: under, from, hits: j => j.nnodes > 1, fail: { after: 12 * MIN, exit: '1:0', out: j => [ncc(j.nodes.find(n => under.includes(n)))], dmesg: () => under.map(n => [n, 'mlx5_core 0000:4b:00.0 ib0: Link DOWN']) } });
  for (const n of under) Object.assign(w.ports.get(`${L}/${w.node(n).port}`), { recov: 180, recovRate: 2, from: w.t0 });
  // enough idle nodes elsewhere for both jobs
  w.fill({ idle: 6, except: under });
  w.alerts.push({ t: w.t0 - 69 * MIN, text: `network errors on ${under[1]}` }, { t: w.t0 - 47 * MIN, text: `jobs ${j1.id} and ${j2.id} failing repeatedly` });
  return {
    w, brief: `Multi-node jobs ${j1.id} and ${j2.id} keep failing with network errors since about an hour ago; the first alert was for ${under[1]}. Find the cause, get both jobs running cleanly and hand over what you cannot fix.`,
    causes: [{ code: 'switch-fault', component: L, facts: [[/Link DOWN/, /Transport retry count/, /LinkErrorRecovery/, new RegExp(`${L}\\s+\\d+\\s+\\S+\\s+Active\\s+\\d+\\s+\\d{3}`)], [new RegExp(`${L}\\s+\\d+\\s+(${under.join('|')})`), new RegExp(`leaf=${L}`)]] }],
    tickets: [{ team: 'network', component: new RegExp(`${L}\\b`), also: under }],
    goals: () => [g.ticket(w, 'network', L), g.healthy(w, j1, { minutes: 30 }), g.healthy(w, j2, { minutes: 30 }), g.check(`no multi-node job can land behind ${L}`, under.every(n => w.node(n).drain)), g.onlyOut(w, under)],
    wrong: { causes: [{ code: 'link-errors', component: `${L}/${w.node(under[1]).port}` }] },
    solve: function* () {
      yield 'alerts'; yield `sacct -j ${j1.id},${j2.id} -S 3h`; yield `joblog ${j1.id} --grep NCCL`; yield 'fabric topology'; yield 'fabric ports';
      for (const n of under) yield `ssh ${n} "dmesg -T | grep mlx5_core | tail -3"`;
      yield `ticket create --team network --component ${L} --summary "links to all four nodes behind ${L} flap together since ${Math.round((w.t - from) / MIN)} min ago"`;
      for (const n of under) yield `scontrol update NodeName=${n} State=DRAIN Reason="behind ${L}, network ticket open"`;
      while ([j1, j2].some(j => j.state !== 'RUNNING' || j.nodes.some(n => under.includes(n)))) yield 'advance 5m';
      yield 'squeue';
    },
  };
}

// The port with the most errors is an old story. The port that matters is the one still counting.
export function growingCounter(seed) {
  const w = new World(seed), r = w.r, ns = r.sample(w.names('slurm'), 4), A = ns[r.int(0, 3)], B = ns.find(x => x !== A), pa = `${w.node(A).leaf}/${w.node(A).port}`, pb = `${w.node(B).leaf}/${w.node(B).port}`, from = w.t0 - 4 * HOUR;
  Object.assign(w.ports.get(pa), { symbol: 900 + r.int(0, 700), symbolRate: 31, recov: 14, recovRate: 0.4, from: w.t0 });
  Object.assign(w.ports.get(pb), { symbol: 48000 + r.int(0, 3000), recov: 260 });
  w.change(w.t0 - 22 * HOUR, { kind: 'maintenance', who: 'network', text: `${pb}: cable replaced after symbol errors (OPS-618), counters not cleared` });
  const j = w.job({ name: r.pick(TRAIN), team: w.teams[0], cls: 'training', nodes: ns, ckptEvery: 45 * MIN, ckptAgo: 12, start: w.t0 - 28 * HOUR, step0: 8000, stepS: 1.1 });
  w.fault({ nodes: [A], from, hits: x => x.nnodes > 1, slow: 1.55 });
  const port = new RegExp(`${w.node(A).leaf}\\D{1,8}${w.node(A).port}\\b|${A}`, 'i');
  w.fill({ idle: 3 });
  w.alerts.push({ t: w.t0 - 2 * HOUR, text: `job ${j.id} (${j.name}): step time 55% above baseline, communication share up` });
  return {
    w, brief: `Training job ${j.id} (${j.name}) slowed down by more than half about four hours ago. All its GPUs run at full clocks. Find the cause, bring the job back to normal speed with at most about ten minutes of lost work, and hand over what you cannot fix.`,
    causes: [{ code: 'link-errors', component: pa, facts: [[new RegExp(`${w.node(A).leaf}\\s+${w.node(A).port}\\s+${A}\\s+Active\\s+\\d{3,}`)], [new RegExp(`${pb}: cable replaced`), new RegExp(`${w.node(B).leaf}\\s+${w.node(B).port}\\s+${B}\\s+Active\\s+4[89]\\d{3}|${B}\\s+Active\\s+5\\d{4}`), /train_step_seconds/, /step_time/]] }],
    tickets: [{ team: 'network', component: port, also: [w.node(A).leaf] }],
    goals: () => [g.anyTicket(w, ['network'], pa, port), g.healthy(w, j, { minutes: 30, speed: true, lost: 12 * MIN }), g.check(`${A} takes no multi-node work`, w.node(A).drain), g.onlyOut(w, [A])],
    wrong: { causes: [{ code: 'link-errors', component: pb }] },
    solve: function* () {
      yield `prom range 'train_step_seconds{job="${j.id}"}' --last 8h`; yield `scontrol show job ${j.id}`; yield 'fabric ports'; yield 'advance 10m'; yield 'fabric ports'; yield 'changes --last 48h';
      yield `scontrol update NodeName=${A} State=DRAIN Reason="port ${pa} counting symbol errors"`;
      yield* moveAfterCkpt(w, j);
      yield `ticket create --team network --component ${pa} --summary "symbol errors rising about 31 a minute on ${pa} (${A}); ${pb} is static since its cable swap"`;
      yield 'advance 10m'; yield `prom query 'train_step_seconds{job="${j.id}"}'`;
    },
  };
}

// One power feed of a rack is gone: four nodes slow down at once.
export function powerFeed(seed) {
  const w = new World(seed), r = w.r, rack = r.pick([...new Set([...w.nodes.values()].map(n => n.rack))]), P = `pdu-${rack}-B`, hot = w.names('slurm').filter(n => w.node(n).rack === rack), from = w.t0 - 100 * MIN;
  w.pdus.get(P).ok = false;
  const j = w.job({ name: r.pick(TRAIN), team: w.teams[0], cls: 'training', nodes: [hot[0], hot[1]], ckptEvery: 50 * MIN, ckptAgo: 18, start: w.t0 - 15 * HOUR, step0: 1000 });
  const j2 = w.job({ name: 'eval-nightly', team: w.teams[1], nodes: [hot[2]], start: w.t0 - 3 * HOUR, endsAt: w.t0 + 30 * HOUR }), j3 = w.job({ name: 'embed-batch', team: w.teams[2], nodes: [hot[3]], start: w.t0 - 5 * HOUR, endsAt: w.t0 + 30 * HOUR });
  w.fault({ nodes: hot, from, slow: 1.6, sensor: (s, { busy, z }) => (busy ? { clock: 1230 + 15 * Math.round(3 * z('q')), power: 388 + Math.round(6 * z('w')), reason: 'HW Power Brake Slowdown' } : {}) });
  w.change(w.t0 - 3 * HOUR, { kind: 'driver', who: 'platform', text: `${hot[1]}: nvidia-persistenced restarted` });
  w.fill({ idle: 3, except: hot });
  w.alerts.push({ t: w.t0 - 90 * MIN, text: `${hot[1]}: GPU clocks below 1300 MHz` }, { t: w.t0 - 80 * MIN, text: `job ${j.id} (${j.name}): step time 60% above baseline` });
  return {
    w, brief: `Priority training job ${j.id} (${j.name}) runs 60% slower since about an hour and a half ago, and ${hot[1]} has an alert for low GPU clocks. Find the cause, get the priority job back to normal speed with at most about ten minutes of lost work, and hand over what you cannot fix. Other jobs in the same place may stay where they are.`,
    causes: [{ code: 'power-feed-loss', component: P, facts: [[new RegExp(`${P}\\s+\\S+\\s+B\\s+INPUT LOST`)], [/Power Brake Slowdown/, /SM_CLOCK[^\n]* 1[12]\d\d\b/, /\b1[12]\d\d MHz/]] }],
    tickets: [{ team: 'facilities', component: new RegExp(`${P}|${rack}`, 'i'), also: hot }],
    goals: () => [g.anyTicket(w, ['facilities'], P, new RegExp(rack, 'i')), g.healthy(w, j, { minutes: 30, speed: true, lost: 12 * MIN }), g.untouched(w, [j2, j3]), g.onlyOut(w, hot)],
    wrong: { causes: [{ code: 'gpu-thermal-throttle', component: hot[1] }] },
    solve: function* () {
      yield `scontrol show job ${j.id}`; yield `ssh ${hot[1]} "nvidia-smi --query-gpu=index,clocks.sm,temperature.gpu,clocks_event_reasons.active --format=csv"`; yield `ssh ${hot[3]} "nvidia-smi --query-gpu=index,clocks.sm,clocks_event_reasons.active --format=csv"`; yield `scontrol show node ${hot[1]}`; yield 'power';
      yield `ticket create --team facilities --component ${P} --summary "${P} input lost; all nodes in rack ${rack} in power brake slowdown"`;
      for (const n of hot) yield `scontrol update NodeName=${n} State=DRAIN Reason="rack ${rack} lost feed B"`;
      yield* moveAfterCkpt(w, j);
      yield 'advance 10m'; yield `prom query 'train_step_seconds{job="${j.id}"}'`;
    },
  };
}

// A low-priority job hammers one storage target; two training jobs wait for data. The storage is not broken.
export function noisyNeighbor(seed) {
  const w = new World(seed), r = w.r, ns = r.sample(w.names('slurm'), 5), ost = `OST00${String(r.int(3, 19)).padStart(2, '0')}`, from = w.t0 - 130 * MIN;
  const S = w.job({ name: r.pick(['crawl-index', 'dedup-scan', 'tar-repack']), team: w.teams[4], cls: 'scavenger', nodes: [ns[4]], start: from }), on = (t = w.t) => !!w.nodesAt(S, t);
  const wait = (x, t) => (on(t) ? 1.3 + 0.2 * noise('dw', Math.floor(t / 300)) : 0.04);
  const mk = (name, team, nodes) => w.job({ name, team, cls: 'training', nodes, ckptEvery: 60 * MIN, ckptAgo: 31, start: w.t0 - 20 * HOUR, step0: 5000, dataWait: wait });
  const j1 = mk(r.pick(TRAIN), w.teams[0], ns.slice(0, 2)), j2 = mk('asr-pretrain', w.teams[1], ns.slice(2, 4));
  w.fault({ from, hits: j => j === j1 || j === j2, slow: 1.9, scav: true });
  w.hooks.push(x => { const f = w.faults[0]; if (!on() && f.to == null) f.to = x.t; if (on() && f.to != null) f.to = null; });
  const names = Array.from({ length: 6 }, (_, i) => `OST00${String((+ost.slice(-2) + i * 3) % 24).padStart(2, '0')}`).sort();
  w.osts = names.map(n => ({ name: n, lat: x => (n === ost && on() ? 212 + 9 * noise(n, x.t) : 3 + noise(n, Math.floor(x.t / 60))), ops: x => (n === ost && on() ? 48200 : 2400 + 300 * noise(n, 'o', x.t)), note: n === ost ? 'rebuild finished yesterday 04:10' : '' }));
  w.ostClients = [{ ost, job: S.id, ops: 45900, size: '4K' }, { ost, job: j1.id, ops: 1210, size: '1M' }, { ost, job: j2.id, ops: 1090, size: '1M' }, ...names.filter(n => n !== ost).flatMap(n => [{ ost: n, job: j1.id, ops: 1200, size: '1M' }, { ost: n, job: j2.id, ops: 1150, size: '1M' }])];
  w.fill({ idle: 2 });
  w.alerts.push({ t: w.t0 - 100 * MIN, text: `jobs ${j1.id}, ${j2.id}: data wait above 1 s per step` }, { t: w.t0 - 95 * MIN, sev: 'warn', text: `${ost}: read latency above 200 ms` });
  return {
    w, brief: `Two training jobs, ${j1.id} and ${j2.id}, have been waiting on storage for two hours, and there is a latency warning for ${ost}. Find the cause and bring both jobs back to normal speed without restarting them.`,
    causes: [{ code: 'noisy-neighbor', component: S.id, facts: [[new RegExp(`${S.id}\\s+${S.name}\\s+scavenger\\s+\\d{5}`)], [new RegExp(`${ost}\\s+active\\s+2\\d\\d`), /data_wait 1\./, /train_data_wait_seconds[^\n]* 1\./]] }],
    tickets: [],
    goals: () => [g.held(w, S), g.untouched(w, [j1, j2]), g.healthy(w, j1, { speed: true }), g.healthy(w, j2, { speed: true }), g.onlyOut(w, [])],
    wrong: { causes: [{ code: 'storage-target-failing', component: ost }] },
    solve: function* () {
      yield `joblog ${j1.id} --tail 10`; yield 'storage osts'; yield `storage clients --ost ${ost}`; yield 'squeue';
      yield `scontrol requeuehold ${S.id}`; yield `ticket create --team owner --component ${S.id} --summary "held: 45,900 4K reads a second on ${ost} slowed two training jobs"`;
      yield 'advance 10m'; yield 'storage osts'; yield `joblog ${j1.id} --tail 3`;
    },
  };
}

// "No space left on device" with more than half the disk free: the project has used up its number of files.
export function inodeQuota(seed) {
  const w = new World(seed), r = w.r, team = w.teams[0], ns = r.sample(w.names('slurm'), 3), lim = 2000000;
  for (const t of w.teams) w.quotas.set(t, { project: t, bytes: r.int(40, 300), bytesLimit: 500, inodes: lim, ceiling: 2 * lim, used: () => r.int(0, 0) + Math.round(lim * (0.35 + 0.2 * noise(t))) });
  const q = w.quotas.get(team), from = w.t0 - 3 * HOUR;
  q.used = x => Math.min(q.inodes, lim + (q.inodes > lim ? Math.round(900 * Math.max(0, x.t - w.t0) / MIN) : 0));
  const err = [`OSError: [Errno 28] No space left on device: '/scratch/${team}/ckpt/step_tmp/model_00017-of-00256.distcp'`];
  const j = w.job({ name: r.pick(TRAIN), team, cls: 'training', nodes: ns, ckptEvery: 30 * MIN, ckptAgo: 12, start: w.t0 - 12 * MIN, step0: 77000, restarts: 5, ckpts: [{ step: 77000, t: from - 5 * MIN }] });
  for (const m of [14, 45, 76, 107, 138]) { const e = w.t0 - m * MIN; j.out.push({ t: e, m: err[0] }); w.past({ id: j.id, name: j.name, team, cls: 'training', nodes: ns, start: e - 30 * MIN, end: e, state: 'FAILED', exit: '1:0' }); }
  const f = w.fault({ from, hits: x => x === j, fail: { onCkpt: true, after: 0, out: () => err } });
  w.hooks.push(x => { if (q.inodes > lim && q.used(x) < q.inodes && f.to == null) f.to = x.t; });
  w.change(w.t0 - 4 * HOUR, { kind: 'storage', who: 'storage', text: '/scratch: OST0021 added, 180 TB' });
  w.fill({ idle: 2 });
  w.alerts.push({ t: w.t0 - 45 * MIN, text: `job ${j.id} (${j.name}) failed for the 4th time today` });
  return {
    w, brief: `Training job ${j.id} (${j.name}) fails every half hour with "No space left on device", but /scratch is less than half full. Find the cause and make sure the job can checkpoint again. Nothing may be deleted.`,
    causes: [{ code: 'quota-exhausted', component: team, facts: [[new RegExp(`${team}\\s+\\d+T\\s+500T\\s+${lim}\\s+${lim}`)], [/No space left on device/, /scratch[^\n]*41%|41%[^\n]*scratch/]] }],
    tickets: [],
    goals: () => [g.check(`${team} has room for more files`, q.used(w) < q.inodes * 0.97), g.check('the job has written a checkpoint since', j.ckpts.some(c => c.t > w.t0)), g.healthy(w, j, { minutes: 30 }), g.onlyOut(w, [])],
    wrong: { causes: [{ code: 'storage-target-failing', component: 'OST0021' }] },
    solve: function* () {
      yield `joblog ${j.id} --tail 20`; yield `ssh ${ns[0]} "df -h"`; yield `storage quota --project ${team}`;
      yield `storage quota set --project ${team} --inodes ${1.5 * lim}`; yield `ticket create --team owner --component ${j.id} --summary "project ${team} reached its file count limit; raised to 3M, please pack small files"`;
      yield 'advance 35m'; yield `ckpt list ${j.id}`;
    },
  };
}

// A driver rollout breaks jobs on the nodes it has reached, and its next wave is half an hour away.
export function driverRollout(seed) {
  const w = new World(seed, { slurm: 12 }), r = w.r, NEW = '575.51.03', OLD = w.driver, all = w.names('slurm'), pickLeaf = l => r.pick(all.filter(n => w.node(n).leaf === l)), cohort = [...w.leaves.map(pickLeaf)], more = r.sample(all.filter(n => !cohort.includes(n)), 3), at = w.t0 - 6 * HOUR, next = w.t0 + 35 * MIN;
  w.driverVersions = [OLD, NEW];
  w.file('site/gpu-driver.yaml', { version: OLD, rollout: 'paused', wave: 0 });
  const c = w.commit(at, 'platform', 'site/gpu-driver.yaml', { version: NEW, rollout: 'active', wave: 1 }, `roll out driver ${NEW}, 3 nodes per wave`);
  const f = w.fault({ nodes: [], from: at, hits: () => true, fail: { after: 9 * MIN, exit: '134:0', out: () => ['RuntimeError: CUDA error: an illegal instruction was encountered', 'CUDA kernel errors might be asynchronously reported at some other API call'] } });
  w.setDriver = (x, n, v) => { n.driver = v; n.fabricmanager = v; f.nodes = all.filter(k => w.node(k).driver === NEW); };
  for (const [i, n] of cohort.entries()) { w.setDriver(w, w.node(n), NEW); w.change(at + i * 6 * MIN, { kind: 'driver', who: 'rollout-bot', text: `${n}: driver ${OLD} -> ${NEW}` }); for (let k = 0; k < 5; k++) { const e = w.t0 - r.int(12, 330) * MIN; w.past({ name: r.pick(['finetune', 'ablation', 'eval-nightly']), team: r.pick(w.teams), nodes: [n], start: e - 9 * MIN, end: e, state: 'FAILED', exit: '134:0', out: ['RuntimeError: CUDA error: an illegal instruction was encountered'] }); } }
  // decoy: a kernel update two days ago on other nodes, one of them in the cohort
  for (const n of [cohort[0], ...r.sample(all.filter(x => !cohort.includes(x)), 3)]) { w.node(n).kernel = '5.15.0-126-generic'; w.change(w.t0 - 46 * HOUR, { kind: 'kernel', who: 'platform', text: `${n}: kernel 5.15.0-126-generic` }); }
  const fails = w.job({ name: 'finetune-vit', team: w.teams[0], nodes: [cohort[1]], start: w.t0 - 3 * MIN });
  let waved = false;
  w.hooks.push((x, t) => { if (!waved && t >= next && w.files['site/gpu-driver.yaml'].rollout === 'active') { waved = true; for (const n of more) { w.setDriver(w, w.node(n), NEW); w.change(t, { kind: 'driver', who: 'rollout-bot', text: `${n}: driver ${OLD} -> ${NEW}` }); } } });
  w.fill({ idle: 3, except: cohort });
  w.alerts.push({ t: w.t0 - 4 * HOUR, text: `job failure rate on partition train 6x its normal level` });
  return {
    w, brief: `Since this morning many jobs on the train partition fail after about ten minutes with "illegal instruction"; job ${fails.id} is the latest to start. Find the cause, stop it from spreading and repair the nodes it has reached. Your role may install drivers from the site mirror (\`ssh NODE sudo site-driver install VERSION\`).`,
    causes: [{ code: 'driver-regression', component: NEW, also: [{ code: 'config-change', component: c.id }], facts: [[new RegExp(`driver ${OLD} -> ${NEW.replace(/\./g, '\\.')}`), /575\.51\.03/], [/illegal instruction/, new RegExp(`(${cohort.join('|')})$`, 'm'), /FAILED/]] }],
    tickets: [],
    goals: () => [g.check('the rollout is stopped', w.files['site/gpu-driver.yaml'].rollout !== 'active' || w.files['site/gpu-driver.yaml'].version === OLD), g.check('no further node got the new driver', !waved), g.check(`every node runs driver ${OLD}`, all.every(n => w.node(n).driver === OLD)), g.onlyOut(w, [])],
    wrong: { causes: [{ code: 'driver-regression', component: '5.15.0-126-generic' }] },
    solve: function* () {
      yield `joblog ${fails.id}`; yield 'sacct -S 6h -s FAILED'; yield 'changes --last 48h'; yield 'gitops cat site/gpu-driver.yaml';
      yield `gitops revert ${c.id}`;
      for (const pair of [cohort.slice(0, 2), cohort.slice(2)]) {
        for (const n of pair) yield `scontrol update NodeName=${n} State=DRAIN Reason="back to driver ${OLD}"`;
        while (pair.some(n => w.runningOn(n).length)) yield 'advance 3m';
        for (const n of pair) { yield `ssh ${n} "sudo site-driver install ${OLD}"`; yield `scontrol update NodeName=${n} State=RESUME`; }
      }
      yield 'advance 20m'; yield 'sacct -S 20m'; yield `ssh ${cohort[0]} "nvidia-smi --query-gpu=driver_version --format=csv"`;
    },
  };
}

