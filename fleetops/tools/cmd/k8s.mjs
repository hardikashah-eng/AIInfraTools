// fleetops pull k8s [--every SECONDS]: one snapshot of this cluster's nodes, pods, events and DRA objects (or keep going)
import * as K8s from '../../src/k8s-watch.mjs';
import { J, OUT, say } from './common.mjs';
import { importSource } from './data.mjs';

export async function pullK8sCmd(store, o) {
  if (!K8s.inCluster()) throw new Error('fleetops pull k8s runs inside the cluster, with a service account that can list nodes, pods and events (the Helm chart makes one). Outside it: kubectl get nodes -o json > nodes.json, then fleetops data import k8s-nodes nodes.json (likewise pods -A with k8s-pods, events -A with k8s-events)');
  if (o.every && o.every !== true) { K8s.watch(store, importSource, { everyS: Math.max(15, +o.every) }); return new Promise(() => {}); }
  const r = K8s.importSnapshot(store, await K8s.snapshot(K8s.apiClient()), importSource);
  if (J) { OUT.k8s = r; return; }
  say(`k8s: ${Object.entries(r.written).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing new'}${r.missing.length ? `; not readable: ${r.missing.join(', ')}` : ''}${r.errors.length ? `; ${r.errors.join('; ')}` : ''}`);
}
