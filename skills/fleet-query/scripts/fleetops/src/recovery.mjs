// Serving groups their controllers have stopped recovering: LeaderWorkerSet's restart budget and unschedulable
// groups, and NVIDIA Dynamo's crash-looping graphs and components.
//
// Two controllers that run multi-node inference now give up on purpose, and say so in a status condition:
//   - LeaderWorkerSet v1.0.0 adds spec.leaderWorkerTemplate.maxGroupRestarts. When a replica group exhausts it, LWS
//     terminates the group, keeps the terminal Pod objects, stops recreating the group and reports Degraded=True with
//     reason ReplicaRestartBudgetExceeded. Nothing comes back until someone sets leaderworkerset.sigs.k8s.io/recover=true
//     on the retained leader Pod (which resets that replica's budget). restartBackoff (default baseSeconds 10,
//     capSeconds 300) spaces the recreations before that. When LWS skips recreating a group because a pod cannot be
//     scheduled, the Progressing condition reports reason GroupUnschedulable and a GroupUnschedulable warning event is
//     recorded;
//   - NVIDIA Dynamo v1.8.0 (17 December 2026) reports a DynamoGraphDeployment as failed with reason
//     component_crash_looping when a component crash-loops (before, it stayed pending), naming the Pod, container and
//     exit code; a DynamoComponentDeployment sets Available=False with reason ContainerCrashLooping.
// A group in one of these states holds no traffic and, for LWS, will not come back by itself: its GPUs are capacity the
// fleet pays for and does not serve. This reads kubectl JSON (or YAML) of LeaderWorkerSets, their pods and events, and
// Dynamo's graph and component deployments, and reports each stuck group worst first with the GPUs it leaves idle and
// one action, the recover annotation command per retained leader pod included. Read-only: it never annotates.
import { createRequire } from 'node:module';
import { parseYaml } from '../../inference-ops/src/cli.mjs';

const REG = createRequire(import.meta.url)('../../inference-sizer/src/accelerators.js');
export const SOURCES = {
  lws: 'https://github.com/kubernetes-sigs/lws/releases/tag/v1.0.0',
  dynamo: 'https://docs.nvidia.com/dynamo/latest/reference/releases/v1-8-0',
};
export const LWS = { group: 'leaderworkerset.x-k8s.io', name: 'leaderworkerset.sigs.k8s.io/name', groupIndex: 'leaderworkerset.sigs.k8s.io/group-index',
  workerIndex: 'leaderworkerset.sigs.k8s.io/worker-index', recover: 'leaderworkerset.sigs.k8s.io/recover' };
export const DYNAMO = { group: 'nvidia.com', graph: 'DynamoGraphDeployment', component: 'DynamoComponentDeployment' };
export const REASONS = { budget: 'ReplicaRestartBudgetExceeded', unschedulable: 'GroupUnschedulable', graph: 'component_crash_looping', component: 'ContainerCrashLooping' };
export const BACKOFF_DEFAULT = { baseSeconds: 10, capSeconds: 300 };
// every vendor's device plugin resource the accelerator registry knows, and Dynamo's own `gpu` resource key
export const ACCEL = new Set(Object.values(REG.VENDORS).map(v => v.k8sResource).filter(Boolean));
const RANK = { critical: 0, high: 1, warning: 2, note: 3 };
const record = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const sentence = t => (/[.!?]$/.test(t.trim()) ? t.trim() : `${t.trim()}.`);
const KINDS = new Set(['LeaderWorkerSet', 'Pod', 'Event', DYNAMO.graph, DYNAMO.component]);

// ---- inputs --------------------------------------------------------------------------------------------------------
// one or more JSON documents (a List, an object, an array), JSON lines, or YAML documents → the objects this reads
export function objects(input) {
  const docs = [];
  const add = o => { if (Array.isArray(o)) o.forEach(add); else if (record(o) && Array.isArray(o.items) && !o.spec) o.items.forEach(add); else if (record(o)) docs.push(o); };
  if (typeof input !== 'string') add(input);
  else {
    const t = input.trim();
    if (!t) return docs;
    if (t[0] === '{' || t[0] === '[') {
      try { add(JSON.parse(t)); } catch {
        for (const [i, l] of t.split(/\r?\n/).entries()) {
          if (!l.trim()) continue;
          try { add(JSON.parse(l)); } catch { throw new Error(`line ${i + 1}: not JSON (give kubectl get … -o json, JSON lines, or -o yaml)`); }
        }
      }
    } else for (const d of t.split(/^---\s*$/m)) if (d.trim()) add(parseYaml(d));
  }
  return docs.filter(d => KINDS.has(d.kind));
}

