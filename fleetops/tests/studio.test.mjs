// Intelligence Studio: its three views computed from the fleet query layer (the bundled sample, your fleetops live or
// over a past range, or an offline snapshot), every link in them a query that runs in Infrascry on the same source and
// window, every value escaped, and the built page (engine + model + shell) working in a bare context.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { MemStore } from '../src/memstore.mjs';
import { loadRecords } from '../src/query/load.mjs';
import { answer } from '../src/query/handle.mjs';
import { EXAMPLES } from '../src/query/ask.mjs';
import { listSaved } from '../src/query/saved.mjs';
import { makeSnapshot } from '../src/query/snapshot.mjs';
import * as M from '../src/studio/model.mjs';
import { CSP, VIEWS, MODES, WINDOWS, studioHtml, NAME } from '../src/studio/page.mjs';
import { build, OUT, modelScript } from '../build-studio.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLEET = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/query/fleet.json'), 'utf8')).records;
const store = new MemStore();
loadRecords(store, FLEET);
const requests = [];
const call = (m, u, b) => { requests.push(b); const r = answer(store, m, u, b == null ? '' : JSON.stringify(b), { hideStore: true }); return { status: r.status, body: JSON.parse(r.body) }; };
// a link into Infrascry → the request Infrascry makes for it, answered on the same store
function follow(href) {
  assert.ok(href.startsWith(M.INFRASCRY + '#'), href);
  const h = new URLSearchParams(href.slice(href.indexOf('#') + 1));
  if (h.get('saved')) return call('POST', '/api/fleet-query/saved', { name: h.get('saved'), params: JSON.parse(h.get('p') || '{}') });
  if (h.get('q')) return call('POST', '/api/fleet-query', { query: h.get('q') });
  if (h.get('ask')) return call('POST', '/api/fleet-query/ask', { question: h.get('ask') });
  throw new Error(`no query in ${href}`);
}

test('Home: tiles and top actions from the sample fleet, each with evidence that runs in Infrascry', async () => {
  const h = await M.home(call);
  const tile = Object.fromEntries(h.tiles.map(t => [t.id, t]));
  assert.deepEqual(Object.fromEntries(h.tiles.map(t => [t.id, t.value])), { attention: 2, faults: 4, ttft: 3, spend: 290, jobs: 4, gpus: 10 });
  assert.equal(tile.attention.tone, 'bad'); assert.equal(tile.attention.detail, '1 critical · 1 high, last 7 days');
  assert.equal(tile.ttft.detail, 'worst chat-70b: 3.8 s'); assert.equal(tile.jobs.tone, 'bad', 'a device-caused failure');
  assert.equal(h.actions[0].severity, 'critical'); assert.match(h.actions[0].title, /sd-gpu-01\/0/);
  assert.match(h.actions[0].href, /saved=gpu_blast_radius&p=/, 'a GPU finding opens its blast radius');
  // facts with no finding of their own become actions; ones a finding already covers don't repeat
  assert.ok(h.actions.some(a => a.entity === 'node lost-node'));
  assert.ok(!h.actions.some(a => a.source === 'pools_over_ttft' && a.entity === 'pool chat-70b'), 'chat-70b already has a finding');
  assert.equal(h.clock.from, 'latest finding record');
  for (const href of [...h.tiles.map(t => t.href), ...h.actions.map(a => a.href)]) {
    const r = follow(href);
    assert.equal(r.status, 200, `${href}: ${JSON.stringify(r.body).slice(0, 200)}`);
  }
  assert.ok(follow(h.actions[0].href).body.rows.length > 0, 'the blast radius has rows');
});

