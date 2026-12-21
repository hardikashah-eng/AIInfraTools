// Intelligence Studio's page: the shell (header, data source, three views) around src/studio/model.mjs. The model
// writes each view's HTML with every value escaped; this script only routes (#home, #fleet, #investigate), picks the
// data source, calls the query routes and sets the view. build-studio.mjs puts the engine and the model in front of
// it, so the sample data and offline snapshots run in the page with nothing fetched.
//
// Data sources, the same model as Infrascry's:
//   Sample data   the bundled synthetic fleet (two sites, historical), labelled as such
//   Live          your `fleetops serve`: URL + token, a rolling window (last hour, 24 hours, 7 days) up to now
//   History       the same server, a UTC range you pick over its store (past data)
//   Offline file  a snapshot (`fleetops query snapshot`), read in this tab and never uploaded
// The server address is remembered in this browser (localStorage); the token only in this tab (sessionStorage, the
// keys Infrascry reads), so evidence links open Infrascry on the same server without the token ever being in a URL.
// Served by `fleetops serve` itself (/studio/), with no token typed, the calls carry the server's sign-in session
// cookie instead (OIDC, docs/OIDC.md): /studio/?source=self opens Live on that server, and a 401 offers Sign in.

export const NAME = 'Intelligence Studio';
export const TAGLINE = 'What needs a person in your AI fleet, where it is, and the evidence: one place over every AIInfraTools tool';

// Sample and offline data stay in the page; Live and History call the server the person types in: https anywhere, or
// http on this machine (browsers treat localhost as secure). No other request, no frame, no form submission.
export const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src https: http://localhost:* http://127.0.0.1:*; img-src data:; base-uri 'none'; form-action 'none'";

export const VIEWS = [
  { id: 'home', name: 'Home', what: 'what needs a person now, and the evidence' },
  { id: 'fleet', name: 'Fleet map', what: 'sites, nodes and accelerators of any vendor, by faults and temperature' },
  { id: 'investigate', name: 'Investigate', what: 'ask in plain English, or run a saved query, in Infrascry' },
];

export const MODES = [
  { id: 'sample', name: 'Sample data', what: 'the bundled synthetic fleet: two sites, historical. Nothing is sent anywhere' },
  { id: 'live', name: 'Live', what: 'your fleetops server, a rolling window up to now' },
  { id: 'history', name: 'History', what: 'your fleetops server, a UTC range you pick over its stored data' },
  { id: 'offline', name: 'Offline file', what: 'a FleetOps snapshot file, read in this tab and never uploaded' },
];
export const WINDOWS = [[3600, 'last hour'], [86400, 'last 24 hours'], [604800, 'last 7 days']];