// ---- small readers -------------------------------------------------------------------------------------------------
const meta = o => (record(o.metadata) ? o.metadata : {});
const ref = o => `${meta(o).namespace ? meta(o).namespace + '/' : ''}${meta(o).name || '?'}`;
const conditions = o => (record(o.status) && Array.isArray(o.status.conditions) ? o.status.conditions.filter(record) : []);
const cond = (o, type) => conditions(o).find(c => c.type === type) || null;
const int = v => { const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN; return Number.isInteger(n) && n >= 0 ? n : null; };
// accelerators a pod template asks for: per container the larger of limit and request, over every vendor resource
export function accelOf(podSpec) {
  let n = 0, resource = null;
  for (const c of (record(podSpec) && Array.isArray(podSpec.containers) ? podSpec.containers : []).filter(record)) {
    const r = record(c.resources) ? c.resources : {}, lim = record(r.limits) ? r.limits : {}, req = record(r.requests) ? r.requests : {};
    for (const k of new Set([...Object.keys(lim), ...Object.keys(req)].filter(x => ACCEL.has(x)))) {
      n += Math.max(int(lim[k]) ?? 0, int(req[k]) ?? 0); resource = resource || k;
    }
  }
  return { n, resource };
}
const templateSpec = t => (record(t) && record(t.spec) ? t.spec : null);

// ---- LeaderWorkerSet -------------------------------------------------------------------------------------------------
function lwsRow(o) {
  const spec = record(o.spec) ? o.spec : {}, t = record(spec.leaderWorkerTemplate) ? spec.leaderWorkerTemplate : {}, status = record(o.status) ? o.status : {};
  const size = int(t.size) ?? 1, replicas = int(spec.replicas) ?? 1;
  const worker = accelOf(templateSpec(t.workerTemplate)), leader = t.leaderTemplate ? accelOf(templateSpec(t.leaderTemplate)) : worker;
  const perGroup = leader.n + Math.max(0, size - 1) * worker.n;
  const ready = int(status.readyReplicas);
  const backoff = record(t.restartBackoff) ? { baseSeconds: int(t.restartBackoff.baseSeconds) ?? BACKOFF_DEFAULT.baseSeconds, capSeconds: int(t.restartBackoff.capSeconds) ?? BACKOFF_DEFAULT.capSeconds } : null;
  return { kind: 'LeaderWorkerSet', ref: ref(o), namespace: meta(o).namespace || null, name: meta(o).name || null, replicas, ready, size, gpusPerGroup: perGroup,
    resource: leader.resource || worker.resource, maxGroupRestarts: int(t.maxGroupRestarts), restartBackoff: backoff, restartPolicy: t.restartPolicy || null,
    podTerminationPolicy: spec.podTerminationPolicy || null };
}

// the pods of one LeaderWorkerSet, by group: leaders (worker-index 0) that are terminal are the ones a recover annotation goes on
function groupsOf(lws, pods) {
  const mine = pods.filter(p => (meta(p).namespace || null) === lws.namespace && (meta(p).labels || {})[LWS.name] === lws.name);
  const groups = new Map();
  for (const p of mine) {
    const l = meta(p).labels || {}, g = l[LWS.groupIndex] ?? '?';
    if (!groups.has(g)) groups.set(g, { group: g, leader: null, pods: 0, terminal: 0, recovering: false });
    const x = groups.get(g);
    x.pods++;
    const phase = (p.status || {}).phase, terminal = phase === 'Failed' || phase === 'Succeeded';
    if (terminal) x.terminal++;
    if (String(l[LWS.workerIndex]) === '0' || (l[LWS.workerIndex] === undefined && !x.leader)) {
      x.leader = { name: meta(p).name, phase: phase || null, terminal };
      if (String((meta(p).annotations || {})[LWS.recover]) === 'true') x.recovering = true;
    }
  }
  return [...groups.values()].sort((a, b) => Number(a.group) - Number(b.group) || String(a.group).localeCompare(String(b.group)));
}

