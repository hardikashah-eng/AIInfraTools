// Accelerator pods from creation to end, from a Kubernetes watch: pure bookkeeping, no I/O.
//
//   waiting    a queue record when the scheduler says no node can take the pod (PodScheduled False: Unschedulable,
//              SchedulingGated); written again when the reason changes; closed when a node is chosen or the pod goes
//   running    a placement record at status.startTime, with queueS (creation → node chosen)
//   ended      the same placement with `end`: the last container's finishedAt, or when its deletion was seen
//
// A pod that vanished while nobody watched is closed at the next full list, marked endApprox. Pods that ask for no
// accelerator are ignored; pods with a ResourceClaim are kept for the DRA importer, which knows their devices.
import { podAccelerators, podWorkload, podPlacement } from './adapters/live.mjs';
import { toEpoch } from './adapters/time.mjs';
import { podKey } from './lifecycle.mjs';

const cond = (p, type) => ((p.status || {}).conditions || []).find(c => c.type === type) || {};
const terminated = p => [...((p.status || {}).initContainerStatuses || []), ...((p.status || {}).containerStatuses || [])].map(c => (c.state || {}).terminated).filter(Boolean);
const isDone = p => ['Succeeded', 'Failed'].includes((p.status || {}).phase);
const clean = o => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; };

// How a pod ended: { end, podPhase, exitCode?, reason?, endApprox? }
function ending(p, now, { vanished = false } = {}) {
  const done = isDone(p), ts = terminated(p), finished = ts.map(x => toEpoch(x.finishedAt)).filter(Number.isFinite), bad = ts.find(x => x.exitCode);
  const seen = done && finished.length > 0;
  return clean({ end: seen ? Math.max(...finished) : now, podPhase: done ? p.status.phase : 'Deleted', exitCode: bad ? bad.exitCode : undefined,
    reason: (p.status || {}).reason || (bad && bad.reason) || undefined, endApprox: (vanished || done) && !seen ? true : undefined });
}
// Only what is needed later: a cluster's pods, whole, are hundreds of megabytes.
const slim = p => ({ kind: 'Pod', metadata: { name: p.metadata.name, namespace: p.metadata.namespace, uid: p.metadata.uid, labels: p.metadata.labels, ownerReferences: (p.metadata.ownerReferences || []).slice(0, 1) },
  spec: { nodeName: p.spec.nodeName }, status: { phase: (p.status || {}).phase, startTime: (p.status || {}).startTime } });