export const SCRIPT = `(function(){
var M=window.StudioModel,E=window.InfrascryEngine,$=function(id){return document.getElementById(id)},main=$('view');
function store(kind){return {get:function(k){try{return window[kind].getItem(k)}catch(e){return null}},set:function(k,v){try{window[kind].setItem(k,v)}catch(e){}},del:function(k){try{window[kind].removeItem(k)}catch(e){}}}}
var local=store('localStorage'),tab=store('sessionStorage');
var WIN={3600:'last hour',86400:'last 24 hours',604800:'last 7 days'};
var S={mode:local.get('studio_mode')||'sample',base:local.get('studio_base')||'',win:local.get('studio_win')||'86400',from:local.get('studio_from')||'',to:local.get('studio_to')||'',file:'',ready:false};
if(['sample','live','history','offline'].indexOf(S.mode)<0)S.mode='sample';
if(!WIN[S.win])S.win='86400';
// opened from fleetops serve (where sign-in lands): Live on this very server
if(/(^|[?&])source=self(&|$)/.test(String(location.search||''))&&/^https?:$/.test(String(location.protocol||''))){S.base=location.origin;if(S.mode!=='history')S.mode='live'}
var seq=0;
function server(){return S.mode==='live'||S.mode==='history'}
function self(){return !!S.base&&S.base===location.origin}
// Sign in (after a 401) or Sign out, for a server on this page's own origin reached with no token
function signin(){var a=$('signin');if(!a)return;var show=server()&&self()&&!tab.get('fo_token');a.hidden=!show;if(!show)return;
  a.textContent=S.signin?'Sign in':'Sign out';a.href=S.signin?S.base+'/auth/login?return='+encodeURIComponent(String(location.pathname||'/studio/')+'?source=self'):S.base+'/auth/logout'}
function host(){try{return new URL(S.base).host}catch(e){return S.base}}
function fix(msg){var e=new Error(msg);e.fix=true;return e}
// the query routes on the chosen source: { status, body } with body parsed
function call(m,u,b){
  var text=b==null?'':JSON.stringify(b);
  if(!server()){var r=E.call(m,u,text,S.mode==='offline');var body;try{body=JSON.parse(r.body)}catch(e){body={error:r.body}}return Promise.resolve({status:r.status,body:body})}
  var o={method:m,headers:{}},t=tab.get('fo_token');if(t)o.headers.authorization='Bearer '+t;if(b!=null){o.headers['content-type']='application/json';o.body=text}
  return fetch(S.base+u,o).then(function(r){
    if((r.status===401||r.status===403)&&!t&&self()){S.signin=r.status===401;signin();throw fix(r.status===401?'Sign in to see this view: '+S.base+' has no session for this browser, or it ended.':'You are signed in, but none of your groups has the read role on this server. Ask an admin to map one of your groups (fleetops docs/OIDC.md).')}
    if(S.signin&&r.status<400){S.signin=false;signin()}
    if(r.status===401||r.status===403)throw fix('The server refused the token (HTTP '+r.status+'). Use a token with the read role: fleetops token create --tokens FILE --name studio --roles read.');
    return r.text().then(function(t){var body;try{body=JSON.parse(t)}catch(e){body={error:String(t).trim()||('HTTP '+r.status)}}return {status:r.status,body:body}})},
    function(){throw fix('Could not reach '+S.base+'. Check the address, that the server is https (or on localhost), and that it allows this page: fleetops serve --cors-origin '+location.origin+'.')})}
// what the views cover, and how Infrascry links name the same source and window
function opts(){
  if(S.mode==='live'){var end=Date.now()/1000;return {scope:{from:end-Number(S.win),to:end},label:WIN[S.win],link:{source:'connect',scopeTime:'live:'+S.win}}}
  if(S.mode==='history')return {scope:{from:Date.parse(S.from+'Z')/1000,to:Date.parse(S.to+'Z')/1000},label:S.from.replace('T',' ')+' to '+S.to.replace('T',' ')+' UTC',link:{source:'connect',scopeTime:'custom',scopeFrom:S.from,scopeTo:S.to}};
  return {link:{source:S.mode==='offline'?'offline':'sample'}}}
function badge(){var b=$('srcbadge');
  b.textContent=S.mode==='sample'?'Sample data':S.mode==='offline'?'Offline · '+(S.file||'no file'):!S.ready||!S.base?(S.mode==='live'?'Live':'History')+' · not connected':S.mode==='live'?'Live · '+host()+' · '+WIN[S.win]:'History · '+host();
  b.className='badge '+(S.mode==='sample'?'sample':'real');
  Array.prototype.forEach.call(document.querySelectorAll('.modes button'),function(x){x.setAttribute('aria-pressed',x.dataset.mode===S.mode?'true':'false')});
  $('src-server').hidden=!server();$('lwin').hidden=S.mode!=='live';$('lfrom').hidden=$('lto').hidden=S.mode!=='history';$('src-file').hidden=S.mode!=='offline';
  signin();
  if(server()){$('srv').value=S.base;$('win').value=S.win;$('from').value=S.from;$('to').value=S.to}
  $('srcmsg').textContent=S.mode==='sample'?'Sample data: a bundled synthetic fleet (two sites, historical). Connect your fleetops (Live or History) or open a snapshot file to see your own.'
    :S.mode==='offline'?(S.ready?'Snapshot '+S.file+': read in this tab, never uploaded.':'Open a FleetOps snapshot (fleetops query snapshot --from T --to T --out FILE). It is read in this tab, never uploaded.')
    :S.ready?'Connected to '+S.base+' (read-only'+(self()&&!tab.get('fo_token')?', signed in':'')+').':'Enter your fleetops server and a token with the read role, then Connect.'}
var render={home:function(o){return M.home(call,o).then(function(h){$('clock').textContent=o.label?o.label:h.clock?'as of '+h.clock.iso.replace('T',' ').slice(0,16)+' UTC':'';return M.homeHtml(h)})},
  fleet:function(o){return M.fleet(call,o).then(M.fleetHtml)},investigate:function(o){return M.investigate(call,o).then(M.investigateHtml)}};
function show(){var v=location.hash.slice(1).split('&')[0]||'home';if(!render[v])v='home';var my=++seq;
  Array.prototype.forEach.call(document.querySelectorAll('nav.views a'),function(a){if(a.dataset.view===v)a.setAttribute('aria-current','page');else a.removeAttribute('aria-current')});
  badge();
  if(!S.ready&&S.mode!=='sample'){$('clock').textContent='';main.textContent=S.mode==='offline'?'Open a snapshot file to see this view.':'Connect to your fleetops server to see this view.';main.dataset.view='waiting';return Promise.resolve()}
  main.dataset.view='loading';var o=opts();
  return render[v](o).then(function(html){if(my!==seq)return;main.innerHTML=html;main.dataset.view=v;
    var f=$('askform');if(f)f.addEventListener('submit',function(e){e.preventDefault();var q=$('askq').value.trim();if(q)location.href=M.evidence('ask',q,null,o.link)})},
    function(e){if(my!==seq)return;main.textContent=(e&&e.fix?'':'This view could not be computed: ')+(e&&e.message||e);main.dataset.view='error'})}
function setMode(m){if(m===S.mode&&S.ready)return show();S.mode=m;local.set('studio_mode',m);S.ready=m==='sample';if(m==='offline'){E.clearSnapshot();S.file='';$('file').value=''}
  if(m==='sample'){tab.set('is_mode','demo')}return show()}
function connect(){
  var b=$('srv').value.trim().replace(/\\/+$/,'');
  if(!/^https?:\\/\\/[^\\/\\s]+$/.test(b)){$('srcmsg').textContent='The server address is scheme://host[:port], e.g. https://fleetops.example.com';return Promise.resolve()}
  if(S.mode==='history'){var f=$('from').value,t=$('to').value,a=Date.parse(f+'Z'),z=Date.parse(t+'Z');
    if(!f||!t||!(a<z)){$('srcmsg').textContent='Choose a From and a To (UTC), From before To.';return Promise.resolve()}
    if(z-a>400*86400000){$('srcmsg').textContent='Choose a range of at most 400 days.';return Promise.resolve()}
    S.from=f;S.to=t;local.set('studio_from',f);local.set('studio_to',t)}
  else{S.win=$('win').value;local.set('studio_win',S.win)}
  S.base=b;local.set('studio_base',b);var tok=$('tok').value.trim();$('tok').value='';if(tok)tab.set('fo_token',tok);
  // Infrascry, opened from an evidence link in this tab, finds the same server and token here
  tab.set('is_mode','connect');tab.set('is_base',b);S.ready=true;return show()}
function openFile(){var f=$('file').files[0];if(!f)return Promise.resolve();
  if(f.size>10*1024*1024){$('srcmsg').textContent='The file is over 10 MiB: export a smaller range.';return Promise.resolve()}
  $('srcmsg').textContent='Reading '+f.name+' in this tab…';
  return f.text().then(function(t){var counts=E.loadSnapshot(JSON.parse(t));S.file=f.name;S.ready=true;return show().then(function(){$('srcmsg').textContent='Snapshot '+f.name+': '+Object.keys(counts).length+' datasets, read in this tab, never uploaded.'})},
    function(e){throw e}).catch(function(e){$('srcmsg').textContent='The file was not loaded: '+e.message+'. Make one with fleetops query snapshot --store DIR --from T --to T --out FILE.'})}
Array.prototype.forEach.call(document.querySelectorAll('.modes button'),function(x){x.addEventListener('click',function(){setMode(x.dataset.mode)})});
$('go').addEventListener('click',connect);$('tok').addEventListener('keydown',function(e){if(e.key==='Enter')connect()});
$('file').addEventListener('change',openFile);
window.addEventListener('hashchange',show);
// a server chosen before, with its token still in this tab: show it again; otherwise wait for Connect
// (or this page's own server, which may have a sign-in session for this browser)
if(server()&&S.base&&(tab.get('fo_token')!==null||self()))S.ready=true;
if(S.mode==='sample')S.ready=true;
window.StudioPage={call:call,opts:opts,setMode:setMode,connect:connect,openFile:openFile,show:show,state:S};
show();
})();`;