test('a selected window: every query carries it, the tiles say it, and the links open Infrascry on the same source', async () => {
  const to = Date.parse('2026-12-01T02:00:00Z') / 1000, from = to - 86400;
  requests.length = 0;
  const link = { source: 'connect', scopeTime: 'custom', scopeFrom: '2026-11-30T02:00', scopeTo: '2026-12-01T02:00', token: 'secret-token', base: 'https://fleetops.example.com' };
  const o = { scope: { from, to }, label: '2026-11-30 02:00 to 2026-12-01 02:00 UTC', link };
  const h = await M.home(call, o);
  assert.equal(requests.length, 6); assert.ok(requests.every(b => b.scope.from === from && b.scope.to === to), 'every query has the window');
  assert.equal(h.tiles.find(t => t.id === 'attention').detail, '1 critical · 1 high, 2026-11-30 02:00 to 2026-12-01 02:00 UTC');
  assert.equal(h.clock.at, to, 'the clock is the end of the window');
  const hrefs = [...h.tiles.map(t => t.href), ...h.actions.map(a => a.href)];
  for (const href of hrefs) {
    const q = new URLSearchParams(href.split('#')[1]);
    assert.equal(q.get('source'), 'connect'); assert.equal(q.get('scopeTime'), 'custom'); assert.equal(q.get('scopeFrom'), '2026-11-30T02:00');
    assert.doesNotMatch(href, /secret-token|token|fleetops\.example/, 'never the token or the server in a URL');
  }
  const f = await M.fleet(call, o), v = await M.investigate(call, o);
  for (const href of [...f.sites.flatMap(s => s.nodes.map(n => n.href)), ...v.saved.map(s => s.href), ...v.questions.map(q => q.href)]) {
    assert.match(href, /source=connect/); assert.doesNotMatch(href, /secret-token/);
  }
  // live: a rolling window, named so Infrascry reruns it up to its own now
  const live = await M.home(call, { scope: { from: to - 3600, to }, label: 'last hour', link: { source: 'connect', scopeTime: 'live:3600' } });
  assert.match(live.tiles[0].href, /scopeTime=live%3A3600/); assert.match(live.tiles[1].detail, /last hour$/);
  // the sample and an offline file say so in the link; anything else is refused
  assert.equal(M.evidence('ask', 'x', null, { source: 'sample' }), '../infrascry/#ask=x&source=sample');
  assert.equal(M.evidence('ask', 'x', null, { source: 'offline' }), '../infrascry/#ask=x&source=offline');
  assert.throws(() => M.evidence('ask', 'x', null, { source: 'elsewhere' }), /unknown source/);
  assert.deepEqual(M.SOURCES, ['sample', 'connect', 'offline']);
});

test('Fleet map: sites, nodes and GPUs by state; a faulting node missing from inventory is shown, not dropped', async () => {
  const f = await M.fleet(call);
  assert.deepEqual(f.sites.map(s => s.site), ['neo', 'sd', 'not in inventory']);
  assert.deepEqual(f.totals, { nodes: 4, devices: 10, fault: 2, hot: 0 });
  assert.deepEqual(f.vendors, ['nvidia']);
  const sd1 = f.sites[1].nodes.find(n => n.node === 'sd-gpu-01');
  assert.equal(sd1.state, 'fault'); assert.equal(sd1.faults, 3); assert.equal(sd1.gpus.length, 4); assert.equal(sd1.hottest_c, 76);
  const lost = f.sites[2].nodes[0];
  assert.deepEqual([lost.node, lost.inInventory, lost.state], ['lost-node', false, 'fault']);
  for (const n of f.sites.flatMap(s => s.nodes)) assert.equal(follow(n.href).status, 200, n.href);
});

