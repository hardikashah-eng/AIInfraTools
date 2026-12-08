// Disaggregated prefill/decode (P/D) serving health from LeaderWorkerSet's DisaggregatedSet objects
// (disaggregatedset.x-k8s.io/v1, LWS ≥ 1.1.0; the shape llm-d's P/D guide deploys).
//
// Why: every request on a P/D path needs both roles, a prefill replica to build the KV cache and a decode replica it
// hands the cache to. Kubernetes shows each role's LeaderWorkerSet as healthy on its own; nothing says "decode is down
// to 1 of 4, so 6 prefill GPUs are stranded", or "prefill rolled to the new revision and decode did not, so KV
// hand-offs cross engine versions", or that the two roles were started with block sizes, connectors or models that
// cannot pair. This reads the set's spec (roles, slices, templates, vLLM args) and status (roleStatuses, conditions,
// canary, revisions) and says so, worst first, with one action each. It changes nothing.
//
// Status semantics are the v1 reference's (lws.sigs.k8s.io/docs/reference/disaggregatedset.v1): availableReplicas
// counts Ready replicas in a revision and slice where every role has a Ready replica ("a Ready Prefill cannot serve
// without a Ready Decode of the same revision and slice"), so ready − available are replicas up but unpaired;
// desiredReplicas and minAvailableReplicas are totals across slices, unset while a scaler target is unknown; Available
// is False during a successful partial canary hold, so it is not read as an outage then.
import { parseYaml } from '../../../inference-ops/src/cli.mjs';
import { words, fromArgs } from '../../../inference-ops/src/drift.mjs';

export const KIND = 'DisaggregatedSet', GROUP = 'disaggregatedset.x-k8s.io';
// a role whose updated share differs from another's by this much, mid-rollout, is a mixed-revision finding
export const MIXED_SHARE = 0.1;
const RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const ACCEL = /^(nvidia\.com\/gpu|amd\.com\/gpu|google\.com\/tpu)$/;

// One JSON document (a List, an array, a single object), JSON lines, or YAML (one or several documents, a
// `kubectl get -o yaml` List), as kubectl writes them. Only DisaggregatedSets are kept; pods and the rest are ignored.
export function disaggObjects(input) {
  const docs = [];
  const add = o => { if (Array.isArray(o)) o.forEach(add); else if (o && Array.isArray(o.items) && !o.spec) o.items.forEach(add); else if (o && typeof o === 'object') docs.push(o); };
  if (typeof input !== 'string') add(input);
  else {
    const t = input.trim();
    if (t[0] === '{' || t[0] === '[') {
      try { add(JSON.parse(t)); } catch { for (const l of t.split(/\r?\n/)) if (l.trim()) add(JSON.parse(l)); }
    } else for (const d of t.split(/^---\s*$/m)) if (d.trim()) add(parseYaml(d));
  }
  return docs.filter(d => d.kind === KIND && String(d.apiVersion || GROUP).startsWith(GROUP));
}

// the serving container of a pod template: the one named modelserver, else the one running vLLM, else the first
const engineOf = spec => {
  const cs = (spec && spec.containers) || [];
  return cs.find(c => c.name === 'modelserver') || cs.find(c => /vllm/i.test(`${c.image || ''} ${[].concat(c.command || [], c.args || []).join(' ')}`)) || cs[0] || null;
};
// accelerators a pod template asks for: its containers' limits (or requests), and the vendor resource
function accelOf(spec) {
  let n = 0, resource;
  for (const c of (spec && spec.containers) || []) {
    const r = c.resources || {};
    for (const src of [r.limits || {}, r.requests || {}]) for (const k of Object.keys(src)) if (ACCEL.test(k)) resource = resource || k;
    for (const k of new Set([...Object.keys(r.limits || {}), ...Object.keys(r.requests || {})].filter(x => ACCEL.test(x)))) n += Math.max(+((r.limits || {})[k] || 0), +((r.requests || {})[k] || 0));
  }
  return { n, resource };
}
const argvOf = c => [].concat(c.command || [], c.args || []).flatMap(w => (/\s/.test(String(w).trim()) && String(w).trim().startsWith('--') ? words(w) : [String(w)]));
function engineSettings(c) {
  if (!c) return {};
  const s = fromArgs(argvOf(c), c.image || null);
  let kv = s.kv_transfer_config;
  if (typeof kv === 'string') { try { kv = JSON.parse(kv); } catch { kv = null; } }
  const out = { model: s.model, image: c.image, tp: s.tensor_parallel_size, blockSize: s.block_size, kvConnector: kv && kv.kv_connector, kvRole: kv && kv.kv_role, kvConfig: s.kv_transfer_config != null };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  return out;
}

