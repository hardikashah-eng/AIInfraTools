// The unified log view as one self-contained HTML page: a lane per GPU (and per node for node-level events) with every
// event on a shared time axis, and the merged log below, filterable by severity, source, node and text. No network
// access; the events are embedded and rendered as text.
export function logsPage(events, { target, story } = {}) {
  const data = JSON.stringify({ events, target: target || null, story: story || null }).replace(/</g, '\\u003c');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>fleetops logs${target ? ` · ${String(target).replace(/[<>&"]/g, '')}` : ''}</title>
<style>
:root { --bg:#fff; --fg:#1d2433; --muted:#6b7385; --line:#e3e6ee; --hard:#c62828; --soft:#b7791f; --info:#7a8396; --lane:#f6f7fb; }
@media (prefers-color-scheme: dark) { :root { --bg:#12151c; --fg:#e6e9f0; --muted:#98a1b3; --line:#2a3040; --hard:#ef5350; --soft:#e0a23a; --info:#8a93a6; --lane:#1a1e28; } }
body { margin:0; font:13px/1.45 system-ui, sans-serif; background:var(--bg); color:var(--fg); }
header { padding:14px 18px; border-bottom:1px solid var(--line); }
h1 { font-size:16px; margin:0 0 4px; } .muted { color:var(--muted); }
.story { margin:6px 0 0; } .controls { display:flex; gap:8px; flex-wrap:wrap; padding:10px 18px; border-bottom:1px solid var(--line); align-items:center; }
select, input { font:inherit; padding:3px 6px; background:var(--bg); color:var(--fg); border:1px solid var(--line); border-radius:4px; }
#lanes { padding:8px 18px; } .lane { display:flex; align-items:center; height:22px; }
.lane .name { width:210px; flex:none; font:12px ui-monospace, monospace; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.lane .track { position:relative; flex:1; height:14px; background:var(--lane); border-radius:3px; }
.tick { position:absolute; top:1px; width:3px; height:12px; border-radius:1px; cursor:pointer; }
.hard { background:var(--hard); } .soft { background:var(--soft); } .info { background:var(--info); }
table { border-collapse:collapse; width:100%; font:12px ui-monospace, monospace; }
th, td { text-align:left; padding:3px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
th { position:sticky; top:0; background:var(--bg); } tr.sel { outline:2px solid var(--soft); }
td.sev-hard { color:var(--hard); font-weight:600; } td.sev-soft { color:var(--soft); } td.sev-info { color:var(--info); }
.wrap { padding:0 18px 24px; }
</style></head><body>
<header><h1>Unified log view<span id="tgt"></span></h1><div class="muted" id="sum"></div><div class="story" id="story"></div></header>
<div class="controls">
  <label>Severity <select id="sev"><option value="soft">hard + soft</option><option value="hard">hard only</option><option value="all">all</option></select></label>
  <label>Source <select id="src"><option value="">all</option></select></label>
  <label>Node <select id="node"><option value="">all</option></select></label>
  <input id="q" type="search" placeholder="filter text (code, pod, message)" size="34">
</div>
<div id="lanes"></div>
<div class="wrap"><table><thead><tr><th>time (UTC)</th><th>sev</th><th>source</th><th>node</th><th>GPU</th><th>code</th><th>message</th><th>held by</th></tr></thead><tbody id="rows"></tbody></table></div>
<script id="data" type="application/json">${data}</script>
<script>
(() => {
  const D = JSON.parse(document.getElementById('data').textContent), E = D.events;
  const $ = id => document.getElementById(id), fmt = t => new Date(t * 1000).toISOString().replace('T', ' ').replace(/\\.000Z$/, '');
  const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
  if (D.target) $('tgt').textContent = ' · ' + D.target;
  const srcs = [...new Set(E.map(e => e.source))].sort(), nodes = [...new Set(E.map(e => e.node).filter(Boolean))].sort();
  for (const s of srcs) $('src').append(el('option', null, s)); for (const n of nodes) $('node').append(el('option', null, n));
  $('sum').textContent = E.length + ' events from ' + srcs.length + ' source(s) on ' + nodes.length + ' node(s)' + (E.length ? ', ' + fmt(E[0].t) + ' → ' + fmt(E[E.length - 1].t) : '');
  if (D.story) { const f = D.story.first; $('story').textContent = 'First hard event: ' + fmt(f.t) + ' ' + f.code + ' on ' + [f.node, f.gpu != null ? 'GPU ' + f.gpu : ''].filter(Boolean).join(' ') + (D.story.victims.length ? '. Workloads on the affected GPUs from then: ' + D.story.victims.join(', ') + '.' : '.'); }
  const rank = { hard: 3, soft: 2, info: 1, ignore: 0 };
  const shown = () => { const sev = $('sev').value, src = $('src').value, node = $('node').value, q = $('q').value.toLowerCase();
    return E.filter(e => (sev === 'all' || (rank[e.severity] || 0) >= rank[sev] || e.kind === 'change' || e.kind === 'job') && (!src || e.source === src) && (!node || e.node === node)
      && (!q || JSON.stringify(e).toLowerCase().includes(q))); };
  function render() {
    const ev = shown(), rows = $('rows'), lanes = $('lanes'); rows.replaceChildren(); lanes.replaceChildren();
    if (!ev.length) return;
    const t0 = ev[0].t, t1 = Math.max(ev[ev.length - 1].t, t0 + 1), keys = [...new Set(ev.map(e => (e.node || e.target || e.job || '?') + (e.gpu != null ? ' / GPU ' + e.gpu : '')))].sort();
    for (const k of keys) {
      const lane = el('div', 'lane'), track = el('div', 'track'); lane.append(el('div', 'name', k), track); lanes.append(lane);
      for (const e of ev.filter(x => (x.node || x.target || x.job || '?') + (x.gpu != null ? ' / GPU ' + x.gpu : '') === k)) {
        const tk = el('div', 'tick ' + (e.severity || 'info')); tk.style.left = (100 * (e.t - t0) / (t1 - t0)) + '%'; tk.title = fmt(e.t) + ' ' + e.code;
        tk.onclick = () => { const r = document.getElementById('ev' + E.indexOf(e)); if (r) { document.querySelectorAll('tr.sel').forEach(x => x.classList.remove('sel')); r.classList.add('sel'); r.scrollIntoView({ block: 'center' }); } };
        track.append(tk);
      }
    }
    for (const e of ev) {
      const tr = el('tr'); tr.id = 'ev' + E.indexOf(e);
      for (const [v, c] of [[fmt(e.t)], [e.severity, 'sev-' + e.severity], [e.source], [e.node || e.target || ''], [e.gpu != null ? e.gpu + (e.uuid ? ' ' + e.uuid : '') : ''], [e.code], [e.msg || ''], [(e.who || []).map(w => w.pod || w.job).join(', ')]]) tr.append(el('td', c, v));
      rows.append(tr);
    }
  }
  for (const id of ['sev', 'src', 'node', 'q']) $(id).addEventListener('input', render);
  render();
})();
</script></body></html>
`;
}