test('Fleet map: any vendor, a hot GPU, a node with no temperature', async () => {
  const fake = (rowsBy) => async (m, u, b) => {
    if (u.endsWith('/saved')) return { status: 200, body: { rows: rowsBy[b.name] || [], clock: null } };
    return { status: 200, body: { rows: rowsBy.inventory } };
  };
  const f = await M.fleet(fake({
    inventory: [
      { node: 'gaudi-1', site: 'onprem', region: 'us-east', vendor: 'gaudi', sku: 'HL-325L', devices: 8 },
      { node: 'mi-1', site: 'neo', region: 'eu', vendor: 'amd', sku: 'AMD Instinct MI300X', devices: 8 },
      { node: 'trn-1', site: 'aws', region: 'us-east-1', vendor: 'neuron', sku: 'Trainium2', devices: 16 },
    ],
    hottest_gpus: [{ node: 'mi-1', gpu: '5', hottest_c: 88 }, { node: 'mi-1', gpu: '0', hottest_c: 61 }],
  }));
  assert.deepEqual(f.vendors, ['amd', 'gaudi', 'neuron']);
  const mi = f.sites.find(s => s.site === 'neo').nodes[0];
  assert.equal(mi.state, 'hot'); assert.equal(mi.gpus[5].state, 'hot'); assert.equal(mi.gpus[0].state, 'ok');
  assert.equal(f.sites.find(s => s.site === 'aws').nodes[0].hottest_c, null);
  assert.deepEqual(f.totals, { nodes: 3, devices: 32, fault: 0, hot: 1 });
  assert.match(M.fleetHtml(f), /no temperature/);
});

test('Investigate: the query layer\'s own questions and saved queries, as Infrascry links', async () => {
  const v = await M.investigate(call);
  assert.deepEqual(v.questions.map(q => q.text), EXAMPLES);
  const runnable = listSaved().filter(s => !Object.values(s.params || {}).some(p => p.required)).map(s => s.name);
  assert.deepEqual(v.saved.map(s => s.name), runnable);
  assert.ok(!runnable.includes('gpu_blast_radius'), 'a query that needs a node and GPU is reached from Home, not listed bare');
  for (const s of v.saved) assert.equal(follow(s.href).status, 200, s.name);
  assert.equal(follow(v.questions[0].href).status, 200);
});

test('every value is escaped, and failures say which query failed', async () => {
  const evil = '<img src=x onerror=alert(1)>"\'&';
  const bad = (m, u, b) => (u.endsWith('/saved')
    ? { status: 200, body: { rows: b.name === 'critical_findings' ? [{ t: 1, severity: evil, command: evil, 'entity.type': evil, 'entity.id': evil, title: evil, action: evil }] : [] } }
    : { status: 200, body: { rows: [{ node: evil, site: evil, region: evil, vendor: evil, sku: evil, devices: 1 }], examples: [evil] } });
  const html = M.homeHtml(await M.home(bad)) + M.fleetHtml(await M.fleet(bad));
  assert.ok(!html.includes('<img'), 'no tag from the data'); assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;&amp;/);
  assert.equal(M.esc(null), '');
  await assert.rejects(M.home(() => ({ status: 400, body: { error: 'unknown dataset' } })), /saved query critical_findings: unknown dataset/);
  await assert.rejects(M.fleet(() => ({ status: 500, body: {} })), /query failed: status 500/);
  await assert.rejects(M.investigate(() => null), /did not list/);
  assert.throws(() => M.evidence('run', 'x'), /unknown kind/);
  assert.equal(M.evidence('saved', 'x', {}), '../infrascry/#saved=x');
  // an empty fleet: nothing needs a person, and the tiles say so
  const empty = await M.home(async () => ({ status: 200, body: { rows: [] } }));
  assert.equal(empty.tiles.find(t => t.id === 'attention').tone, 'ok'); assert.equal(empty.clock, null);
  assert.match(M.homeHtml(empty), /Nothing needs a person/);
});

