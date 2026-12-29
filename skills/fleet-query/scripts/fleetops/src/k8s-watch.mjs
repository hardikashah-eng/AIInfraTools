// Kubernetes into the store, continuously, from inside the cluster: nodes (GPU inventory, versions), pods (who holds
// which GPUs), events (NotReady, BackOff, evictions, failed mounts) and Dynamic Resource Allocation objects (devices by
// UUID), read with the pod's service account and imported as `data import k8s-nodes|k8s-pods|k8s-events|dra` would.
// Read-only: list calls only. The cluster's own API server is reached at KUBERNETES_SERVICE_HOST, outside the egress
// allow-list (it is the cluster itself, not a third party).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';

const SA = '/var/run/secrets/kubernetes.io/serviceaccount';
export const PATHS = { nodes: '/api/v1/nodes', pods: '/api/v1/pods', events: '/api/v1/events' };
// Dynamic Resource Allocation: GA (v1) from Kubernetes 1.34; v1beta2 in 1.33, v1beta1 in 1.32. The first that answers wins.
export const DRA_VERSIONS = ['v1', 'v1beta2', 'v1beta1'];
const DRA_RESOURCES = ['resourceslices', 'resourceclaims', 'deviceclasses'];

export function inCluster(env = process.env, saDir = SA) {
  return !!(env.KUBERNETES_SERVICE_HOST && fs.existsSync(path.join(saDir, 'token')));
}

// GET path → parsed JSON, with the service account's token and CA; 403 and 404 give null (no RBAC, or no DRA API)
export function apiClient({ host = process.env.KUBERNETES_SERVICE_HOST, port = process.env.KUBERNETES_SERVICE_PORT || 443, saDir = SA, timeoutMs = 20000 } = {}) {
  const ca = fs.readFileSync(path.join(saDir, 'ca.crt'));
  const token = () => fs.readFileSync(path.join(saDir, 'token'), 'utf8').trim();   // read each time: the kubelet rotates it
  const h = String(host).includes(':') ? `[${host}]` : host;
  return p => new Promise((resolve, reject) => {
    const req = https.get(`https://${h}:${port}${p}`, { ca, headers: { authorization: `Bearer ${token()}`, accept: 'application/json' }, timeout: timeoutMs }, res => {
      const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => {
        if (res.statusCode === 403 || res.statusCode === 404) return resolve(null);
        if (res.statusCode !== 200) return reject(new Error(`GET ${p}: HTTP ${res.statusCode}`));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`GET ${p}: timed out`)));
    req.on('error', reject);
  });
}

// One snapshot: { nodes, pods, events, dra } as List objects (dra null when the cluster has no DRA API or no slices)
export async function snapshot(get) {
  const safe = p => get(p).catch(e => ({ error: e.message }));
  const [nodes, pods, events] = await Promise.all(Object.values(PATHS).map(safe));
  const errors = Object.entries({ nodes, pods, events }).filter(([, v]) => v && v.error).map(([k, v]) => `${k}: ${v.error}`);
  const ok = v => (v && !v.error ? v : null);
  const items = l => (ok(l)?.items || []);
  let dra = null;
  for (const v of DRA_VERSIONS) {
    const [slices, claims, classes] = await Promise.all(DRA_RESOURCES.map(r => safe(`/apis/resource.k8s.io/${v}/${r}`)));
    if (!ok(slices)) continue;
    const kinded = (l, kind) => items(l).map(x => ({ kind, ...x }));
    if (items(slices).length) dra = { kind: 'List', items: [...kinded(slices, 'ResourceSlice'), ...kinded(claims, 'ResourceClaim'), ...kinded(classes, 'DeviceClass'), ...kinded(pods, 'Pod')] };
    break;
  }
  return { nodes: ok(nodes), pods: ok(pods), events: ok(events), dra, errors };
}

// Import a snapshot through the same sources a file would go through; returns { kind: written } and what was missing
export function importSnapshot(store, snap, importSource, { t = Math.floor(Date.now() / 1000) } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetops-k8s-')), written = {}, missing = [];
  try {
    for (const [src, data] of [['k8s-nodes', snap.nodes], ['k8s-pods', snap.pods], ['k8s-events', snap.events], ['dra', snap.dra]]) {
      if (!data) { if (src !== 'dra') missing.push(src); continue; }  // no DRA API or no slices is normal
      const f = path.join(dir, `${src}.json`);
      fs.writeFileSync(f, JSON.stringify(data));
      const by = importSource(store, src, [f], { t });
      for (const [k, b] of Object.entries(by)) written[k] = (written[k] || 0) + b.written;
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return { written, missing, errors: snap.errors || [] };
}

// The seconds between rounds, as `pull k8s --every` and `serve --watch-k8s` take them. Node.js runs a timer whose
// delay is NaN, below 1 ms or above 2,147,483,647 ms (2^31 - 1) after 1 ms instead (nodejs.org/api/timers.html,
// setTimeout: "When delay is larger than 2147483647 or less than 1 or NaN, the delay will be set to 1"), so `--every 2m`
// or `--every 3000000` listed every node, pod and event from the API server back to back, thousands of times a
// second. The ceiling is 2,147,483 s (about 24.8 days), the longest whole-second delay Node.js keeps. Rounds closer
// than 15 s are raised to 15 s, as these commands always did (this file's own floor, not an upstream number).
export const EVERY_MIN_S = 15;
export const EVERY_MAX_S = Math.floor((2 ** 31 - 1) / 1000);
export function everySeconds(v, flag = '--every') {
  const s = v === true ? NaN : Number(v);
  if (Number.isFinite(s) && s > 0 && s <= EVERY_MAX_S) return { seconds: Math.max(EVERY_MIN_S, s) };
  return { error: `${flag} takes the seconds between reads of the cluster, more than 0 and at most ${EVERY_MAX_S} (about 24.8 days; under ${EVERY_MIN_S} reads as ${EVERY_MIN_S}), such as 120; got ${v === true ? 'no value' : JSON.stringify(String(v))}` };
}

// Every `everyS` seconds until stopped; one failed round is logged, not fatal. Records already held are dropped
// (imports dedupe), so a round writes what changed plus a fresh node inventory sample.
export function watch(store, importSource, { everyS = 120, get = apiClient(), log = console.log } = {}) {
  // a delay a timer can't keep would run the next round after 1 ms (see everySeconds), so refuse it here too
  if (!(everyS > 0 && everyS <= EVERY_MAX_S)) throw new RangeError(`k8s watch: every ${everyS} s is not a delay a timer can keep (more than 0, at most ${EVERY_MAX_S} s)`);
  let stopped = false, timer = null;
  const round = async () => {
    try {
      const r = importSnapshot(store, await snapshot(get), importSource);
      const w = Object.entries(r.written).filter(([, n]) => n).map(([k, n]) => `${k} ${n}`).join(', ');
      if (w || r.errors.length || r.missing.length) log(`k8s: ${w || 'nothing new'}${r.missing.length ? `; not readable (RBAC?): ${r.missing.join(', ')}` : ''}${r.errors.length ? `; ${r.errors.join('; ')}` : ''}`);
    } catch (e) { log(`k8s: ${e.message}`); }
    if (!stopped) timer = setTimeout(round, everyS * 1000);
  };
  round();
  return { stop() { stopped = true; clearTimeout(timer); } };
}