export class PodTracker {
  constructor() { this.pods = new Map(); this.listed = null; }   // uid → { pod, placement, queue, done, dra: [] }
  // One pod as it is now → { placement: [], queue: [] } to write.
  upsert(p, now) {
    const out = { placement: [], queue: [] }, a = podAccelerators(p), claims = ((p.spec || {}).resourceClaims || []).length;
    if (!(a.gpuCount || a.partitions || claims)) return out;
    const uid = p.metadata.uid;
    if (this.listed) this.listed.add(uid);
    let s = this.pods.get(uid);
    if (!s) this.pods.set(uid, (s = { placement: null, queue: null, done: false, dra: [] }));
    if (s.done) return out;
    s.raw = { status: { phase: (p.status || {}).phase, reason: (p.status || {}).reason, containerStatuses: (p.status || {}).containerStatuses, initContainerStatuses: (p.status || {}).initContainerStatuses } };
    s.pod = slim(p); s.claims = claims > 0;
    const created = toEpoch(p.metadata.creationTimestamp), sch = cond(p, 'PodScheduled'), start = toEpoch((p.status || {}).startTime);
    const scheduled = sch.status === 'True' ? toEpoch(sch.lastTransitionTime) : undefined;
    if (!p.spec.nodeName) {
      if (sch.status === 'False' && !isDone(p) && created != null) {
        const reason = sch.reason || 'Pending';
        if (!s.queue || s.queue.reason !== reason) {
          s.queue = clean({ t: created, ...podWorkload(p), gpuCount: claims && !a.gpuCount ? undefined : a.gpuCount, partitions: a.partitions || undefined, claims: claims || undefined,
            since: created, reason, msg: String(sch.message || '').slice(0, 300) || undefined, source: 'kubernetes', seen: Math.max(created, toEpoch(sch.lastTransitionTime) ?? now) });
          out.queue.push(s.queue);
        }
      }
    } else if (s.queue) { out.queue.push({ ...s.queue, end: Math.max(s.queue.t, scheduled ?? now), outcome: 'scheduled', node: p.spec.nodeName }); s.queue = null; }
    if (p.spec.nodeName && start != null && (a.gpuCount || a.partitions)) {
      const r = clean({ ...podPlacement(p, a, start), created: created ?? undefined, scheduled, queueS: scheduled != null && created != null ? Math.max(0, scheduled - created) : undefined });
      if (JSON.stringify(r) !== JSON.stringify(s.placement)) {
        // the first write carries no `seen`, so the same pod read again after a restart is the same record
        out.placement.push(s.placement && !isDone(p) ? { ...r, seen: now } : r);
        s.placement = r;
      }
    }
    if (isDone(p)) this.close(s, ending(p, now), out);
    return out;
  }
  close(s, e, out) {
    if (s.queue) { out.queue.push({ ...s.queue, end: Math.max(s.queue.t, e.end), outcome: 'deleted', ...(e.endApprox ? { endApprox: true } : {}) }); s.queue = null; }
    for (const r of [s.placement, ...s.dra].filter(Boolean)) {
      const closed = { ...r, ...e, end: Math.max(r.start, e.end) }, i = out.placement.findIndex(x => podKey(x) === podKey(r));
      if (i >= 0) out.placement[i] = closed; else out.placement.push(closed);   // started and ended in one look: one record
    }
    s.placement = null; s.dra = []; s.done = true;
  }
  // A pod whose deletion was seen.
  remove(p, now, how = {}) {
    const out = { placement: [], queue: [] }, s = this.pods.get(p.metadata.uid);
    if (!s) return out;
    if (!s.done) this.close(s, ending({ status: { ...s.raw.status, ...(p.status || {}) } }, now, how), out);
    this.pods.delete(p.metadata.uid);
    return out;
  }
  // A full list: startList(), upsert() each pod, endList() closes the pods that are no longer there.
  startList() { this.listed = new Set(); }
  endList(now) {
    const out = { placement: [], queue: [] };
    for (const [uid, s] of [...this.pods]) if (!this.listed.has(uid)) { const x = this.remove({ metadata: { uid }, status: s.raw.status }, now, { vanished: true }); out.placement.push(...x.placement); out.queue.push(...x.queue); }
    this.listed = null;
    return out;
  }
  // The running pods with claims, for the DRA importer; and what it made of them, to be closed with their pod. Claims
  // no longer allocated to a pod that still runs are closed now. Returns the records to write.
  draPods() { return [...this.pods.values()].filter(s => s.claims && !s.done && s.pod.status.startTime).map(s => s.pod); }
  setDra(recs, now) {
    const by = new Map(), out = [];
    for (const r of recs) { const k = `${r.namespace}/${r.pod}`; if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
    for (const s of this.pods.values()) {
      if (s.done || !s.claims) continue;
      const next = by.get(`${s.pod.metadata.namespace}/${s.pod.metadata.name}`) || [], keys = new Set(next.map(podKey));
      const before = new Map(s.dra.map(r => [podKey(r), JSON.stringify(r)]));
      for (const r of s.dra) if (!keys.has(podKey(r))) out.push({ ...r, end: Math.max(r.start, now), endApprox: true });
      for (const r of next) if (before.get(podKey(r)) !== JSON.stringify(r)) out.push(before.has(podKey(r)) ? { ...r, seen: now } : r);
      s.dra = next;
    }
    return out;
  }
  // The open records with these keys, to send again.
  records(keys) {
    const want = new Set(keys), out = { placement: [], queue: [] };
    for (const s of this.pods.values()) { for (const r of [s.placement, ...s.dra]) if (r && want.has(podKey(r))) out.placement.push(r); if (s.queue && want.has(podKey(s.queue))) out.queue.push(s.queue); }
    return out;
  }
  // Every record that is open now, by key: the hub closes what it holds open and this doesn't name.
  open() {
    const o = { placement: [], queue: [] };
    for (const s of this.pods.values()) { for (const r of [s.placement, ...s.dra]) if (r) o.placement.push(podKey(r)); if (s.queue) o.queue.push(podKey(s.queue)); }
    return o;
  }
}