// One role from spec.roles[]: replicas per slice, pods per replica, accelerators per replica, engine settings.
function roleSpec(r, slices) {
  const s = r.spec || {}, lwt = s.leaderWorkerTemplate || {}, size = +(lwt.size ?? 1) || 1;
  const wt = (lwt.workerTemplate || {}).spec, lt = (lwt.leaderTemplate || {}).spec || wt;
  const w = accelOf(wt), l = accelOf(lt);
  // the engine's arguments: the leader's when it runs vLLM (multi-host roles start it there), else the worker's
  const le = engineOf(lt), eng = le && /vllm/i.test(JSON.stringify(le)) ? le : engineOf(wt) || le;
  return { name: r.name, replicasPerSlice: +(s.replicas ?? 1), size, gpusPerPod: w.n || l.n, gpusPerReplica: l.n + (size - 1) * w.n, resource: w.resource || l.resource,
    specDesired: +(s.replicas ?? 1) * slices, engine: engineSettings(eng) };
}

// roleStatuses fields → the report's names
const STATUS = { replicas: 'replicas', readyReplicas: 'ready', availableReplicas: 'available', updatedReplicas: 'updated', minAvailableReplicas: 'min' };
const cond = (st, type) => ((st && st.conditions) || []).find(c => c.type === type);
const pct = x => `${Math.round(100 * x)}%`;
const kvExpected = name => (/prefill/i.test(name) ? ['kv_producer', 'kv_both'] : /decode/i.test(name) ? ['kv_consumer', 'kv_both'] : null);