// ---- the built page, run as a browser would with a minimal document --------------------------------------------------
function el(id) { return { id, value: '', hidden: false, textContent: '', innerHTML: '', className: '', dataset: {}, attrs: {}, files: [], focus() {}, setAttribute(k, x) { this.attrs[k] = x; }, removeAttribute(k) { delete this.attrs[k]; }, addEventListener(e, f) { (this.on ||= {})[e] = f; } }; }
function page({ fetch, localInit = {}, sessionInit = {}, hash = '', at = {} } = {}) {
  const html = build();
  const scripts = [...html.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)].map(m => m[1]);
  const ids = ['view', 'clock', 'srcbadge', 'src-server', 'src-file', 'srv', 'tok', 'win', 'lwin', 'lfrom', 'lto', 'from', 'to', 'go', 'file', 'srcmsg', 'askq', 'signin'];
  const els = Object.fromEntries(ids.map(i => [i, el(i)]));
  els.win.value = '86400';
  const links = VIEWS.map(v => Object.assign(el('a'), { dataset: { view: v.id } }));
  const modes = MODES.map(m => Object.assign(el('b'), { dataset: { mode: m.id } }));
  let submit = null;
  const mem = (init) => { const d = { ...init }; return { getItem: k => (k in d ? d[k] : null), setItem: (k, v) => { d[k] = String(v); }, removeItem: k => { delete d[k]; }, d }; };
  const location = Object.assign({ hash, origin: 'https://hardikashah-eng.github.io', href: '' }, at);
  const document = {
    getElementById: id => (id === 'askform' ? (els.view.dataset.view === 'investigate' ? { addEventListener: (_, f) => { submit = f; } } : null) : els[id] || null),
    querySelectorAll: sel => (sel === '.modes button' ? modes : links),
  };
  const listeners = {};
  const win = { addEventListener: (e, f) => { listeners[e] = f; }, localStorage: mem(localInit), sessionStorage: mem(sessionInit), location };
  const ctx = vm.createContext({ window: win, document, location, fetch: fetch || (() => Promise.reject(new Error('no network in this test'))), URL, URLSearchParams, structuredClone, Date, Math, JSON, Object, Array, Number, String, Set, Map, Promise, Error, setTimeout });
  for (const s of scripts) vm.runInContext(s, ctx);
  return { els, links, modes, listeners, location, win, P: win.StudioPage, submit: () => submit };
}
const settle = () => new Promise(r => setTimeout(r, 0));

