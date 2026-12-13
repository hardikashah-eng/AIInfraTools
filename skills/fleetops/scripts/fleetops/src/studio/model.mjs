// Intelligence Studio: the model behind its three views, computed from the fleet query layer (the same routes
// Infrascry, `fleetops serve` and agents use). Nothing here touches the DOM or the network: `call(method, url, body)`
// answers the /api/fleet-query routes ({ status, body } with body parsed, or a promise of it), so the page runs it on
// the bundled sample fleet or an offline snapshot in memory, or against your own `fleetops serve` (live or history),
// and the tests run it on a store. Every number shown links to the saved query or question that gives it in Infrascry,
// on the same source and window, so a reviewer can check it.
//
// opts (all optional): scope { from, to } (epoch s) sent with every query, so the views cover that window (live: the
// last hour or day; history: a range you pick); label, the window in words for the tiles ("last 24 hours");
// link { source, scopeTime, scopeFrom, scopeTo }, carried into every Infrascry link (never a token).
//
//   Home         what needs a person now: tiles, then the top actions, each with its evidence
//   Fleet map    sites → nodes → GPUs, any vendor, coloured by faults and temperature
//   Investigate  plain-English questions and saved queries, opened in Infrascry
//
// Bundled into the Studio page by build-studio.mjs, so: no imports, and only exported functions and consts.

export const QUERY = '/api/fleet-query';
// where Infrascry lives relative to the Studio on the Pages site (studio/ and infrascry/ are siblings)
export const INFRASCRY = '../infrascry/';

export const HOT_C = 80;               // a GPU at or above this is hot (°C); most accelerators throttle in the high 80s
export const TTFT_TARGET_S = 1;        // the p99 time-to-first-token target the Home tile counts against

const evidenceLink = (...a) => evidence(...a);
// where Studio's data comes from, as Infrascry names it in a link: the bundled sample, your server, or a local file
export const SOURCES = ['sample', 'connect', 'offline'];
// the link fields Infrascry reads; anything else in `link` (a token, a server address) never goes into a URL
const LINK_FIELDS = ['source', 'scopeTime', 'scopeFrom', 'scopeTo'];

// links into Infrascry: a saved query (with parameters), a question, or a query's text, on the same source and window
export function evidence(kind, value, params, link) {
  const h = new URLSearchParams();
  if (kind === 'saved') { h.set('saved', value); if (params && Object.keys(params).length) h.set('p', JSON.stringify(params)); }
  else if (kind === 'ask') h.set('ask', value);
  else if (kind === 'q') h.set('q', value);
  else throw new Error(`evidence: unknown kind ${kind}`);
  if (link && link.source !== undefined && !SOURCES.includes(link.source)) throw new Error(`evidence: unknown source ${link.source}`);
  for (const k of LINK_FIELDS) if (link && link[k] != null && link[k] !== '') h.set(k, String(link[k]));
  return `${INFRASCRY}#${h.toString()}`;
}

const scoped = (body, opts) => (opts && opts.scope ? Object.assign(body, { scope: opts.scope }) : body);
async function rows(call, name, params, opts) {
  const r = await call('POST', `${QUERY}/saved`, scoped({ name, params: params || {} }, opts));
  if (!r || r.status !== 200) throw new Error(`saved query ${name}: ${r && r.body && r.body.error || `status ${r && r.status}`}`);
  return r.body;
}
async function query(call, text, opts) {
  const r = await call('POST', QUERY, scoped({ query: text }, opts));
  if (!r || r.status !== 200) throw new Error(`query failed: ${r && r.body && r.body.error || `status ${r && r.status}`}`);
  return r.body;
}
// the window in words: the selected one, or the saved query's own
const span = (opts, own) => (opts && opts.label ? opts.label : own);

const SEV_RANK = { critical: 0, high: 1, warning: 2, note: 3 };
const sum = (xs, f) => xs.reduce((n, x) => n + (Number(f(x)) || 0), 0);

