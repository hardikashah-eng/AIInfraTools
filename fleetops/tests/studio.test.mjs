// Intelligence Studio: its three views computed from the fleet query layer on the demo fleet, every link in them a
// query that runs, every value escaped, and the built page (engine + model + shell) working in a bare context.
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
import * as M from '../src/studio/model.mjs';
import { CSP, VIEWS, studioHtml, NAME } from '../src/studio/page.mjs';
import { build, OUT, modelScript } from '../build-studio.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const store = new MemStore();
loadRecords(store, JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/query/fleet.json'), 'utf8')).records);
const call = (m, u, b) => { const r = answer(store, m, u, b == null ? '' : JSON.stringify(b), { hideStore: true }); return { status: r.status, body: JSON.parse(r.body) }; };
// a link into Infrascry → the request Infrascry makes for it, answered on the same store
function follow(href) {
  assert.ok(href.startsWith(M.INFRASCRY + '#'), href);
  const h = new URLSearchParams(href.slice(href.indexOf('#') + 1));
  if (h.get('saved')) return call('POST', '/api/fleet-query/saved', { name: h.get('saved'), params: JSON.parse(h.get('p') || '{}') });
  if (h.get('q')) return call('POST', '/api/fleet-query', { query: h.get('q') });
  if (h.get('ask')) return call('POST', '/api/fleet-query/ask', { question: h.get('ask') });
  throw new Error(`no query in ${href}`);
}

test('Home: tiles and top actions from the demo fleet, each with evidence that runs in Infrascry', () => {
  const h = M.home(call);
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

test('Fleet map: sites, nodes and GPUs by state; a faulting node missing from inventory is shown, not dropped', () => {
  const f = M.fleet(call);
  assert.deepEqual(f.sites.map(s => s.site), ['neo', 'sd', 'not in inventory']);
  assert.deepEqual(f.totals, { nodes: 4, devices: 10, fault: 2, hot: 0 });
  assert.deepEqual(f.vendors, ['nvidia']);
  const sd1 = f.sites[1].nodes.find(n => n.node === 'sd-gpu-01');
  assert.equal(sd1.state, 'fault'); assert.equal(sd1.faults, 3); assert.equal(sd1.gpus.length, 4); assert.equal(sd1.hottest_c, 76);
  const lost = f.sites[2].nodes[0];
  assert.deepEqual([lost.node, lost.inInventory, lost.state], ['lost-node', false, 'fault']);
  for (const n of f.sites.flatMap(s => s.nodes)) assert.equal(follow(n.href).status, 200, n.href);
});

test('Fleet map: any vendor, a hot GPU, a node with no temperature', () => {
  const fake = (rowsBy) => (m, u, b) => {
    if (u.endsWith('/saved')) return { status: 200, body: { rows: rowsBy[b.name] || [], clock: null } };
    return { status: 200, body: { rows: rowsBy.inventory } };
  };
  const f = M.fleet(fake({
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

test('Investigate: the query layer\'s own questions and saved queries, as Infrascry links', () => {
  const v = M.investigate(call);
  assert.deepEqual(v.questions.map(q => q.text), EXAMPLES);
  const runnable = listSaved().filter(s => !Object.values(s.params || {}).some(p => p.required)).map(s => s.name);
  assert.deepEqual(v.saved.map(s => s.name), runnable);
  assert.ok(!runnable.includes('gpu_blast_radius'), 'a query that needs a node and GPU is reached from Home, not listed bare');
  for (const s of v.saved) assert.equal(follow(s.href).status, 200, s.name);
  assert.equal(follow(v.questions[0].href).status, 200);
});

test('every value is escaped, and failures say which query failed', () => {
  const evil = '<img src=x onerror=alert(1)>"\'&';
  const bad = (m, u, b) => (u.endsWith('/saved')
    ? { status: 200, body: { rows: b.name === 'critical_findings' ? [{ t: 1, severity: evil, command: evil, 'entity.type': evil, 'entity.id': evil, title: evil, action: evil }] : [] } }
    : { status: 200, body: { rows: [{ node: evil, site: evil, region: evil, vendor: evil, sku: evil, devices: 1 }], examples: [evil] } });
  const html = M.homeHtml(M.home(bad)) + M.fleetHtml(M.fleet(bad));
  assert.ok(!html.includes('<img'), 'no tag from the data'); assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;&quot;&#39;&amp;/);
  assert.equal(M.esc(null), '');
  assert.throws(() => M.home(() => ({ status: 400, body: { error: 'unknown dataset' } })), /saved query critical_findings: unknown dataset/);
  assert.throws(() => M.fleet(() => ({ status: 500, body: {} })), /query failed: status 500/);
  assert.throws(() => M.investigate(() => null), /did not list/);
  assert.throws(() => M.evidence('run', 'x'), /unknown kind/);
  assert.equal(M.evidence('saved', 'x', {}), '../infrascry/#saved=x');
  // an empty fleet: nothing needs a person, and the tiles say so
  const empty = M.home((m, u) => ({ status: 200, body: { rows: [] } }));
  assert.equal(empty.tiles.find(t => t.id === 'attention').tone, 'ok'); assert.equal(empty.clock, null);
  assert.match(M.homeHtml(empty), /Nothing needs a person/);
});

test('the built page: up to date, offline, and its three views render from the bundled engine', () => {
  const html = build();
  assert.equal(fs.existsSync(OUT) && fs.readFileSync(OUT, 'utf8'), html, 'dist/studio/index.html is out of date: npm run build in fleetops/');
  assert.ok(html.includes(`content="${CSP}"`)); assert.doesNotMatch(CSP, /connect-src/, 'it fetches nothing');
  assert.match(html, /Demo · synthetic fleet/);
  assert.match(modelScript(), /^window\.StudioModel = /);
  assert.throws(() => studioHtml({ scripts: ['x</script>'] }), /closing script tag/);
  // run the page's scripts as a browser would, with a minimal document
  const scripts = [...html.matchAll(/<script>\n([\s\S]*?)\n<\/script>/g)].map(m => m[1]);
  assert.equal(scripts.length, 3);
  const els = { view: { innerHTML: '', textContent: '', dataset: {} }, clock: { textContent: '' } };
  const listeners = {}, links = VIEWS.map(v => ({ dataset: { view: v.id }, attrs: {}, setAttribute(k, x) { this.attrs[k] = x; }, removeAttribute(k) { delete this.attrs[k]; } }));
  let submit = null;
  const location = { hash: '' };
  const document = {
    getElementById: id => (id === 'askform' && els.view.dataset.view === 'investigate' ? { addEventListener: (_, f) => { submit = f; } } : id === 'askq' ? { value: ' Hottest GPUs ' } : els[id] || null),
    querySelectorAll: () => links,
  };
  const win = { addEventListener: (e, f) => { listeners[e] = f; } };
  const ctx = vm.createContext({ window: win, document, location, URL, URLSearchParams, structuredClone, Date, Math, JSON, Object, Array, Number, String, Set, Map });
  win.location = location;
  for (const s of scripts) vm.runInContext(s, ctx);
  assert.equal(els.view.dataset.view, 'home'); assert.match(els.view.innerHTML, /Needs a person/); assert.match(els.clock.textContent, /^as of 2026-12-01 01:40 UTC$/);
  assert.equal(links[0].attrs['aria-current'], 'page');
  location.hash = '#fleet'; listeners.hashchange();
  assert.equal(els.view.dataset.view, 'fleet'); assert.match(els.view.innerHTML, /data-node="sd-gpu-01"/);
  location.hash = '#investigate'; listeners.hashchange();
  assert.match(els.view.innerHTML, /Questions to start with/);
  submit({ preventDefault() {} });
  assert.equal(location.href, '../infrascry/#ask=Hottest+GPUs');
  location.hash = '#nope'; listeners.hashchange(); assert.equal(els.view.dataset.view, 'home');
  assert.equal(NAME, 'Intelligence Studio');
});
