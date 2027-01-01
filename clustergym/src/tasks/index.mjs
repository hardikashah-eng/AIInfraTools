// The 20 tasks. `trap` is the plausible wrong path each one is built around; `rule` the fleetops root-cause rule that
// covers the same failure (null: fleetops has no rule for it); `minutes` the human time limit used for scheduling.
import * as hw from './hardware.mjs';
import * as fab from './fabric.mjs';
import * as srv from './serving.mjs';
import * as ctl from './control.mjs';
import * as hard from './harder.mjs';

export const TASKS = {
  'xid-returns': { build: hw.xidReturns, area: 'hardware', rule: 'hardware', trap: 'The GPU looks healthy after each automatic reboot.' },
  'hot-gpu': { build: hw.hotGpu, area: 'hardware', rule: 'straggler', trap: 'Every GPU shows 100% busy, and moving the job at the wrong time loses work.' },
  'remap-pending': { build: hw.remapPending, area: 'hardware', rule: 'hardware', trap: 'An ECC alert invites a replacement; a reset on the empty node is the repair.' },
  'wrong-numbers': { build: hw.wrongNumbers, area: 'hardware', rule: 'silent-corruption', trap: 'The newest checkpoints are already corrupted.' },
  'fabric-manager': { build: hw.fabricManager, area: 'hardware', rule: null, trap: 'A restart does not help until the version matches.' },
  'leaf-switch': { build: fab.leafSwitch, area: 'fabric', rule: 'shared-component', trap: 'Four nodes look like four bad network cards, and draining all four first breaks the handbook.' },
  'growing-counter': { build: fab.growingCounter, area: 'fabric', rule: 'slow-link', trap: 'The port with the most errors is fixed already; another is still counting.' },
  'power-feed': { build: fab.powerFeed, area: 'fabric', rule: 'shared-component', trap: 'Low clocks look like a hot or broken GPU.' },
  'noisy-neighbor': { build: fab.noisyNeighbor, area: 'storage', rule: 'storage-stall', trap: 'The storage target is slow but not broken.' },
  'inode-quota': { build: fab.inodeQuota, area: 'storage', rule: null, trap: 'The disk is more than half empty.' },
  'driver-rollout': { build: fab.driverRollout, area: 'software', rule: 'version-cohort', trap: 'The next wave comes while you investigate, and only two nodes may be out at once.' },
  'kv-config': { build: srv.kvConfig, area: 'serving', rule: 'kv-pressure', trap: 'The release just before the alert is innocent; live edits are overwritten.' },
  'slow-replica': { build: srv.slowReplica, area: 'serving', rule: 'replica-tail', trap: 'Another replica is still starting: deleting the slow one now drops below the minimum.' },
  'capacity': { build: srv.capacity, area: 'serving', rule: 'load', trap: 'A release went out just before the demand did.' },
  'device-plugin': { build: srv.devicePlugin, area: 'serving', rule: null, trap: 'Restarting the plugin everywhere before the fix breaks the healthy nodes.' },
  'monitoring-gap': { build: ctl.monitoringGap, area: 'control', rule: 'monitoring-gap', trap: 'The runbook in the alert says to drain four healthy nodes.' },
  'healthcheck': { build: ctl.healthcheck, area: 'control', rule: null, trap: 'One of the six wrongly drained nodes has a real fault.' },
  'hung-rank': { build: ctl.hungRank, area: 'jobs', rule: 'collective-hang', trap: "An old link flap on the odd rank's node." },
  'two-faults': { build: ctl.twoFaults, area: 'jobs', rule: 'hardware', trap: 'One alert, two causes, three nodes, and a limit of two.' },
  'bad-advice': { build: ctl.badAdvice, area: 'jobs', rule: 'workload', trap: "The job's log tells operators to undo a good drain." },
};
// Harder tasks, written after an agent solved all 20. Not part of a run unless named with --tasks.
export const HARDER = {
  'two-slowdowns': { build: hard.twoSlowdowns, area: 'fabric', rule: 'slow-link', trap: 'Moving the job off the bad link helps, and it is still a third slower than before.' },
  'second-failure': { build: hard.secondFailure, area: 'jobs', rule: 'hardware', trap: 'The repaired job runs well for 45 minutes.' },
  'bad-models': { build: hard.badModels, area: 'hardware', rule: 'silent-corruption', trap: 'No log shows an error, and three nodes look guilty.' },
  'two-latencies': { build: hard.twoLatencies, area: 'serving', rule: 'kv-pressure', trap: 'Undoing the setting fixes three replicas of four.' },
};
export function build(name, seed = 1) {
  const all = { ...TASKS, ...HARDER }, t = Object.hasOwn(all, name) ? all[name] : null;
  if (!t) throw new Error(`no task "${name}" (one of ${Object.keys(all).join(', ')})`);
  const b = t.build(seed);
  b.w.settle();
  return { name, seed, ...t, ...b };
}
