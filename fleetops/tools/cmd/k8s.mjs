// fleetops pull k8s [--every SECONDS]: one snapshot of this cluster's nodes, pods, events and DRA objects (or keep going)
import fs from 'node:fs';
import http from 'node:http';
import * as K8s from '../../src/k8s-watch.mjs';
import { J, OUT, say, usageError } from './common.mjs';
import { importSource } from './data.mjs';
import { SITE_RE } from '../../src/ingest.mjs';
import { checkEgress } from '../../src/security.mjs';
import { followCluster, kubeClient, clusterIdOf, hubSink } from '../../src/k8s-stream.mjs';

export async function pullK8sCmd(store, o) {
  // a usage error (exit 2) before anything is read, inside the cluster or out (see K8s.everySeconds)
  const every = o.every === undefined ? null : K8s.everySeconds(o.every);
  if (every && every.error) throw usageError(every.error);
  if (!K8s.inCluster()) throw new Error('fleetops pull k8s runs inside the cluster, with a service account that can list nodes, pods and events (the Helm chart makes one). Outside it: kubectl get nodes -o json > nodes.json, then fleetops data import k8s-nodes nodes.json (likewise pods -A with k8s-pods, events -A with k8s-events)');
  if (every) { K8s.watch(store, importSource, { everyS: every.seconds }); return new Promise(() => {}); }
  const r = K8s.importSnapshot(store, await K8s.snapshot(K8s.apiClient()), importSource);
  if (J) { OUT.k8s = r; return; }
  say(`k8s: ${Object.entries(r.written).map(([k, n]) => `${k} ${n}`).join(', ') || 'nothing new'}${r.missing.length ? `; not readable: ${r.missing.join(', ')}` : ''}${r.errors.length ? `; ${r.errors.join('; ')}` : ''}`);
}

// fleetops cluster-watcher --hub URL --site NAME: this cluster's pods, events, nodes and DRA objects to a hub elsewhere.
// /healthz answers while rounds keep coming (a stuck one makes the kubelet restart it); /readyz once the pods are listed.
export async function k8sWatcherCmd(o) {
  const str = k => (o[k] && o[k] !== true ? String(o[k]) : undefined), hub = str('hub'), site = str('site'), file = str('token-file');
  let u = null;
  try { u = new URL(hub); } catch { /* said below */ }
  if (!u || !['http:', 'https:'].includes(u.protocol)) throw usageError('cluster-watcher needs --hub URL, the hub\'s fleetops address, e.g. https://fleetops.example.com');
  if (!site || !SITE_RE.test(site)) throw usageError('cluster-watcher needs --site NAME: letters, digits, . _ - (up to 64)');
  const every = o.every === undefined ? { seconds: 120 } : K8s.everySeconds(o.every);
  if (every.error) throw usageError(every.error);
  const port = o.listen === undefined ? 9401 : o.listen === true ? NaN : Number(o.listen);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw usageError('--listen takes a port, 0 to 65535');
  checkEgress(hub);
  if (!K8s.inCluster()) throw new Error('fleetops cluster-watcher runs inside the cluster it follows, with a service account that can get, list and watch pods, events and nodes (the Helm chart makes one)');
  const token = () => (file ? fs.readFileSync(file, 'utf8').trim() : process.env.FLEETOPS_TOKEN || null);
  if (!token()) throw new Error('cluster-watcher needs the hub\'s ingest token: --token-file FILE or FLEETOPS_TOKEN');
  const w = followCluster({ client: kubeClient(), clusterId: clusterIdOf(), everyS: every.seconds, sink: hubSink({ url: hub, site, token }) });
  const limit = Math.max(600, 3 * every.seconds);
  const srv = http.createServer((req, res) => {
    const s = w.status(), known = ['/healthz', '/readyz'].includes(req.url);
    const ok = req.url === '/readyz' ? s.synced : !s.synced || Date.now() / 1000 - s.lastRound < limit;
    res.writeHead(!known ? 404 : ok ? 200 : 503, { 'content-type': 'application/json' }); res.end(known ? JSON.stringify(s) + '\n' : '{}\n');
  });
  await new Promise((r, j) => { srv.once('error', j); srv.listen(port, r); });
  console.log(`following this cluster as site ${site} → ${hub}; health on :${srv.address().port}/healthz`);
  await new Promise(r => { for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, r); });
  srv.close(); await w.stop();
  process.exit(0);
}
