// Following a Kubernetes cluster: list once in pages, then watch, instead of listing everything every round.
//
//   pods      list, then watch: each pod from waiting to running to ended (src/k8s-pods.mjs)
//   events    list, then watch: NotReady, cordons, evictions, failed mounts (adapters/live.mjs)
//   nodes, DRA objects    listed in pages every `everyS`: an inventory sample is wanted at that rhythm anyway, and
//             node objects change with every kubelet heartbeat, so a watch would carry more than the lists
//
// Read-only (get, list, watch). What it finds goes to a sink: the store in this process (serve --watch-k8s) or a hub in
// another cluster (fleetops cluster-watcher). After each round the sink also gets the list of what is running, so an end
// that nobody saw is still recorded (src/k8s-apply.mjs).
import fs from 'node:fs';
import path from 'node:path';
import https from 'node:https';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { PATHS, DRA_VERSIONS } from './k8s-watch.mjs';
import { PodTracker } from './k8s-pods.mjs';
import { K8S_KINDS } from './k8s-apply.mjs';
import * as Live from './adapters/live.mjs';
import * as Dra from './adapters/dra.mjs';

const SA = '/var/run/secrets/kubernetes.io/serviceaccount';
export const PAGE = 500;                 // client-go's default page size (k8s.io/client-go/tools/pager)
const MAX_LINE = 32 << 20;               // one watch event; etcd refuses objects past 1.5 MB by default
const nowS = () => Math.floor(Date.now() / 1000);
const httpError = (code, p) => Object.assign(new Error(`GET ${p}: HTTP ${code}`), { code });
const sleep = (ms, signal) => new Promise(r => { if (signal.aborted) return r(); const t = setTimeout(done, ms); function done() { clearTimeout(t); signal.removeEventListener('abort', done); r(); } signal.addEventListener('abort', done); });

// The cluster this service account belongs to, without another permission: its CA certificate's hash.
export const clusterIdOf = (saDir = SA) => crypto.createHash('sha256').update(fs.readFileSync(path.join(saDir, 'ca.crt'))).digest('hex').slice(0, 16);

export function kubeClient({ host = process.env.KUBERNETES_SERVICE_HOST, port = process.env.KUBERNETES_SERVICE_PORT || 443, saDir = SA, timeoutMs = 30000 } = {}) {
  const h = String(host).replace(/^\[|\]$/g, '');
  const open = (p, { signal, idleMs = timeoutMs }) => new Promise((resolve, reject) => {
    const req = https.get({ host: h, port, path: p, signal, timeout: idleMs, ca: fs.readFileSync(path.join(saDir, 'ca.crt')),
      headers: { accept: 'application/json', authorization: `Bearer ${fs.readFileSync(path.join(saDir, 'token'), 'utf8').trim()}` } }, resolve);   // both read each time: they rotate
    req.on('timeout', () => req.destroy(new Error(`GET ${p.split('?')[0]}: nothing for ${Math.round(idleMs / 1000)} s`)));
    req.on('error', reject);
  });
  const page = async (p, signal) => {
    const res = await open(p, { signal }), chunks = [];
    for await (const c of res) chunks.push(c);
    if (res.statusCode !== 200) throw httpError(res.statusCode, p.split('?')[0]);
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  return {
    // A list in pages; onPage(items) as each arrives; returns the resourceVersion to watch from. A continue token that
    // expired (410) means starting over, which onRestart is told.
    async list(p, onPage, { signal, onRestart = () => {} } = {}) {
      for (let tries = 0; ; tries++) {
        try {
          let cont = '', rv;
          do {
            const l = await page(`${p}?limit=${PAGE}${cont ? `&continue=${encodeURIComponent(cont)}` : ''}`, signal);
            onPage(l.items || []);
            rv = (l.metadata || {}).resourceVersion; cont = (l.metadata || {}).continue || '';
          } while (cont);
          return rv;
        } catch (e) { if (e.code !== 410 || tries >= 3) throw e; onRestart(); }
      }
    },
    // Watch from a resourceVersion until the server ends it (after about `seconds`); onEvent(type, object).
    async watch(p, rv, onEvent, { signal, seconds = 300 } = {}) {
      const res = await open(`${p}?watch=1&allowWatchBookmarks=true&resourceVersion=${encodeURIComponent(rv)}&timeoutSeconds=${seconds}`, { signal, idleMs: (seconds + 30) * 1000 });
      if (res.statusCode !== 200) { res.resume(); throw httpError(res.statusCode, p); }
      const dec = new StringDecoder('utf8');
      let buf = '';
      for await (const c of res) {
        buf += dec.write(c);
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (!line.trim()) continue;
          const e = JSON.parse(line);
          if (e.type === 'ERROR') throw httpError((e.object || {}).code || 500, p);
          onEvent(e.type, e.object);
        }
        if (buf.length > MAX_LINE) throw new Error(`watch ${p}: an event over ${MAX_LINE >> 20} MB`);
      }
    },
  };
}