// ---- Dynamo --------------------------------------------------------------------------------------------------------
// the graph's state: status.state (or phase), and the reason wherever v1.8 puts it (status.reason, a condition, the
// message); the release notes give the values, not the field path, so every place is read
const dynState = o => { const v = record(o.status) ? (o.status.state ?? o.status.phase) : null; return v === null || v === undefined || v === '' ? null : String(v).toLowerCase(); };
const mentions = (o, reason) => {
  const s = record(o.status) ? o.status : {};
  return [s.reason, s.message, ...conditions(o).flatMap(c => [c.reason, c.message])].some(v => typeof v === 'string' && v.includes(reason));
};
const reasonText = (o, reason) => {
  const s = record(o.status) ? o.status : {};
  const c = conditions(o).find(x => [x.reason, x.message].some(v => typeof v === 'string' && v.includes(reason)));
  return (c && (c.message || c.reason)) || (typeof s.message === 'string' && s.message) || (typeof s.reason === 'string' && s.reason) || null;
};
// Dynamo resources: limits/requests gpu (Dynamo's own key) or a device plugin resource, times replicas
function dynGpus(spec) {
  if (!record(spec)) return null;
  const r = record(spec.resources) ? spec.resources : {}, lim = record(r.limits) ? r.limits : {}, req = record(r.requests) ? r.requests : {};
  let n = Math.max(int(lim.gpu) ?? 0, int(req.gpu) ?? 0);
  for (const k of new Set([...Object.keys(lim), ...Object.keys(req)].filter(x => ACCEL.has(x)))) n = Math.max(n, int(lim[k]) ?? 0, int(req[k]) ?? 0);
  if (!n && record(spec.extraPodSpec)) n = accelOf(spec.extraPodSpec).n;
  if (!n && record(spec.extraPodSpec) && record(spec.extraPodSpec.mainContainer)) n = accelOf({ containers: [spec.extraPodSpec.mainContainer] }).n;
  return n * (int(spec.replicas) ?? 1);
}
function graphGpus(o) {
  const services = record(o.spec) && record(o.spec.services) ? o.spec.services : {};
  const per = Object.entries(services).filter(([, s]) => record(s)).map(([name, s]) => ({ name, gpus: dynGpus(s) }));
  return { total: per.reduce((a, s) => a + (s.gpus || 0), 0), services: per };
}