test('the built page: up to date, sample data labelled as such, three views from the bundled engine', async () => {
  const html = build();
  assert.equal(fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8'), html, 'dist/studio/index.html is out of date: npm run build in fleetops/');
  assert.ok(html.includes(`content="${CSP}"`)); assert.match(CSP, /connect-src https: http:\/\/localhost:\* http:\/\/127\.0\.0\.1:\*;/, 'only the server the person types in');
  // no demo wording in what the page shows or the model writes (the bundled engine's own code comments aside)
  assert.doesNotMatch(studioHtml({ scripts: [] }).replace(/<script>[\s\S]*?<\/script>/g, ''), /demo/i, 'the bundled fleet is called sample data');
  assert.doesNotMatch(modelScript(), /demo/i);
  assert.match(modelScript(), /^window\.StudioModel = /);
  assert.throws(() => studioHtml({ scripts: ['x</script>'] }), /closing script tag/);
  assert.deepEqual(MODES.map(m => m.id), ['sample', 'live', 'history', 'offline']); assert.deepEqual(WINDOWS.map(w => w[0]), [3600, 86400, 604800]);
  const p = page();
  await settle(); await settle();
  assert.equal(p.els.srcbadge.textContent, 'Sample data'); assert.match(p.els.srcmsg.textContent, /bundled synthetic fleet .* Connect your fleetops/);
  assert.equal(p.els.view.dataset.view, 'home'); assert.match(p.els.view.innerHTML, /Needs a person/); assert.match(p.els.clock.textContent, /^as of 2026-12-01 01:40 UTC$/);
  assert.match(p.els.view.innerHTML, /source=sample/, 'evidence opens Infrascry on the sample too');
  assert.equal(p.links[0].attrs['aria-current'], 'page'); assert.equal(p.modes[0].attrs['aria-pressed'], 'true');
  p.location.hash = '#fleet'; await p.listeners.hashchange();
  assert.equal(p.els.view.dataset.view, 'fleet'); assert.match(p.els.view.innerHTML, /data-node="sd-gpu-01"/);
  p.location.hash = '#investigate'; await p.listeners.hashchange();
  assert.match(p.els.view.innerHTML, /Questions to start with/);
  p.els.askq.value = ' Hottest GPUs '; p.submit()({ preventDefault() {} });
  assert.equal(p.location.href, '../infrascry/#ask=Hottest+GPUs&source=sample');
  p.location.hash = '#nope'; await p.listeners.hashchange(); assert.equal(p.els.view.dataset.view, 'home');
  assert.equal(NAME, 'Intelligence Studio');
});

test('Live and History: queries go to your server with the token, over the chosen window; links carry no token', async () => {
  const seen = [];
  const fetch = async (url, o) => {
    seen.push({ url, o });
    const u = new URL(url), r = answer(store, o.method, u.pathname + u.search, o.body || '', { hideStore: true });
    return { status: r.status, text: async () => r.body };
  };
  const p = page({ fetch });
  await settle();
  await p.P.setMode('live');
  assert.equal(p.els.view.dataset.view, 'waiting', 'nothing is fetched before Connect'); assert.equal(seen.length, 0);
  assert.equal(p.els.srcbadge.textContent, 'Live · not connected'); assert.equal(p.els.clock.textContent, '', 'no time from another source');
  assert.equal(p.els['src-server'].hidden, false); assert.equal(p.els.lwin.hidden, false); assert.equal(p.els.lfrom.hidden, true);
  p.els.srv.value = 'ftp://x'; await p.P.connect(); assert.match(p.els.srcmsg.textContent, /scheme:\/\/host/);
  p.els.srv.value = 'https://fleetops.example.com/'; p.els.tok.value = ' s3cret '; p.els.win.value = '3600';
  const before = Date.now() / 1000;
  await p.P.connect();
  assert.equal(p.els.tok.value, '', 'the token field is cleared');
  assert.equal(p.win.sessionStorage.d.fo_token, 's3cret'); assert.equal(p.win.localStorage.d.fo_token, undefined, 'the token stays in this tab');
  assert.equal(p.win.localStorage.d.studio_base, 'https://fleetops.example.com');
  assert.deepEqual([p.win.sessionStorage.d.is_mode, p.win.sessionStorage.d.is_base], ['connect', 'https://fleetops.example.com'], 'Infrascry finds the same server');
  assert.ok(seen.length >= 6 && seen.every(s => s.url.startsWith('https://fleetops.example.com/api/fleet-query') && s.o.headers.authorization === 'Bearer s3cret'));
  const body = JSON.parse(seen[0].o.body);
  assert.ok(Math.abs(body.scope.to - before) < 5 && body.scope.to - body.scope.from === 3600, 'the last hour, up to now');
  assert.equal(p.els.srcbadge.textContent, 'Live · fleetops.example.com · last hour'); assert.equal(p.els.clock.textContent, 'last hour');
  assert.match(p.els.view.innerHTML, /source=connect&amp;scopeTime=live%3A3600/); assert.doesNotMatch(p.els.view.innerHTML, /s3cret/);
  // History: a range you pick, checked before anything is sent
  await p.P.setMode('history');
  assert.equal(p.els.lfrom.hidden, false); assert.equal(p.els.lwin.hidden, true);
  p.els.srv.value = 'https://fleetops.example.com'; p.els.from.value = '2026-12-01T02:00'; p.els.to.value = '2026-12-01T01:00';
  seen.length = 0; await p.P.connect(); assert.match(p.els.srcmsg.textContent, /From before To/); assert.equal(seen.length, 0);
  p.els.from.value = '2025-01-01T00:00'; p.els.to.value = '2026-12-01T00:00'; await p.P.connect(); assert.match(p.els.srcmsg.textContent, /400 days/);
  p.els.from.value = '2026-11-25T00:00'; p.els.to.value = '2026-12-01T02:00'; await p.P.connect();
  const hb = JSON.parse(seen[0].o.body);
  assert.deepEqual(hb.scope, { from: Date.parse('2026-11-25T00:00Z') / 1000, to: Date.parse('2026-12-01T02:00Z') / 1000 });
  assert.equal(seen[0].o.headers.authorization, 'Bearer s3cret', 'the token of this tab is reused');
  assert.equal(p.els.srcbadge.textContent, 'History · fleetops.example.com'); assert.match(p.els.view.innerHTML, /Needs a person/);
  assert.match(p.els.view.innerHTML, /scopeTime=custom&amp;scopeFrom=2026-11-25T00%3A00&amp;scopeTo=2026-12-01T02%3A00/);
  // a reload in the same tab comes back to the same server; a new tab (no token) waits for Connect
  const again = page({ fetch, localInit: p.win.localStorage.d, sessionInit: p.win.sessionStorage.d });
  await settle(); await settle(); assert.equal(again.P.state.ready, true);
  const fresh = page({ fetch, localInit: p.win.localStorage.d });
  await settle(); assert.equal(fresh.els.view.dataset.view, 'waiting');
  // back to the sample: Infrascry links say so, and nothing goes to the server
  seen.length = 0; await p.P.setMode('sample');
  assert.equal(seen.length, 0); assert.equal(p.els.srcbadge.textContent, 'Sample data'); assert.equal(p.win.sessionStorage.d.is_mode, 'demo');
});

test('errors say what to fix: an unreachable server or CORS, a refused token, a failing query', async () => {
  const p = page({ fetch: async () => { throw new TypeError('Failed to fetch'); } });
  await settle(); await p.P.setMode('live');
  p.els.srv.value = 'https://fleetops.example.com'; await p.P.connect();
  assert.equal(p.els.view.dataset.view, 'error');
  assert.match(p.els.view.textContent, /Could not reach https:\/\/fleetops\.example\.com\. .*fleetops serve --cors-origin https:\/\/hardikashah-eng\.github\.io\./);
  const q = page({ fetch: async () => ({ status: 401, text: async () => 'unauthorized' }) });
  await settle(); await q.P.setMode('live'); q.els.srv.value = 'http://localhost:9400'; await q.P.connect();
  assert.match(q.els.view.textContent, /refused the token \(HTTP 401\)\. Use a token with the read role: fleetops token create/);
  const r = page({ fetch: async () => ({ status: 400, text: async () => JSON.stringify({ error: 'unknown dataset: finding' }) }) });
  await settle(); await r.P.setMode('history'); r.els.srv.value = 'http://127.0.0.1:9400'; r.els.from.value = '2026-11-01T00:00'; r.els.to.value = '2026-11-02T00:00'; await r.P.connect();
  assert.match(r.els.view.textContent, /This view could not be computed: saved query critical_findings: unknown dataset: finding/);
});

test('Offline file: a snapshot read in the page; a bad file says how to make one; nothing is fetched', async () => {
  let fetched = 0;
  const p = page({ fetch: async () => { fetched++; return { status: 500, text: async () => '' }; } });
  await settle(); await p.P.setMode('offline');
  assert.equal(p.els.view.dataset.view, 'waiting'); assert.equal(p.els['src-file'].hidden, false); assert.match(p.els.srcmsg.textContent, /fleetops query snapshot/);
  p.els.file.files = [{ name: 'bad.json', size: 10, text: async () => '{"records":[]}' }];
  await p.P.openFile();
  assert.match(p.els.srcmsg.textContent, /^The file was not loaded: .*Make one with fleetops query snapshot --store DIR --from T --to T --out FILE\.$/);
  p.els.file.files = [{ name: 'big.json', size: 11 * 1024 * 1024, text: async () => '' }];
  await p.P.openFile(); assert.match(p.els.srcmsg.textContent, /over 10 MiB/);
  const snap = makeSnapshot(store, Date.parse('2026-11-20T00:00:00Z') / 1000, Date.parse('2026-12-02T00:00:00Z') / 1000);
  p.els.file.files = [{ name: 'fleet-nov.json', size: 1000, text: async () => JSON.stringify(snap) }];
  await p.P.openFile();
  assert.equal(p.els.srcbadge.textContent, 'Offline · fleet-nov.json'); assert.match(p.els.srcmsg.textContent, /datasets, read in this tab, never uploaded/);
  assert.match(p.els.view.innerHTML, /Needs a person/); assert.match(p.els.view.innerHTML, /source=offline/);
  p.location.hash = '#fleet'; await p.listeners.hashchange(); assert.match(p.els.view.innerHTML, /data-node="sd-gpu-01"/);
  assert.equal(fetched, 0, 'an offline file never reaches a server');
  // choosing Offline again starts from no file
  await p.P.setMode('sample'); await p.P.setMode('offline'); assert.equal(p.els.view.dataset.view, 'waiting');
});

test('Infrascry opens on the source a Studio link names', () => {
  const infra = fs.readFileSync(path.join(ROOT, 'dist/infrascry/index.html'), 'utf8');
  assert.match(infra, /get\('source'\)/);
  assert.match(infra, /LINK==='offline'\?'offline':LINK==='sample'\?'demo'/);
  assert.match(infra, /Open the snapshot file you opened in Intelligence Studio/);
});

test('served by fleetops serve with sign-in (OIDC): Live on this server, no token, a 401 offers Sign in, a 403 names the groups', async () => {
  const seen = [];
  let status = 401;
  const fetch = async (url, o) => {
    seen.push({ url, o });
    if (status !== 200) return { status, text: async () => 'sign in' };
    const u = new URL(url), r = answer(store, o.method, u.pathname + u.search, o.body || '', { hideStore: true });
    return { status: r.status, text: async () => r.body };
  };
  const at = { origin: 'https://fleetops.example.com', protocol: 'https:', pathname: '/studio/', search: '?source=self' };
  const p = page({ fetch, at });
  await settle(); await settle();
  assert.equal(p.P.state.mode, 'live'); assert.equal(p.P.state.base, 'https://fleetops.example.com'); assert.equal(p.P.state.ready, true, '?source=self: Live on this server');
  assert.ok(seen.length && seen.every(s => s.url.startsWith('https://fleetops.example.com/api/fleet-query') && !s.o.headers.authorization), 'no token: the session cookie (same origin) is the credential');
  assert.match(p.els.view.textContent, /^Sign in to see this view: https:\/\/fleetops\.example\.com has no session/);
  assert.equal(p.els.signin.hidden, false); assert.equal(p.els.signin.textContent, 'Sign in');
  assert.equal(p.els.signin.href, 'https://fleetops.example.com/auth/login?return=%2Fstudio%2F%3Fsource%3Dself');
  status = 200; seen.length = 0; await p.P.show();
  assert.match(p.els.view.innerHTML, /Needs a person/); assert.equal(p.els.signin.textContent, 'Sign out'); assert.equal(p.els.signin.href, 'https://fleetops.example.com/auth/logout');
  assert.match(p.els.srcmsg.textContent, /signed in\)/);
  status = 403; await p.P.show();
  assert.match(p.els.view.textContent, /none of your groups has the read role/);
  // a token typed in still wins, and the Sign in link goes away
  status = 200; p.els.srv.value = 'https://fleetops.example.com'; p.els.tok.value = 'fo_x'; seen.length = 0; await p.P.connect();
  assert.equal(seen[0].o.headers.authorization, 'Bearer fo_x'); assert.equal(p.els.signin.hidden, true);
  // on the Pages site (another origin) nothing changes: no Sign in, a refused token says so
  const q = page({ fetch: async () => ({ status: 401, text: async () => '' }) });
  await settle(); await q.P.setMode('live'); q.els.srv.value = 'https://fleetops.example.com'; await q.P.connect();
  assert.match(q.els.view.textContent, /refused the token/); assert.equal(q.els.signin.hidden, true);
});