// List then watch one resource until aborted. on: { start, page(items), listed, event(type, object), denied }
async function follow(client, p, on, { signal, log, retryMs, deniedMs, watchSeconds }) {
  let rv = null, fails = 0, denied = false;
  while (!signal.aborted) {
    try {
      if (rv == null) { on.start(); rv = await client.list(p, on.page, { signal, onRestart: on.start }); on.listed(); denied = false; }
      const from = rv, t0 = Date.now();
      // each watch lasts a little differently, so many watchers don't reconnect together
      await client.watch(p, rv, (type, o) => { rv = (o.metadata || {}).resourceVersion || rv; if (type !== 'BOOKMARK') on.event(type, o); }, { signal, seconds: Math.round(watchSeconds * (0.8 + 0.4 * Math.random())) });
      fails = rv === from && Date.now() - t0 < 1000 ? fails + 1 : 0;   // a server that ends every watch at once is not asked in a loop
      if (!fails) continue;
    } catch (e) {
      if (signal.aborted) return;
      if (e.code === 410) { rv = null; continue; }                    // too old to resume: list again
      if (e.code === 401 || e.code === 403 || e.code === 404) {
        rv = null; on.denied(e.code);
        if (!denied) log(`k8s: ${p} not readable (HTTP ${e.code}): the service account needs get, list and watch`);
        denied = true; await sleep(deniedMs, signal); continue;
      }
      fails++; log(`k8s: ${e.message}`);
    }
    await sleep(Math.min(60000, retryMs * 2 ** Math.min(fails - 1, 6)) * (0.5 + Math.random() / 2), signal);
  }
}

// Follow the cluster and hand batches to sink.send(batch) → what the store did with it ({ unknown? }). Returns
// { stop(), status(), done }.
export function followCluster({ client, sink, clusterId, everyS = 120, log = console.log, flushMs = 1000, retryMs = 1000, deniedMs = 300000, watchSeconds = 300, maxBatch = 5000, maxQueue = 200000, now = nowS } = {}) {
  const ac = new AbortController(), signal = ac.signal, tracker = new PodTracker();
  const st = { synced: false, lastRound: 0, started: now(), sent: 0, dropped: 0 };
  const queue = Object.fromEntries(K8S_KINDS.map(k => [k, []]));
  let size = 0, draining = false, openFor = null, draVersion = null;
  // A hub that is away for long: what can be read again goes first. Pods come last, and their state is kept in the
  // tracker anyway: the hub asks for the ones it is missing, and ends it never heard of are closed by the next round.
  const add = recs => {
    for (const [k, v] of Object.entries(recs)) for (const r of v) { queue[k].push(r); size++; }
    if (size <= maxQueue) return;
    let over = size - Math.floor(maxQueue / 2), n = 0;
    for (const k of ['inventory', 'topology', 'log', 'change', 'queue', 'placement']) { const cut = queue[k].splice(0, over).length; over -= cut; n += cut; }
    size -= n; st.dropped += n; log(`k8s: ${n} records dropped, the oldest first: more than ${maxQueue} were waiting to be sent`);
  };
  // Send what waits, in batches and in order. What is open goes with the last one and is read at that moment, so it
  // never leaves out a pod whose record is in the same or an earlier batch (which the hub would then close).
  const drain = async () => {
    if (draining) return;
    draining = true;
    try {
      while (size || openFor) {
        const batch = { version: 1, clusterId, records: {} };
        let room = maxBatch;
        for (const k of K8S_KINDS) if (queue[k].length && room > 0) { batch.records[k] = queue[k].splice(0, room); room -= batch.records[k].length; }
        const n = maxBatch - room; size -= n;
        if (!size && openFor) { if (st.synced && !tracker.listed) batch.open = { at: now(), sources: openFor, ...tracker.open() }; openFor = null; }
        if (!n && !batch.open) return;
        const r = await sink.send(batch, { signal });
        if (r === null) { st.dropped += n; if (signal.aborted) return; continue; }
        st.sent += n;
        for (const e of r.errors || []) log(`k8s: ${e}`);
        if (r.unknown && r.unknown.length) add(tracker.records(r.unknown));
      }
    } catch (e) { log(`k8s: ${e.message}`); } finally { draining = false; }
  };
  const podsOn = {
    start: () => tracker.startList(),
    page: items => { const t = now(); for (const p of items) add(tracker.upsert(p, t)); },
    listed: () => { add(tracker.endList(now())); st.synced = true; round(); },
    event: (type, p) => add(type === 'DELETED' ? tracker.remove(p, now()) : tracker.upsert(p, now())),
    denied: () => { st.synced = false; },
  };
  const ev = items => { const e = Live.k8sEvents({ items }); add({ change: e.changes, log: e.logs }); };
  const eventsOn = { start() {}, page: ev, listed() {}, event: (type, e) => { if (type !== 'DELETED') ev([e]); }, denied() {} };

  const listAll = async p => { let out = []; await client.list(p, items => { for (const x of items) out.push(x); }, { signal, onRestart: () => { out = []; } }); return out; };
  // nodes and DRA, then what is open
  let rounding = false;
  async function round() {
    if (rounding || signal.aborted) return;
    rounding = true;
    const sources = ['kubernetes'];
    try {
      const t = now();
      try {
        let recs = { inventory: [], topology: [], log: [] };
        await client.list(PATHS.nodes, items => { const l = { items }; for (const [k, v] of [['inventory', Live.k8sNodes(l, { t })], ['topology', Live.k8sNodeTopology(l, { t })], ['log', [...Live.k8sNodeConditions(l, { t }), ...Live.k8sGpusNotOffered(l, { t })]]]) recs[k].push(...v); }, { signal, onRestart: () => { recs = { inventory: [], topology: [], log: [] }; } });
        add(recs);
      } catch (e) { if (!signal.aborted) log(`k8s: ${e.message}`); }
      try { if (await dra(t)) sources.push('dra'); } catch (e) { if (!signal.aborted) log(`k8s: ${e.message}`); }
      openFor = sources; st.lastRound = now();
      drain();
    } finally { rounding = false; }
  }
  // Dynamic Resource Allocation: devices by UUID, and which pod holds which. True when it could be read.
  async function dra(t) {
    for (const v of draVersion ? [draVersion] : DRA_VERSIONS) {
      let slices;
      try { slices = await listAll(`/apis/resource.k8s.io/${v}/resourceslices`); } catch (e) { if (e.code === 403 || e.code === 404) { draVersion = null; continue; } throw e; }
      draVersion = v;
      if (!st.synced) return false;
      const claims = await listAll(`/apis/resource.k8s.io/${v}/resourceclaims`);
      const kinded = (l, kind) => l.map(x => ({ kind, ...x })), pods = tracker.draPods(), known = new Set(pods.map(p => `${p.metadata.namespace}/${p.metadata.name}`));
      const objs = Dra.draObjects({ kind: 'List', items: [...kinded(slices, 'ResourceSlice'), ...kinded(claims, 'ResourceClaim'), ...pods] });
      add({ inventory: Dra.draInventory(objs, { t }) });
      // a pod that has not started yet has no start to file its placement under: it comes with the next round
      add({ placement: tracker.setDra(Dra.draPlacements(objs, { t }).filter(r => known.has(`${r.namespace}/${r.pod}`)), t) });
      return true;
    }
    return false;
  }
  const opts = { signal, log, retryMs, deniedMs, watchSeconds };
  const streams = [follow(client, PATHS.pods, podsOn, opts), follow(client, PATHS.events, eventsOn, opts)];
  const roundTimer = setInterval(round, everyS * 1000), flushTimer = setInterval(drain, flushMs);
  return {
    async stop() { clearInterval(roundTimer); clearInterval(flushTimer); ac.abort(); await Promise.allSettled(streams); },
    status: () => ({ ...st, queued: size, pods: tracker.pods.size }),
  };
}