// ---- Home ---------------------------------------------------------------------------------------------------------
export async function home(call, opts = {}) {
  const evidence = (k, v, p) => evidenceLink(k, v, p, opts.link);
  const findings = await rows(call, 'critical_findings', { since: '7d', limit: 50 }, opts);
  const faults = await rows(call, 'gpu_faults_by_node', { since: '24h' }, opts);
  const ttft = await rows(call, 'pools_over_ttft', { target_s: TTFT_TARGET_S, since: '24h' }, opts);
  const spend = await rows(call, 'gateway_spend_by_model', { since: '7d' }, opts);
  const jobs = await rows(call, 'failed_jobs_by_cause', { since: '7d' }, opts);
  const inv = await query(call, 'FROM inventory | SUMMARIZE devices = max(devices) BY node', opts);
  const gpus = sum(inv.rows, r => r.devices);

  const tiles = [
    { id: 'attention', label: 'Needs a person', value: findings.rows.length, unit: 'findings', tone: findings.rows.some(r => r.severity === 'critical') ? 'bad' : findings.rows.length ? 'warn' : 'ok',
      detail: `${findings.rows.filter(r => r.severity === 'critical').length} critical · ${findings.rows.filter(r => r.severity === 'high').length} high, ${span(opts, 'last 7 days')}`, href: evidence('saved', 'critical_findings') },
    { id: 'faults', label: 'GPU hard faults', value: sum(faults.rows, r => r.faults), unit: 'faults', tone: faults.rows.length ? 'bad' : 'ok',
      detail: `on ${faults.rows.length} node${faults.rows.length === 1 ? '' : 's'}, ${span(opts, 'last 24 hours')}`, href: evidence('saved', 'gpu_faults_by_node') },
    { id: 'ttft', label: `Pools over ${TTFT_TARGET_S} s TTFT p99`, value: ttft.rows.length, unit: 'pools', tone: ttft.rows.length ? 'warn' : 'ok',
      detail: ttft.rows.length ? `worst ${ttft.rows[0].pool}: ${ttft.rows[0].worst_ttft_p99_s} s` : `every pool under target, ${span(opts, 'last 24 hours')}`, href: evidence('saved', 'pools_over_ttft', { target_s: TTFT_TARGET_S }) },
    { id: 'spend', label: 'Gateway spend', value: Math.round(sum(spend.rows, r => r.spend_usd)), unit: 'USD', tone: 'info',
      detail: spend.rows.length ? `top model ${spend.rows[0].model}, ${span(opts, 'last 7 days')}` : 'no gateway records', href: evidence('saved', 'gateway_spend_by_model') },
    { id: 'jobs', label: 'Failed jobs', value: sum(jobs.rows, r => r.jobs), unit: 'jobs', tone: jobs.rows.some(r => r.cause === 'device') ? 'bad' : jobs.rows.length ? 'warn' : 'ok',
      detail: jobs.rows.length ? jobs.rows.map(r => `${r.jobs} ${r.cause}`).join(' · ') : `none, ${span(opts, 'last 7 days')}`, href: evidence('saved', 'failed_jobs_by_cause') },
    { id: 'gpus', label: 'Accelerators seen', value: gpus, unit: 'devices', tone: 'info', detail: `on ${inv.rows.length} node${inv.rows.length === 1 ? '' : 's'} in inventory`, href: evidence('q', 'FROM inventory | SUMMARIZE devices = max(devices) BY node, site, vendor, sku | SORT site, node') },
  ];

  // the actions: each finding's own action first (most severe, newest), then what the facts say on their own
  const actions = findings.rows.slice().sort((a, b) => (SEV_RANK[a.severity] ?? 9) - (SEV_RANK[b.severity] ?? 9) || b.t - a.t).map(f => ({
    severity: f.severity, title: f.title, action: f.action, entity: `${f['entity.type']} ${f['entity.id']}`, source: f.command, t: f.t,
    href: f['entity.type'] === 'gpu' && /^[^/]+\/[^/]+$/.test(f['entity.id'])
      ? evidence('saved', 'gpu_blast_radius', { node: f['entity.id'].split('/')[0], gpu: f['entity.id'].split('/')[1] })
      : evidence('saved', 'critical_findings'),
  }));
  const covered = new Set(findings.rows.map(f => String(f['entity.id']).split('/')[0]));
  for (const n of faults.rows) if (!covered.has(n.node)) actions.push({ severity: 'high', title: `${n.faults} hard fault${n.faults === 1 ? '' : 's'} on ${n.node} (${n.codes} code${n.codes === 1 ? '' : 's'})`,
    action: `see the workloads on ${n.node} at each fault before draining it`, entity: `node ${n.node}`, source: 'gpu_faults_by_node', t: n.last,
    href: evidence('q', `FROM log | SINCE 24h | WHERE node = "${n.node.replace(/["\\]/g, '')}" AND severity = "hard" | FOLLOW holder AS h | SELECT t, code, h.gpu, h.pod, h.job, h.certainty | SORT t`) });
  for (const p of ttft.rows) if (!covered.has(p.pool)) actions.push({ severity: 'warning', title: `${p.pool}: TTFT p99 up to ${p.worst_ttft_p99_s} s in ${p.windows_over} windows`,
    action: `ask when it degraded and whether concurrency or context length moved with it`, entity: `pool ${p.pool}`, source: 'pools_over_ttft', t: p.last,
    href: evidence('ask', `When did TTFT degrade in ${p.pool}, and was it concurrency or context length?`) });
  return { tiles, actions: actions.slice(0, 8), clock: findings.clock || faults.clock || null };
}