// ---- the report -----------------------------------------------------------------------------------------------------
export function recovery(objs) {
  const lwss = objs.filter(o => o.kind === 'LeaderWorkerSet' && String(o.apiVersion || LWS.group).startsWith(LWS.group));
  const pods = objs.filter(o => o.kind === 'Pod');
  const events = objs.filter(o => o.kind === 'Event' && o.reason === REASONS.unschedulable && record(o.involvedObject) && o.involvedObject.kind === 'LeaderWorkerSet');
  const graphs = objs.filter(o => o.kind === DYNAMO.graph), comps = objs.filter(o => o.kind === DYNAMO.component);
  const findings = [], sets = [];
  const add = (severity, id, x, message, action, source, extra = {}) => findings.push({ severity, id, object: x.ref, kind: x.kind, gpus: x.idleGpus ?? null, message, action, source, ...extra });

  for (const o of lwss) {
    const x = lwsRow(o), groups = groupsOf(x, pods);
    const down = x.ready === null ? null : Math.max(0, x.replicas - x.ready);
    const deg = cond(o, 'Degraded'), prog = cond(o, 'Progressing');
    const exhausted = deg && deg.status === 'True' && deg.reason === REASONS.budget;
    const unsched = prog && prog.reason === REASONS.unschedulable;
    const evs = events.filter(e => e.involvedObject.name === x.name && (e.involvedObject.namespace || e.metadata?.namespace || null) === x.namespace);
    x.idleGpus = down === null ? null : down * x.gpusPerGroup;
    const status = exhausted ? 'budget-exhausted' : unsched ? 'unschedulable' : down ? 'degraded' : x.ready === null ? 'unknown' : 'ok';
    const terminalLeaders = groups.filter(g => g.leader && g.leader.terminal);
    sets.push({ ...x, status, down, groups: groups.length ? groups : null, unschedulableEvents: evs.length });
    const ns = x.namespace || 'default';
    if (exhausted) {
      const cmds = terminalLeaders.filter(g => !g.recovering).map(g => `kubectl annotate pod -n ${ns} ${g.leader.name} ${LWS.recover}=true`);
      add('critical', 'restart-budget-exhausted', x,
        `Degraded=True, ${REASONS.budget}: a replica group used up maxGroupRestarts${x.maxGroupRestarts !== null ? ` (${x.maxGroupRestarts})` : ''}, so LWS terminated it and stopped recreating it. ${down === null ? 'The status gives no readyReplicas' : `${down} of ${x.replicas} group(s) are not ready`}${x.idleGpus ? `: ${x.idleGpus} GPU(s) (${x.gpusPerGroup} per group of ${x.size} pod(s)) serve nothing` : ''}, and nothing changes until someone acts.${deg.message ? ` Condition: ${sentence(deg.message)}` : ''}`,
        `Find why the group kept failing (kubectl logs of the retained ${terminalLeaders.length ? `leader pod${terminalLeaders.length > 1 ? 's' : ''} ${terminalLeaders.map(g => g.leader.name).join(', ')}` : 'leader pod'}, its events, the node's GPU health), fix it, then set ${LWS.recover}=true on the retained leader pod to reset that replica's budget: ${cmds.length ? cmds.join('; ') : `kubectl annotate pod -n ${ns} <leader> ${LWS.recover}=true`}.`,
        SOURCES.lws, { leaderWorkerSet: x.ref, terminalLeaders: terminalLeaders.map(g => g.leader.name), recovering: groups.filter(g => g.recovering).map(g => g.leader?.name).filter(Boolean) });
      if (groups.some(g => g.recovering)) add('note', 'recover-pending', x, `${groups.filter(g => g.recovering).length} retained leader pod(s) already carry ${LWS.recover}=true, but the set is still Degraded.`, 'Give LWS a moment; if it stays Degraded, check the controller\'s logs and that the cause is fixed, or the budget will run out again.', SOURCES.lws, { leaderWorkerSet: x.ref });
    }
    if (unsched) {
      const need = x.gpusPerGroup ? `${x.gpusPerGroup} ${x.resource} per group, on ${x.size} pod(s) that must all schedule` : `${x.size} pod(s) per group that must all schedule`;
      add('high', 'group-unschedulable', x,
        `Progressing reports ${REASONS.unschedulable}: LWS skipped recreating a group because a pod cannot be scheduled${prog.message ? ` (${prog.message})` : ''}${evs.length ? `; ${evs.length} ${REASONS.unschedulable} warning event(s)` : ''}. ${down ? `${down} group(s) down${x.idleGpus ? `, ${x.idleGpus} GPU(s) of the set's ${x.replicas * x.gpusPerGroup} not serving` : ''}.` : ''}`.trim(),
        `Free or add capacity for ${need} (fleetops dra or kubectl describe nodes; a cordon, a device taint or a quarantined GPU removes it), or lower replicas until it fits. LWS recreates the group once its pods can schedule.`,
        SOURCES.lws, { leaderWorkerSet: x.ref, events: evs.length });
    } else if (evs.length && !exhausted) add('warning', 'unschedulable-events', x, `${evs.length} ${REASONS.unschedulable} warning event(s): LWS skipped recreating a group because a pod could not be scheduled, though Progressing no longer says so.`,
      'Check that every group is ready now; if one is not, free capacity for it.', SOURCES.lws, { leaderWorkerSet: x.ref, events: evs.length });
    if (!exhausted && !unsched && down) add('warning', 'groups-not-ready', x, `${down} of ${x.replicas} group(s) are not ready${x.idleGpus ? ` (${x.idleGpus} GPU(s))` : ''}${x.maxGroupRestarts !== null ? `; maxGroupRestarts ${x.maxGroupRestarts} caps how often LWS recreates each one before it gives up` : ''}.`,
      'Watch whether they settle; read the leader pod\'s logs if they do not.', SOURCES.lws, { leaderWorkerSet: x.ref });
  }

  const dyn = [];
  for (const o of graphs) {
    const g = graphGpus(o), state = dynState(o), crash = mentions(o, REASONS.graph);
    const x = { kind: DYNAMO.graph, ref: ref(o), namespace: meta(o).namespace || null, name: meta(o).name || null, state, gpus: g.total, services: g.services, idleGpus: state === 'failed' ? g.total : null };
    dyn.push({ ...x, status: state === 'failed' ? (crash ? 'crash-looping' : 'failed') : state || 'unknown' });
    if (state === 'failed' && crash) add('critical', 'graph-crash-looping', x,
      `The graph is failed with reason ${REASONS.graph}: a component crash-loops.${reasonText(o, REASONS.graph) ? ` ${sentence(reasonText(o, REASONS.graph))}` : ''}${g.total ? ` Its spec asks for ${g.total} GPU(s) across ${g.services.length} service(s).` : ''}`,
      'The reason names the Pod, container and exit code: read that container\'s logs (kubectl logs --previous) and fix the cause. Since Dynamo v1.8.0 a crash-looping graph is failed, not pending: Argo CD or CI waits that expected pending see it now.',
      SOURCES.dynamo, { graph: x.ref });
    else if (state === 'failed') add('high', 'graph-failed', x, `The graph is failed${reasonText(o, '') ? `: ${reasonText(o, '')}` : ''}.`, 'Read the status conditions and the operator\'s events for the cause.', SOURCES.dynamo, { graph: x.ref });
  }
  const owners = new Map();
  for (const o of comps) {
    const a = cond(o, 'Available'), spec = record(o.spec) ? o.spec : {};
    const owner = (Array.isArray(meta(o).ownerReferences) ? meta(o).ownerReferences : []).find(r => record(r) && r.kind === DYNAMO.graph);
    if (owner) owners.set(ref(o), `${meta(o).namespace || null}/${owner.name}`);
    const crash = a && a.status === 'False' && a.reason === REASONS.component;
    const gpus = dynGpus(spec);
    const x = { kind: DYNAMO.component, ref: ref(o), namespace: meta(o).namespace || null, name: meta(o).name || null, state: a ? `Available=${a.status}` : null, gpus, idleGpus: crash ? gpus : null };
    dyn.push({ ...x, graph: owner ? owner.name : null, status: crash ? 'crash-looping' : a && a.status === 'True' ? 'available' : 'unknown' });
    if (crash) add('high', 'component-crash-looping', x, `Available=False with reason ${REASONS.component}${a.message ? `: ${a.message}` : ''}.${gpus ? ` ${gpus} GPU(s) by its spec.` : ''}`,
      `Read the crash-looping container's logs (kubectl logs --previous) and fix the cause${owner ? `; its graph ${owner.name} reports failed with ${REASONS.graph} too` : ''}.`, SOURCES.dynamo, { component: x.ref });
  }

  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity] || (b.gpus || 0) - (a.gpus || 0) || a.object.localeCompare(b.object));
  const stuckSets = sets.filter(s => ['budget-exhausted', 'unschedulable'].includes(s.status));
  // a component of a failed graph is already counted with its graph
  const failedGraphs = new Set(dyn.filter(d => d.kind === DYNAMO.graph && (d.status === 'crash-looping' || d.status === 'failed')).map(d => `${d.namespace}/${d.name}`));
  const counted = f => f.id !== 'component-crash-looping' || !failedGraphs.has(owners.get(f.object));
  const idle = findings.filter(f => ['restart-budget-exhausted', 'group-unschedulable', 'graph-crash-looping', 'graph-failed', 'component-crash-looping'].includes(f.id) && counted(f))
    .reduce((n, f) => n + (f.gpus || 0), 0);
  return {
    checks: { leaderWorkerSets: lwss.length, pods: pods.length, events: events.length, graphs: graphs.length, components: comps.length },
    totals: { stuck: stuckSets.length + dyn.filter(d => d.status === 'crash-looping' || d.status === 'failed').length, budgetExhausted: sets.filter(s => s.status === 'budget-exhausted').length,
      unschedulable: sets.filter(s => s.status === 'unschedulable').length, crashLooping: dyn.filter(d => d.status === 'crash-looping').length, idleGpus: idle,
      withRestartBudget: sets.filter(s => s.maxGroupRestarts !== null).length },
    sets: sets.sort((a, b) => ['budget-exhausted', 'unschedulable', 'degraded', 'unknown', 'ok'].indexOf(a.status) - ['budget-exhausted', 'unschedulable', 'degraded', 'unknown', 'ok'].indexOf(b.status) || a.ref.localeCompare(b.ref)),
    dynamo: dyn.sort((a, b) => ['crash-looping', 'failed'].indexOf(b.status) - ['crash-looping', 'failed'].indexOf(a.status) || a.ref.localeCompare(b.ref)),
    findings,
  };
}