// The hub's POST /v1/k8s. A hub that is down or busy is retried with the same batch, so nothing overtakes it; the pods'
// state is kept meanwhile and what changed waits in order. A batch the hub calls malformed is dropped and said.
export function hubSink({ url, site, token = () => null, log = console.log, timeoutMs = 60000, retryMs = 1000, fetchImpl = fetch } = {}) {
  const to = `${String(url).replace(/\/+$/, '')}/v1/k8s`;
  let down = false;
  return { async send(batch, { signal }) {
    const body = zlib.gzipSync(JSON.stringify(batch));
    for (let n = 0; !signal.aborted; n++) {
      let why;
      try {
        const tok = token();
        const r = await fetchImpl(to, { method: 'POST', body, signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), redirect: 'error',
          headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'x-fleetops-site': site, ...(tok ? { authorization: `Bearer ${tok}` } : {}) } });
        const text = await r.text();
        if (r.ok) { if (down) { log(`k8s: ${url} answers again`); down = false; } return JSON.parse(text); }
        if (r.status === 400 || r.status === 413) { log(`k8s: the hub refused a batch (${r.status}): ${text.trim().slice(0, 300)}`); return null; }
        why = `HTTP ${r.status}${r.status === 401 || r.status === 403 ? ': check the hub token (role ingest)' : r.status === 404 ? ': the hub is older than this watcher, upgrade it first' : ''}`;
      } catch (e) { if (signal.aborted) return null; why = (e.cause && e.cause.message) || e.message; }
      if (!down) { log(`k8s: ${url}: ${why}; retrying`); down = true; }
      await sleep(Math.min(60000, retryMs * 2 ** Math.min(n, 6)) * (0.5 + Math.random() / 2), signal);
    }
    return null;
  } };
}