// ---- Fleet map ----------------------------------------------------------------------------------------------------
export async function fleet(call, opts = {}) {
  const evidence = (k, v, p) => evidenceLink(k, v, p, opts.link);
  const inv = await query(call, 'FROM inventory | SUMMARIZE devices = max(devices), last = max(t) BY node, site, region, vendor, sku | SORT site, node', opts);
  const hot = await rows(call, 'hottest_gpus', { since: '24h', limit: 1000 }, opts);
  const faults = await rows(call, 'gpu_faults_by_node', { since: '24h' }, opts);
  const faultBy = new Map(faults.rows.map(r => [r.node, r]));
  const temps = new Map();
  for (const r of hot.rows) { if (!temps.has(r.node)) temps.set(r.node, new Map()); temps.get(r.node).set(String(r.gpu), r.hottest_c); }
  const sites = new Map();
  const nodeOf = (n, inInventory) => {
    const f = faultBy.get(n.node), t = temps.get(n.node) || new Map();
    const count = Math.max(Number(n.devices) || 0, t.size);
    const gpus = Array.from({ length: count }, (_, i) => { const c = t.get(String(i)); return { gpu: String(i), hottest_c: c ?? null, state: c != null && c >= HOT_C ? 'hot' : 'ok' }; });
    const hottest = t.size ? Math.max(...t.values()) : null;
    return { node: n.node, vendor: n.vendor || 'unknown', sku: n.sku || 'unknown', devices: count, inInventory, faults: f ? f.faults : 0, hottest_c: hottest,
      state: f ? 'fault' : hottest != null && hottest >= HOT_C ? 'hot' : 'ok', gpus,
      href: evidence('q', `FROM device | SINCE 24h | WHERE node = "${String(n.node).replace(/["\\]/g, '')}" | SUMMARIZE hottest_c = max(tempC), sm = avg(sm), power_w = avg(powerW) BY gpu | SORT gpu`) };
  };
  for (const n of inv.rows) {
    const key = n.site || 'unknown';
    if (!sites.has(key)) sites.set(key, { site: key, region: n.region || '', nodes: [] });
    sites.get(key).nodes.push(nodeOf(n, true));
  }
  // a node with faults and no inventory record is a gap worth seeing, not something to drop
  const known = new Set(inv.rows.map(r => r.node));
  const missing = faults.rows.filter(r => !known.has(r.node)).map(r => nodeOf({ node: r.node }, false));
  if (missing.length) sites.set('not in inventory', { site: 'not in inventory', region: '', nodes: missing });
  const all = [...sites.values()].flatMap(s => s.nodes);
  const vendors = [...new Set(all.filter(n => n.inInventory).map(n => n.vendor))].sort();
  return { sites: [...sites.values()], vendors, totals: { nodes: all.length, devices: sum(all, n => n.devices), fault: all.filter(n => n.state === 'fault').length, hot: all.filter(n => n.state === 'hot').length }, hotC: HOT_C };
}

