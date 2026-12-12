// Intelligence Studio's page: the shell (header, demo badge, three views) around src/studio/model.mjs. The model
// writes each view's HTML with every value escaped; this script only routes (#home, #fleet, #investigate), calls the
// engine and sets the view. build-studio.mjs puts the engine and the model in front of it, so the page runs offline.

export const NAME = 'Intelligence Studio';
export const TAGLINE = 'What needs a person in your AI fleet, where it is, and the evidence: one place over every AIInfraTools tool';

// The page fetches nothing: the demo fleet is in the page. Links go to the other tools on the same site.
export const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

export const VIEWS = [
  { id: 'home', name: 'Home', what: 'what needs a person now, and the evidence' },
  { id: 'fleet', name: 'Fleet map', what: 'sites, nodes and accelerators of any vendor, by faults and temperature' },
  { id: 'investigate', name: 'Investigate', what: 'ask in plain English, or run a saved query, in Infrascry' },
];

export const SCRIPT = `(function(){
var M=window.StudioModel,E=window.InfrascryEngine,main=document.getElementById('view');
function call(m,u,b){var r=E.call(m,u,b==null?'':JSON.stringify(b));var body;try{body=JSON.parse(r.body)}catch(e){body={error:r.body}}return {status:r.status,body:body}}
var render={home:function(){var h=M.home(call);var c=document.getElementById('clock');if(h.clock)c.textContent='as of '+h.clock.iso.replace('T',' ').slice(0,16)+' UTC';return M.homeHtml(h)},
  fleet:function(){return M.fleetHtml(M.fleet(call))},investigate:function(){return M.investigateHtml(M.investigate(call))}};
function show(){var v=location.hash.slice(1).split('&')[0]||'home';if(!render[v])v='home';
  Array.prototype.forEach.call(document.querySelectorAll('nav.views a'),function(a){if(a.dataset.view===v)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current')});
  try{main.innerHTML=render[v]();main.dataset.view=v}catch(e){main.textContent='This view could not be computed: '+e.message;main.dataset.view='error'}
  var f=document.getElementById('askform');if(f)f.addEventListener('submit',function(e){e.preventDefault();var q=document.getElementById('askq').value.trim();if(q)location.href=M.evidence('ask',q)})}
window.addEventListener('hashchange',show);show();
})();`;

const STYLE = `:root{--ink:#16181d;--muted:#5b616e;--line:#e3e5ea;--card:#fff;--bg:#f6f7f9;--accent:#2457d6;--chip:#eef2fc;--bad:#c62828;--warn:#b26a00;--ok:#2e7d32;--info:#2457d6}
@media (prefers-color-scheme:dark){:root{--ink:#e9eaee;--muted:#a0a6b3;--line:#2b2f38;--card:#181b21;--bg:#111318;--accent:#7ea2ff;--chip:#1d2433;--bad:#ff6b6b;--warn:#ffb74d;--ok:#81c784;--info:#7ea2ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;padding:14px 24px;background:var(--card);border-bottom:1px solid var(--line)}
header h1{font-size:18px;margin:0}header .tag{color:var(--muted);flex:1 1 300px}.badge{border:1px solid var(--warn);color:var(--warn);border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600}
#clock{color:var(--muted);font-size:12px}nav.views{display:flex;gap:4px;padding:0 24px;background:var(--card);border-bottom:1px solid var(--line)}
nav.views a{padding:10px 14px;color:var(--muted);text-decoration:none;border-bottom:2px solid transparent}nav.views a[aria-current=page]{color:var(--ink);border-color:var(--accent);font-weight:600}
main{max-width:1180px;margin:0 auto;padding:20px 24px 48px}h2{font-size:15px;margin:24px 0 8px}a{color:var(--accent)}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:12px}
.tile{display:flex;flex-direction:column;gap:2px;background:var(--card);border:1px solid var(--line);border-left:4px solid var(--info);border-radius:10px;padding:12px 14px;color:var(--ink);text-decoration:none}
.tile:hover{border-color:var(--accent)}.tile b{font-size:26px;line-height:1.1}.tile .tl,.tile .td,.tile .u{color:var(--muted);font-size:12px}
.tile.bad{border-left-color:var(--bad)}.tile.warn{border-left-color:var(--warn)}.tile.ok{border-left-color:var(--ok)}
.acts{list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:8px}.act{display:flex;gap:12px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 14px}
.act .n{font-weight:700;color:var(--muted)}.act p{margin:2px 0}.act small{color:var(--muted)}.sev{text-transform:uppercase;font-size:11px;font-weight:700;color:var(--info)}
.act.critical .sev,.act.high .sev{color:var(--bad)}.act.warning .sev{color:var(--warn)}.note{color:var(--muted);font-size:12px;margin-top:16px}
.sum{color:var(--muted)}.chip{background:var(--chip);border-radius:999px;padding:1px 8px;color:var(--ink)}.key::before{content:"";display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:4px;vertical-align:-1px}
.key.fault::before{background:var(--bad)}.key.hot::before{background:var(--warn)}
.site h3{font-size:14px;margin:18px 0 8px}.site h3 small{color:var(--muted);font-weight:400}.nodes{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:10px}
.node{display:flex;flex-direction:column;gap:4px;background:var(--card);border:1px solid var(--line);border-top:4px solid var(--ok);border-radius:10px;padding:10px 12px;color:var(--ink);text-decoration:none}
.node.fault{border-top-color:var(--bad)}.node.hot{border-top-color:var(--warn)}.node small{color:var(--muted)}
.gpus{display:flex;flex-wrap:wrap;gap:3px}.g{display:inline-block;width:16px;height:16px;border-radius:3px;background:var(--ok);opacity:.8}.g.hot{background:var(--warn)}
.ask{display:flex;gap:8px}.ask input{flex:1;padding:9px 12px;border:1px solid var(--line);border-radius:8px;background:var(--card);color:var(--ink);font:inherit}
.btn{padding:9px 14px;border:1px solid var(--accent);border-radius:8px;background:var(--accent);color:#fff;font:inherit;cursor:pointer}
.qs,.saved{padding-left:18px}.saved li{margin:4px 0}code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
footer{max-width:1180px;margin:0 auto;padding:0 24px 32px;color:var(--muted);font-size:12px}`;

const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function studioHtml({ csp = CSP, scripts = [] } = {}) {
  for (const s of scripts.concat(SCRIPT)) if (/<\/script/i.test(s)) throw new Error('a script contains a closing script tag');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">
<title>${esc(NAME)} · AIInfraTools</title><style>${STYLE}</style></head>
<body>
<header><h1>${esc(NAME)}</h1><span class="tag">${esc(TAGLINE)}</span>
<span class="badge" title="The demo fleet in this page: synthetic, historical, two sites. Nothing is fetched.">Demo · synthetic fleet</span><span id="clock"></span></header>
<nav class="views">${VIEWS.map(v => `<a href="#${v.id}" data-view="${v.id}" title="${esc(v.what)}">${esc(v.name)}</a>`).join('')}</nav>
<main id="view" aria-live="polite"><noscript>Intelligence Studio runs in your browser and needs JavaScript.</noscript></main>
<footer>Every number links to the query that gives it in <a href="../infrascry/">Infrascry</a>. Size what you find in the <a href="../sizer/">Inference Sizer</a>, replay it in <a href="../fleetscope/">FleetScope</a>, and put the stack on your own fleet with <a href="../deploy/">Deploy</a>. Read-only: Studio changes nothing.</footer>
${scripts.map(s => `<script>\n${s}\n</script>`).join('\n')}
<script>
${SCRIPT}
</script>
</body></html>
`;
}
