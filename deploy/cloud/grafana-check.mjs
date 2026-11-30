#!/usr/bin/env node
// Is a running Grafana usable, not just up? /api/health answers even when a plugin can't load in the browser, so this
// also checks, as an admin:
//   - every installed (non-core) plugin's grafanaDependency covers the running Grafana version (Infinity 4.x on
//     Grafana 11.3 answered health but every dashboard failed with "404 … react/jsx-runtime")
//   - each provisioned data source answers its own health check (the Infinity one reaches fleetops with its token)
//   - the expected dashboards are provisioned
//
//   node deploy/cloud/grafana-check.mjs --url http://localhost:3000 --user admin --password PW [--datasource fleetops]
//        [--dashboard fleetops]
// Exit 0 when everything holds, 1 with the reasons otherwise.
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const all = k => process.argv.flatMap((a, i) => (a === k ? [process.argv[i + 1]] : []));

// a semver range as Grafana plugins write it: "||" alternatives of space-separated comparators (>=, >, <=, <, =);
// a "-0" prerelease suffix means "including prereleases of", which for a released Grafana is the same version
export function satisfies(version, range) {
  const v = parse(version);
  return String(range).split('||').some(alt => alt.trim().split(/\s+/).filter(Boolean).every(c => {
    const m = c.match(/^(>=|<=|>|<|=|\^|~)?v?(\d+(?:\.\d+){0,2})(?:-[\w.]+)?$/);
    if (!m) throw new Error(`can't read range part "${c}" in "${range}"`);
    const op = m[1] || '=', w = parse(m[2]), d = cmp(v, w);
    if (op === '^') return d >= 0 && v[0] === w[0];
    if (op === '~') return d >= 0 && v[0] === w[0] && v[1] === w[1];
    return { '>=': d >= 0, '>': d > 0, '<=': d <= 0, '<': d < 0, '=': d === 0 }[op];
  }));
}
const parse = s => { const p = String(s).replace(/^v/, '').split(/[-+]/)[0].split('.').map(Number); while (p.length < 3) p.push(0); return p; };
const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };

async function main() {
  const url = arg('--url', 'http://localhost:3000').replace(/\/$/, ''), user = arg('--user', 'admin'), pw = arg('--password');
  if (!pw) { console.error('--password is required'); process.exit(2); }
  const auth = { authorization: 'Basic ' + Buffer.from(`${user}:${pw}`).toString('base64') };
  const get = async (p, o = {}) => { const r = await fetch(url + p, { headers: auth }); if (!r.ok && !o.soft) throw new Error(`${p}: HTTP ${r.status}`); return r.ok ? r.json() : null; };
  const problems = [], say = s => console.log(s);

  const health = await get('/api/health'); say(`Grafana ${health.version}, database ${health.database}`);
  const plugins = (await get('/api/plugins?core=0')) || [];
  say(`  ${plugins.length} installed plugin(s)`);
  for (const p of plugins) {   // core=0: only installed plugins, not the ones built into Grafana
    const settings = await get(`/api/plugins/${p.id}/settings`, { soft: true });
    let dep = settings && settings.dependencies && settings.dependencies.grafanaDependency;
    if (!dep) { const r = await fetch(`${url}/public/plugins/${p.id}/plugin.json`, { headers: auth }); if (r.ok) dep = ((await r.json()).dependencies || {}).grafanaDependency; }
    const ver = (settings && settings.info && settings.info.version) || (p.info && p.info.version) || '?';
    if (!dep) { say(`  plugin ${p.id} ${ver}: no grafanaDependency published`); continue; }
    const ok = satisfies(health.version, dep);
    say(`  plugin ${p.id} ${ver}: needs Grafana ${dep} → ${ok ? 'ok' : 'NOT SUPPORTED'}`);
    if (!ok) problems.push(`plugin ${p.id} ${ver} needs Grafana ${dep}, this is ${health.version}`);
  }
  for (const uid of all('--datasource')) {
    const r = await fetch(`${url}/api/datasources/uid/${uid}/health`, { headers: auth }), j = await r.json().catch(() => ({}));
    say(`  data source ${uid}: HTTP ${r.status} ${j.status || ''} ${j.message || ''}`.trimEnd());
    if (!r.ok || (j.status && j.status !== 'OK')) problems.push(`data source ${uid} health: ${j.message || r.status}`);
  }
  for (const q of all('--dashboard')) {
    const hits = await get(`/api/search?type=dash-db&query=${encodeURIComponent(q)}`);
    say(`  dashboards matching "${q}": ${hits.length}`);
    if (!hits.length) problems.push(`no dashboard matching "${q}"`);
  }
  if (problems.length) { console.error('\n' + problems.map(p => `✗ ${p}`).join('\n')); process.exit(1); }
  say('Grafana: ok');
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e.message); process.exit(1); });