// The report for one set: its roles with spec and status side by side, and findings worst first.
export function setReport(ds) {
  const md = ds.metadata || {}, sp = ds.spec || {}, st = ds.status, id = `${md.namespace ? md.namespace + '/' : ''}${md.name}`;
  const slices = +(sp.slices ?? 1);
  const statusBy = new Map(((st && st.roleStatuses) || []).map(x => [x.name, x]));
  const roles = (sp.roles || []).map(r => {
    const x = roleSpec(r, slices), rs = statusBy.get(r.name);
    x.desired = rs && rs.desiredReplicas != null ? rs.desiredReplicas : x.specDesired;
    if (rs) for (const [k, to] of Object.entries(STATUS)) if (rs[k] != null) x[to] = rs[k];
    if (rs) { x.ready = x.ready ?? 0; x.available = x.available ?? 0; }
    x.hasStatus = !!rs;
    return x;
  });
  const F = [], add = (severity, fid, message, action, extra = {}) => F.push(Object.assign({ severity, id: fid, set: id }, extra, { message, action }));
  const known = roles.filter(r => r.hasStatus && r.desired > 0), down = new Set(), short = new Set();
  let stranded = 0;
  const canary = st && st.canary;
  if (!st || !(st.roleStatuses || []).length) add('info', 'no-status', `${id} has no role status yet: the controller has not reconciled it, or this is a manifest, not \`kubectl get\` output`, 'Read it from the cluster: kubectl get disaggregatedsets -A -o json');

  // a role with nothing available: the P/D path serves nothing
  const zero = known.filter(r => r.available === 0);
  if (zero.length) {
    const cause = zero.filter(r => r.ready === 0), up = known.filter(r => r.ready > 0);
    const gpus = up.reduce((s, r) => s + r.ready * r.gpusPerReplica, 0);
    stranded += gpus;
    zero.forEach(r => down.add(r.name));
    const why = cause.length ? `${cause.map(r => `${r.name} has 0 of ${r.desired} ready`).join('; ')}` : `every role has ready replicas, but none in a revision and slice where all roles do`;
    add('critical', 'role-down', `${id}: ${zero.map(r => r.name).join(', ')} at 0 available, so the P/D path serves nothing (every request needs every role): ${why}${up.length ? `; ${up.map(r => `${r.ready} ready ${r.name}`).join(', ')} wait unpaired (${gpus} GPU(s))` : ''}`,
      cause.length ? `Restore ${cause.map(r => r.name).join(', ')} first (kubectl describe the role's LeaderWorkerSet and pods: pending GPUs, image pull, crash loop); shift traffic to an aggregated pool until it is back` : 'Finish or roll back the rollout so every role has a Ready replica in the same revision and slice',
      { roles: zero.map(r => r.name), strandedGpus: gpus });
  }
  // below the availability floor the controller is judged against
  for (const r of known.filter(r => !down.has(r.name) && r.min != null && r.available < r.min)) {
    short.add(r.name);
    const unpaired = r.ready != null && r.ready >= r.min;
    add('high', 'below-minimum', `${id} ${r.name}: ${r.available} available, below its floor of ${r.min} (desired ${r.desired})${r.ready > r.available ? `; ${r.ready} are ready, ${r.ready - r.available} of them with no ready partner role in their revision and slice` : ''}`,
      unpaired ? `${r.name} is up but unpaired: restore the other role in the same slices; hold rollouts of this set until then` : `Find why ${r.name} replicas are not Ready (pending GPUs, image pull, crash loop, readiness probe: kubectl${md.namespace ? ` -n ${md.namespace}` : ''} get pods and events); hold rollouts of this set until it is back to ${r.min}`, { role: r.name });
  }
  const mra = cond(st, 'MinimumReplicasAvailable');
  if (mra && mra.status === 'False' && !short.size && !down.size) add('high', 'below-minimum', `${id}: MinimumReplicasAvailable is False (${mra.reason}${mra.message ? `: ${mra.message}` : ''})`, 'Find the role below its floor (kubectl get disaggregatedset -o yaml, roleStatuses) and why its replicas are not Ready; hold rollouts until it recovers');

  // the ratio between the roles: what the scarcest role can feed, and what is up but has nothing to pair with
  if (!down.size && known.length >= 2) {
    // the scarce role: the least available against desired; on a tie (the controller counts an unpaired replica as
    // not available, so both roles drop together), the one with the fewest ready
    const units = known.map(r => r.available / r.desired), s = Math.min(...units);
    const scarce = known.filter((r, i) => units[i] === s).reduce((a, b) => ((b.ready ?? b.available) / b.desired < (a.ready ?? a.available) / a.desired ? b : a));
    const per = known.map(r => {
      const unpaired = Math.max(0, (r.ready ?? r.available) - r.available);
      const excess = r === scarce ? 0 : Math.max(0, Math.floor(r.available - s * r.desired + 1e-9));
      return { role: r.name, unpaired, excess, replicas: unpaired + excess, gpus: (unpaired + excess) * r.gpusPerReplica };
    }).filter(x => x.replicas >= 1);
    if (per.length) {
      const gpus = per.reduce((a, x) => a + x.gpus, 0);
      stranded += gpus;
      const why = x => [x.excess ? `${x.excess} beyond what ${scarce.name} can feed` : '', x.unpaired ? `${x.unpaired} ready with no ready partner in their revision and slice` : ''].filter(Boolean).join(', ');
      const parts = per.map(x => `${x.replicas} ${x.role} replica(s), ${x.gpus} GPU(s) (${why(x)})`);
      add('high', 'pd-imbalance', `${id}: ${scarce.name} has ${scarce.available} of ${scarce.desired} available; at the desired ${known.map(r => r.desired).join(':')} ${known.map(r => r.name).join(':')} ratio, stranded: ${parts.join('; ')}`,
        `Bring ${scarce.name} back to ${scarce.desired}${per.some(x => x.excess) ? `, or scale ${per.filter(x => x.excess).map(x => x.role).join(', ')} down to the ratio and free ${gpus} GPU(s)` : ''}`, { role: scarce.name, strandedGpus: gpus, stranded: per });
    }
  }
  for (const r of known.filter(r => !down.has(r.name) && !short.has(r.name) && r.available < r.desired)) {
    add('medium', 'degraded', `${id} ${r.name}: ${r.available} of ${r.desired} available${r.ready != null && r.ready > r.available ? ` (${r.ready} ready)` : ''}`, `Check ${r.name}'s pods for why ${r.desired - r.available} replica(s) are not serving (pending GPUs, readiness probe, a partner role missing in their slice)`, { role: r.name });
  }

  // rollouts: roles at different updated shares mean prefill and decode run different engine revisions
  const rolling = st && st.targetRevision && (known.some(r => r.updated != null && r.replicas != null && r.updated < r.replicas) || +(st.updatingSlices || 0) > 0);
  if (rolling) {
    const sh = roles.filter(r => r.replicas > 0 && r.updated != null).map(r => ({ role: r.name, share: r.updated / r.replicas }));
    if (sh.length >= 2) {
      const hi = sh.reduce((a, b) => (b.share > a.share ? b : a)), lo = sh.reduce((a, b) => (b.share < a.share ? b : a));
      if (hi.share - lo.share >= MIXED_SHARE - 1e-9) {
        const cross = hi.share * (1 - lo.share) + (1 - hi.share) * lo.share;
        add('high', 'mixed-revision', `${id}: mid-rollout to ${st.targetRevision}, ${sh.map(x => `${x.role} ${pct(x.share)}`).join(', ')} updated; if the router pairs prefill and decode pods without regard to revision, about ${pct(cross)} of KV hand-offs cross engine versions`,
          'Roll the roles together (one revision per slice, canary by Slices) or pause the rollout until the lagging role catches up; check the new engine pairs with the old (block size, connector, KV layout)', { updated: sh, crossShare: +cross.toFixed(3) });
      }
    }
  }
  const prog = cond(st, 'Progressing');
  const stalledReason = prog && prog.status === 'False' && (rolling || /deadline|fail|stall|error|timeout|block/i.test(`${prog.reason} ${prog.message || ''}`));
  if (stalledReason) add('medium', 'rollout-stalled', `${id}: Progressing is False (${prog.reason}${prog.message ? `: ${prog.message}` : ''})${rolling ? ' with the rollout unfinished' : ''}`, 'Read the controller\'s events for the set (kubectl describe disaggregatedset) and the new revision\'s pods; fix or roll back the template');
  if (md.generation != null && st && st.observedGeneration != null && st.observedGeneration < md.generation) add('medium', 'rollout-stalled', `${id}: the controller has seen generation ${st.observedGeneration}, the spec is at ${md.generation}: the status describes an older spec`, 'Check the LeaderWorkerSet controller is running (kubectl -n lws-system get pods) and its logs for this set');
  if (canary) {
    const base = (canary.baselineRevisions || []).join(', ') || 'not yet recorded';
    add(canary.settled ? 'info' : 'medium', 'canary', `${id}: canary at ${canary.percent}% by ${canary.dimension}, ${canary.settled ? 'settled (held; replicas ready, not a health verdict)' : 'not settled'}: ${canary.targetRevision} against baseline ${base}`,
      canary.settled ? 'Compare the canary\'s latency and errors with the baseline before raising the percentage (fleetops shadow compare)' : 'Wait for the controller to report CanaryHeld before judging the canary; if it does not settle, check the new revision\'s pods', { percent: canary.percent, dimension: canary.dimension, settled: !!canary.settled });
  }
  const av = cond(st, 'Available');
  if (av && av.status === 'False' && !canary) add('high', 'available-false', `${id}: Available is False (${av.reason}${av.message ? `: ${av.message}` : ''})`, 'The rollout is incomplete or a desired group is not Ready: see the role findings, or kubectl describe the set');

  // spec consistency between the roles that run an engine
  const eng = roles.filter(r => r.engine.model || r.engine.kvConfig);
  if (eng.length >= 2) {
    const distinct = (f, k = f) => [...new Set(eng.map(r => k(r)))];
    const list = f => eng.map(r => `${r.name} ${f(r)}`).join(', ');
    if (distinct(r => r.engine.model || '?').length > 1) add('high', 'model-mismatch', `${id}: the roles serve different models: ${list(r => r.engine.model || '(none)')}; KV from one model cannot be decoded by another`, 'Serve the same model (and revision) on every role');
    const bs = r => (r.engine.blockSize != null ? String(r.engine.blockSize) : 'default');
    if (distinct(bs).length > 1) {
      const dflt = eng.some(r => r.engine.blockSize == null);
      add('medium', 'block-size-mismatch', `${id}: --block-size differs: ${list(bs)}${dflt ? ` ("default" is the engine's: vLLM v0.34.0 changed it from 16 to 64, vllm-project/vllm#63231, so it depends on the image)` : ''}; vLLM v0.34.0 pairs blocks across different P/D block sizes (#59746) and rejects mismatched push handshakes (#59747); older engines need them equal`,
        'Pin the same --block-size on every role', { blockSizes: Object.fromEntries(eng.map(r => [r.name, r.engine.blockSize ?? 'default'])) });
    }
    const conn = r => r.engine.kvConnector || '(none)';
    if (distinct(conn).length > 1) add('medium', 'connector-mismatch', `${id}: the KV connector differs: ${list(conn)}; prefill and decode must speak the same transfer`, 'Use the same kv_connector in --kv-transfer-config on every role (llm-d\'s guide: NixlConnector)');
    const imgs = distinct(r => r.engine.image || '?');
    if (imgs.length > 1 && !rolling) {
      const bothDefault = eng.every(r => r.engine.blockSize == null);
      add('info', 'image-skew', `${id}: the roles run different images outside a rollout: ${list(r => r.engine.image || '?')}${bothDefault ? '; every role takes the default --block-size, which changed in vLLM v0.34.0 (16 → 64, #63231)' : ''}`, 'Run one engine image on every role, or confirm the two versions pair (block size, KV layout, connector)');
    }
  }
  for (const r of roles) {
    const want = kvExpected(r.name);
    if (!want || !(r.engine.model || r.engine.kvConfig)) continue;
    if (!r.engine.kvConfig) add('medium', 'kv-role', `${id} ${r.name}: no --kv-transfer-config, so it neither sends nor receives KV`, `Add --kv-transfer-config with kv_role ${want[0]}`, { role: r.name });
    else if (!want.includes(r.engine.kvRole)) add('medium', 'kv-role', `${id} ${r.name}: kv_role is ${r.engine.kvRole || '(unset)'}; a ${/prefill/i.test(r.name) ? 'prefill' : 'decode'} role should be ${want.join(' or ')}`, `Set kv_role to ${want[0]}`, { role: r.name });
  }

  F.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const out = roles.map(r => {
    const x = { name: r.name, replicasPerSlice: r.replicasPerSlice, size: r.size, gpusPerReplica: r.gpusPerReplica, resource: r.resource, desired: r.desired,
      replicas: r.replicas, ready: r.ready, available: r.available, updated: r.updated, minAvailable: r.min, engine: r.engine };
    for (const k of Object.keys(x)) if (x[k] === undefined) delete x[k];
    return x;
  });
  return {
    name: md.name, namespace: md.namespace, slices, targetRevision: st && st.targetRevision, updatingSlices: st && st.updatingSlices, roles: out,
    desiredReplicas: out.reduce((s, r) => s + r.desired, 0), availableReplicas: out.reduce((s, r) => s + (r.available || 0), 0),
    gpusDesired: out.reduce((s, r) => s + r.desired * r.gpusPerReplica, 0), gpusAvailable: out.reduce((s, r) => s + (r.available || 0) * r.gpusPerReplica, 0),
    strandedGpus: stranded, findings: F,
  };
}

export function disaggReport(sets) {
  const list = sets.map(setReport).sort((a, b) => `${a.namespace}/${a.name}`.localeCompare(`${b.namespace}/${b.name}`));
  for (const s of list) for (const k of ['namespace', 'targetRevision', 'updatingSlices']) if (s[k] === undefined) delete s[k];
  const sum = k => list.reduce((a, s) => a + s[k], 0);
  const findings = list.flatMap(s => s.findings).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  for (const s of list) delete s.findings;
  return {
    totals: { sets: list.length, roles: list.reduce((a, s) => a + s.roles.length, 0), desiredReplicas: sum('desiredReplicas'), availableReplicas: sum('availableReplicas'),
      gpusDesired: sum('gpusDesired'), gpusAvailable: sum('gpusAvailable'), strandedGpus: sum('strandedGpus') },
    sets: list, findings,
  };
}