const STYLE = `:root{--ink:#16181d;--muted:#5b616e;--line:#e3e5ea;--card:#fff;--bg:#f6f7f9;--accent:#2457d6;--chip:#eef2fc;--bad:#c62828;--warn:#b26a00;--ok:#2e7d32;--info:#2457d6}
@media (prefers-color-scheme:dark){:root{--ink:#e9eaee;--muted:#a0a6b3;--line:#2b2f38;--card:#181b21;--bg:#111318;--accent:#7ea2ff;--chip:#1d2433;--bad:#ff6b6b;--warn:#ffb74d;--ok:#81c784;--info:#7ea2ff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;padding:14px 24px;background:var(--card);border-bottom:1px solid var(--line)}
header h1{font-size:18px;margin:0}header .tag{color:var(--muted);flex:1 1 300px}.badge{border:1px solid var(--line);color:var(--muted);border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600}.badge.real{border-color:var(--ok);color:var(--ok)}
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
.source{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:10px 24px;background:var(--card);border-bottom:1px solid var(--line);font-size:13px}
.modes{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden}.modes button{background:var(--card);color:var(--muted);border:0;padding:5px 12px;font:inherit;cursor:pointer}
.modes button+button{border-left:1px solid var(--line)}.modes button[aria-pressed=true]{background:var(--chip);color:var(--ink);font-weight:600}
.source .fields{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.source label{display:inline-flex;align-items:center;gap:6px;color:var(--muted)}
.source input,.source select{padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--ink);font:inherit}.source .btn{padding:5px 12px}a.btn{text-decoration:none}
.srcmsg{color:var(--muted);margin:0;flex:1 1 100%}[hidden]{display:none!important}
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
<span id="srcbadge" class="badge sample">Sample data</span><span id="clock"></span></header>
<nav class="views">${VIEWS.map(v => `<a href="#${v.id}" data-view="${v.id}" title="${esc(v.what)}">${esc(v.name)}</a>`).join('')}</nav>
<section class="source" aria-label="Data source"><span class="modes" role="group" aria-label="Data source">${MODES.map(m => `<button type="button" data-mode="${m.id}" title="${esc(m.what)}" aria-pressed="${m.id === 'sample'}">${esc(m.name)}</button>`).join('')}</span>
<span id="src-server" class="fields" hidden><label>Server <input id="srv" type="url" autocomplete="off" placeholder="https://fleetops.example.com" aria-label="fleetops server address"></label><label>Token <input id="tok" type="password" autocomplete="off" placeholder="read role; kept in this tab" aria-label="bearer token" title="Empty when you signed in to this server (Sign in)"></label>
<label id="lwin">Window <select id="win">${WINDOWS.map(([s, n]) => `<option value="${s}"${s === 86400 ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
<label id="lfrom" hidden>From (UTC) <input id="from" type="datetime-local"></label><label id="lto" hidden>To (UTC) <input id="to" type="datetime-local"></label>
<button id="go" class="btn" type="button">Connect</button><a id="signin" class="btn" href="#" hidden>Sign in</a></span>
<span id="src-file" class="fields" hidden><label>FleetOps snapshot (.json) <input id="file" type="file" accept=".json,application/json"></label></span>
<p id="srcmsg" class="srcmsg" role="status"></p></section>
<main id="view" aria-live="polite"><noscript>Intelligence Studio runs in your browser and needs JavaScript.</noscript></main>
<footer>Every number links to the query that gives it in <a href="../infrascry/">Infrascry</a>. Size what you find in the <a href="../sizer/">Inference Sizer</a>, replay it in <a href="../fleetscope/">FleetScope</a>, and put the stack on your own fleet with <a href="../deploy/">Deploy</a>. Read-only: Studio changes nothing.</footer>
${scripts.map(s => `<script>\n${s}\n</script>`).join('\n')}
<script>
${SCRIPT}
</script>
</body></html>
`;
}