// ---- Investigate --------------------------------------------------------------------------------------------------
export async function investigate(call, opts = {}) {
  const evidence = (k, v, p) => evidenceLink(k, v, p, opts.link);
  const ex = await call('GET', `${QUERY}/ask`), saved = await call('GET', `${QUERY}/saved`);
  if (!ex || ex.status !== 200 || !saved || saved.status !== 200) throw new Error('the query layer did not list its questions');
  return {
    questions: ex.body.examples.map(q => ({ text: q, href: evidence('ask', q) })),
    saved: saved.body.filter(s => !Object.values(s.params || {}).some(p => p.required)).map(s => ({ name: s.name, description: s.description, href: evidence('saved', s.name) })),
  };
}

// ---- HTML for each view: strings, every value escaped (the page sets them with innerHTML) ---------------------------
export const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => (typeof n === 'number' ? n.toLocaleString('en-US') : esc(n));
const when = t => (t ? new Date(t * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '');

export function homeHtml(h) {
  const tiles = h.tiles.map(t => `<a class="tile ${esc(t.tone)}" href="${esc(t.href)}" data-tile="${esc(t.id)}"><span class="tl">${esc(t.label)}</span><b>${fmt(t.value)}</b> <span class="u">${esc(t.unit)}</span><span class="td">${esc(t.detail)}</span></a>`).join('');
  const acts = h.actions.length ? h.actions.map((a, i) => `<li class="act ${esc(a.severity)}"><span class="n">${i + 1}</span><div><span class="sev">${esc(a.severity)}</span> <b>${esc(a.title)}</b><p>${esc(a.action)}</p>` +
    `<small>${esc(a.entity)} · from ${esc(a.source)}${a.t ? ` · ${esc(when(a.t))}` : ''} · <a href="${esc(a.href)}">evidence in Infrascry</a></small></div></li>`).join('') : '<li class="act ok">Nothing needs a person.</li>';
  return `<section class="tiles">${tiles}</section><h2>Top actions</h2><ol class="acts">${acts}</ol>` +
    `<p class="note">Studio proposes; a person approves. Actions that change the fleet go through gpu-health's approval queue and fleetops' dry runs, never from this page.</p>`;
}

export function fleetHtml(f) {
  const head = `<p class="sum"><b>${fmt(f.totals.nodes)}</b> nodes · <b>${fmt(f.totals.devices)}</b> accelerators · vendors: ${f.vendors.map(v => `<span class="chip">${esc(v)}</span>`).join(' ') || '–'} · ` +
    `<span class="key fault">fault</span> ${fmt(f.totals.fault)} · <span class="key hot">≥ ${fmt(f.hotC)} °C</span> ${fmt(f.totals.hot)}</p>`;
  const sites = f.sites.map(s => `<section class="site"><h3>${esc(s.site)}${s.region ? ` <small>${esc(s.region)}</small>` : ''}</h3><div class="nodes">` +
    s.nodes.map(n => `<a class="node ${esc(n.state)}" href="${esc(n.href)}" data-node="${esc(n.node)}"><b>${esc(n.node)}</b><small>${esc(n.vendor)} · ${esc(n.sku)}</small>` +
      `<span class="gpus">${n.gpus.map(g => `<i class="g ${esc(g.state)}" title="GPU ${esc(g.gpu)}${g.hottest_c != null ? `: ${esc(g.hottest_c)} °C` : ''}"></i>`).join('')}</span>` +
      `<small>${n.faults ? `${fmt(n.faults)} hard fault${n.faults === 1 ? '' : 's'} · ` : ''}${n.hottest_c != null ? `hottest ${fmt(n.hottest_c)} °C` : 'no temperature'}${n.inInventory ? '' : ' · no inventory record'}</small></a>`).join('') +
    '</div></section>').join('');
  return head + sites;
}

export function investigateHtml(v) {
  return '<form id="askform" class="ask"><input id="askq" name="q" autocomplete="off" placeholder="Ask about the fleet: Which pools have the worst TTFT?"><button class="btn">Ask in Infrascry</button></form>' +
    `<h2>Questions to start with</h2><ul class="qs">${v.questions.map(q => `<li><a href="${esc(q.href)}">${esc(q.text)}</a></li>`).join('')}</ul>` +
    `<h2>Saved queries</h2><ul class="saved">${v.saved.map(s => `<li><a href="${esc(s.href)}"><code>${esc(s.name)}</code></a> ${esc(s.description)}</li>`).join('')}</ul>`;
}
