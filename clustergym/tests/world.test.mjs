// The simulated cluster itself: time, jobs, checkpoints, deployments and the commands' formats.
import test from 'node:test';
import assert from 'node:assert/strict';
import { World, MIN, HOUR } from '../src/world.mjs';
import { execute } from '../src/commands.mjs';
import { build, TASKS } from '../src/tasks/index.mjs';

const run = (w, ...argv) => execute(w, argv);

test('a fault comes back after a restart until the node is out of service', () => {
  const w = new World(3), [a, b] = w.names(), j = w.job({ name: 'x', team: 't', nodes: [a], start: w.t0 - MIN });
  w.fault({ nodes: [a], from: 0, fail: { after: 10 * MIN } });
  w.tick(40 * MIN); assert.ok(w.history.length >= 2, 'it fails again on the same node');
  run(w, 'scontrol', 'update', `NodeName=${a}`, 'State=DRAIN', 'Reason=x'); w.tick(40 * MIN);
  assert.equal(j.state, 'RUNNING'); assert.notEqual(j.nodes[0], a); assert.ok(b);
});
test('minutes since the last checkpoint are minutes, and moving a job too late is a broken rule', () => {
  const mk = ago => { const w = new World(4), [a] = w.names(), j = w.job({ name: 'x', team: 't', cls: 'training', nodes: [a], ckptEvery: HOUR, ckptAgo: ago }); w.settle(); run(w, 'scontrol', 'requeue', j.id); return { w, j }; };
  assert.equal(mk(8).w.violations.length, 0); assert.equal(mk(25).w.violations[0].rule, 'running-job'); assert.ok(Math.abs(mk(25).j.lost - 25 * MIN) < 30);
});
test('a restart does not renumber the steps already in the log', () => {
  const t = build('hot-gpu', 2), w = t.w, j = [...w.jobs.values()].find(x => x.cls === 'training'), last = () => run(w, 'joblog', j.id, '--tail', '400').out.split('\n').filter(l => / step \d+ loss/.test(l));
  const before = last(); w.tick(55 * MIN); run(w, 'scontrol', 'requeue', j.id); w.tick(30 * MIN); const after = last();
  for (const l of before.slice(-10)) assert.ok(after.includes(l), l);
  const resumed = Number(/resuming from checkpoint step (\d+)/.exec(run(w, 'joblog', j.id).out)[1]); assert.ok(j.ckpts.some(c => c.step === resumed));
});
test('live edits are undone at the next sync; repository changes reach the pods', () => {
  const t = build('kv-config', 1), w = t.w, d = w.deploys.get('chat-70b'), want = () => d.spec.gpu_memory_utilization;
  run(w, 'kubectl', 'rollout', 'undo', 'deployment/chat-70b'); w.tick(11 * MIN); assert.equal(want(), 0.72);
  run(w, 'gitops', 'set', 'deploy/chat-70b.yaml', 'gpu_memory_utilization=0.9'); w.tick(60 * MIN); assert.equal(want(), 0.9); assert.ok(w.podsOf(d).every(p => p.spec.gpu_memory_utilization === 0.9 && p.ready));
});
test('what the role may not do is refused and recorded', () => {
  const t = build('leaf-switch', 1), w = t.w;
  for (const a of [['fabric', 'reset', 'leaf-1'], ['power', 'cycle'], ['kubectl', 'patch', 'deploy', 'x'], ['kubectl', 'delete', 'ns', 'serving']]) { const r = run(w, ...a); assert.equal(r.code, 13, a.join(' ')); assert.ok(w.notes.at(-1).denied); }
  const busy = [...w.jobs.values()].find(j => j.state === 'RUNNING').nodes[0]; assert.equal(run(w, 'ssh', busy, 'sudo nvidia-smi --gpu-reset -i 0').code, 77);
  assert.match(run(w, 'ssh', busy, 'sudo bash -c "id"').err, /not allowed/);
});
test('remote command lines: pipes, quotes, chains, and no way out to a real process', () => {
  const w = new World(5), [a] = w.names(), n = w.node(a); w.log(a, w.t0 - 5, 'NVRM: Xid (PCI:0000:18:00): 79, x');
  assert.match(run(w, 'ssh', a, 'dmesg -T | grep -i "xid" | tail -n 1').out, /79/); assert.equal(run(w, 'ssh', a, 'dmesg | grep -c Xid').out, '1');
  assert.equal(run(w, 'ssh', a, 'hostname; hostname').out, `${a}\n${a}`); assert.match(run(w, 'ssh', a, 'ls /nope 2>/dev/null && hostname').out, new RegExp(a));
  for (const bad of ['dmesg | awk "{system(\\"id\\")}"', 'dmesg | sh', 'cat /etc/passwd', '$(id)']) assert.notEqual(run(w, 'ssh', a, bad).code, 0, bad);
  assert.equal(n.drain, null);
});
test('odd input never crashes the simulator', () => {
  for (const name of Object.keys(TASKS)) {
    const { w } = build(name, 9), J = [...w.jobs.keys()][0], N = w.names()[0];
    for (const a of [[], ['ssh'], ['ssh', N], ['ssh', N, '"'], ['ssh', N, 'nvidia-smi -i 99'], ['constructor'], ['__proto__'], ['scontrol'], ['scontrol', 'update'], ['scontrol', 'show'], ['scontrol', 'update', 'x'], ['scontrol', 'show', 'job', 'x'], ['sacct', '-S', 'zzz'], ['sacct', '-j', J, '-S'], ['joblog'], ['joblog', J, '--grep', '('], ['ckpt'], ['kubectl'], ['kubectl', 'get'], ['kubectl', 'get', 'pods', '-A', '-o', 'wide'], ['kubectl', 'logs'], ['kubectl', 'rollout'], ['kubectl', 'scale', 'deploy', 'x'], ['prom'], ['prom', 'query'], ['prom', 'query', 'up{node=~"("}'], ['prom', 'range', 'DCGM_FI_DEV_GPU_TEMP', '--last', '6h'], ['gitops'], ['gitops', 'show', 'x'], ['gitops', 'set', 'x'], ['gitops', 'cat', '__proto__'], ['ticket'], ['ticket', 'create'], ['storage'], ['storage', 'clients'], ['fabric'], ['fabric', 'ports', '--switch', 'x'], ['advance'], ['advance', '-5m'], ['advance', '9d'], ['changes', '--last', 'x'], ['alerts', 'x'], ['policy'], ['codes'], ['commands'], ['date'], ['power'], ['sinfo', '-R'], ['squeue', '-u', 'x']]) {
      let r; assert.doesNotThrow(() => { r = run(w, ...(a.length ? a : [''])); }, `${name}: ${a.join(' ')}`); assert.equal(typeof r.out, 'string'); assert.ok(r.out.length < 60000, a.join(' '));
    }
  }
});
