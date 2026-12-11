// Infrascry, the query page: /query on `fleetops serve` and `fleetops query ui`, the hosted page on the Pages site
// (build-infrascry.mjs builds it from pageHtml below), and the standalone result page `fleetops query run --html FILE`
// writes.
//
// On a server the page holds no data: it loads the schema and the saved queries over the API and runs queries there,
// with the token kept in this tab (sessionStorage, as /live does). The hosted page runs the same engine in the browser
// on the demo fleet, or calls your own fleetops (Connect) the same way. Every value is put on the page with textContent
// or as an element's text, never as HTML: a log line can carry markup. On a server the Content-Security-Policy allows
// only this page's own inline scripts and styles (by hash), and requests to its own origin.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// The name, in one place: the page title, its header and the result page's.
export const NAME = 'Infrascry';
export const TAGLINE = 'query your AI infrastructure · read-only';
// Where the other browser tools live: the side menu on a server's page links there (the server doesn't host them).
export const PAGES_URL = 'https://hardikashah-eng.github.io/AIInfraTools/';

// The AIInfraTools side menu (site/tools-menu.js), when this checkout or package carries it; a copy without it (a
// skill folder) serves the page without the menu.
function menuScript() {
  try { return fs.readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../site/tools-menu.js'), 'utf8'); } catch { return null; }
}

const CSS = `
:root{--bg:#f7f7f5;--panel:#fff;--ink:#1d1d1b;--muted:#5f5f5a;--line:#e2e1dc;--accent:#2457c5;--accent-ink:#fff;--soft:#eef2fb;
--warn-bg:#fff6e0;--warn-ink:#6b4a00;--err-bg:#fdecec;--err-ink:#8a1c1c;--ok:#1f7a45;--inf:#8a5a00;--unk:#8b8b85;--hl:#fff3b0;
--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;--sans:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
@media (prefers-color-scheme:dark){:root{--bg:#141413;--panel:#1d1d1b;--ink:#ecebe6;--muted:#a3a29c;--line:#34332f;--accent:#7aa2f7;
--accent-ink:#0d1117;--soft:#1f2635;--warn-bg:#2e2614;--warn-ink:#f1d48a;--err-bg:#331b1b;--err-ink:#f4b4b4;--ok:#6fcf97;--inf:#f2c26b;--unk:#8b8a84;--hl:#4a4320}}
*{box-sizing:border-box}
html,body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 var(--sans)}
button,input,select,textarea{font:inherit;color:inherit}
header.top{display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:10px 16px;border-bottom:1px solid var(--line);background:var(--panel)}
header.top h1{font-size:16px;margin:0;font-weight:650}
header.top .sub{color:var(--muted);font-size:13px}
header.top .spacer{flex:1}
.layout{display:grid;grid-template-columns:300px minmax(0,1fr);gap:16px;padding:16px;max-width:1600px;margin:0 auto}
@media (max-width:860px){.layout{grid-template-columns:minmax(0,1fr)}}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px}
aside.side{display:flex;flex-direction:column;min-width:0}
.tabs{display:flex;border-bottom:1px solid var(--line)}
.tabs button{flex:1;background:none;border:0;padding:9px 8px;cursor:pointer;color:var(--muted);border-bottom:2px solid transparent}
.tabs button.on{color:var(--ink);border-bottom-color:var(--accent);font-weight:600}
.panel{padding:8px;max-height:calc(100vh - 140px);overflow:auto}
@media (max-width:860px){.panel{max-height:340px}}
.ds{border-bottom:1px solid var(--line);padding:6px 4px}
.ds:last-child{border-bottom:0}
.ds-head{display:flex;align-items:baseline;gap:8px;cursor:pointer;background:none;border:0;padding:2px 0;width:100%;text-align:left}
.ds-name{font-family:var(--mono);font-weight:600}
.ds-meta{color:var(--muted);font-size:12px;margin-left:auto;white-space:nowrap}
.ds.absent .ds-name,.ds.absent .ds-meta{color:var(--unk)}
.ds-detail{font-size:12px;color:var(--muted);margin:4px 0 2px}
.fields{list-style:none;margin:4px 0 0;padding:0}
.fields li button{display:flex;gap:6px;width:100%;background:none;border:0;padding:2px 4px;border-radius:4px;cursor:pointer;text-align:left;font-size:12px}
.fields li button:hover,.fields li button:focus-visible{background:var(--soft)}
.f-name{font-family:var(--mono)}
.f-type{color:var(--muted)}
.f-fill{margin-left:auto;color:var(--muted)}
.sv{display:block;width:100%;text-align:left;background:none;border:0;border-bottom:1px solid var(--line);padding:8px 4px;cursor:pointer}
.sv:hover,.sv.on{background:var(--soft)}
.sv b{font-family:var(--mono);font-weight:600;display:block}
.sv span{color:var(--muted);font-size:12px}
.form{padding:4px 4px 8px}.form:empty{display:none}
.form label{display:block;font-size:12px;color:var(--muted);margin:6px 0 2px}
.form input{width:100%;padding:5px 7px;border:1px solid var(--line);border-radius:5px;background:var(--bg)}
.form pre{white-space:pre-wrap;word-break:break-word;font:12px/1.4 var(--mono);background:var(--bg);border:1px solid var(--line);border-radius:5px;padding:6px;margin:8px 0}
section.work{min-width:0;display:flex;flex-direction:column;gap:10px}
.editor{padding:10px}
.editor .lbl{font-size:12px;color:var(--muted)}
textarea#q{display:block;width:100%;resize:vertical;font:13px/1.5 var(--mono);padding:8px;border:1px solid var(--line);border-radius:6px;background:var(--bg);margin-top:4px}
.bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:8px}
.bar label{font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px}
.bar input{width:150px;padding:4px 6px;border:1px solid var(--line);border-radius:5px;background:var(--bg)}
.bar input[type=number]{width:90px}
.hint{color:var(--muted);font-size:12px;margin-left:auto}
button.btn{border:1px solid var(--line);background:var(--panel);padding:5px 12px;border-radius:6px;cursor:pointer}
button.btn:hover{border-color:var(--accent)}
button.btn:disabled{opacity:.5;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink);font-weight:600}
.loc{font-size:12px;color:var(--err-ink);min-height:0}
.err{background:var(--err-bg);color:var(--err-ink);border-radius:6px;padding:8px 10px;white-space:pre-wrap;word-break:break-word}
.status{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:13px;color:var(--muted)}
.status b{color:var(--ink);font-weight:600}
.pill{font-size:11px;padding:1px 7px;border-radius:9px;border:1px solid var(--line)}
.pill.complete{color:var(--ok);border-color:currentColor}
.pill.truncated{color:var(--inf);border-color:currentColor}
ul.warn{margin:0;padding:0;list-style:none}
ul.warn li{background:var(--warn-bg);color:var(--warn-ink);border-radius:6px;padding:5px 9px;margin:0 0 4px;font-size:13px}
.tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.tools .grain{color:var(--muted);font-size:12px}
.tablewrap{overflow:auto;max-height:65vh;border:1px solid var(--line);border-radius:8px;background:var(--panel)}
table{border-collapse:collapse;width:max-content;min-width:100%;font-size:13px}
th,td{padding:5px 10px;border-bottom:1px solid var(--line);white-space:nowrap;text-align:left;vertical-align:top}
th{position:sticky;top:0;background:var(--panel);z-index:1;cursor:pointer;user-select:none;box-shadow:0 1px 0 var(--line)}
th .u{display:block;font-weight:400;color:var(--muted);font-size:11px}
th .s{color:var(--accent);margin-left:4px}
td.num{text-align:right;font-variant-numeric:tabular-nums}
td.time{font-family:var(--mono);font-size:12px}
td.ent{cursor:pointer;color:var(--accent)}
td.ent:hover{text-decoration:underline}
td .unk{color:var(--unk);font-style:italic}
td .obj{font-family:var(--mono);font-size:12px;color:var(--muted)}
.badge{font-size:11px;padding:1px 7px;border-radius:9px;border:1px solid currentColor}
.badge.observed{color:var(--ok)}
.badge.inferred{color:var(--inf)}
.badge.unknown{color:var(--unk)}
.empty{padding:24px;color:var(--muted);text-align:center}
pre#plan{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px;overflow:auto;font:12px/1.45 var(--mono);margin:0}
.login{max-width:420px;margin:12vh auto;padding:20px}
.login h2{margin:0 0 6px;font-size:16px}
.login p{color:var(--muted);margin:0 0 12px}
.login input{width:100%;padding:7px 9px;border:1px solid var(--line);border-radius:6px;background:var(--bg);margin-bottom:10px;font-family:var(--mono)}
.login label{display:block;font-size:12px;color:var(--muted);margin:0 0 3px}
.login .row{display:flex;gap:8px;flex-wrap:wrap}
.login small{display:block;color:var(--muted);font-size:12px;margin-top:10px}
.modes{display:inline-flex;border:1px solid var(--line);border-radius:7px;overflow:hidden}
.modes button{background:var(--panel);border:0;padding:4px 11px;cursor:pointer;color:var(--muted)}
.modes button+button{border-left:1px solid var(--line)}
.modes button.on{background:var(--soft);color:var(--ink);font-weight:600}
.banner{margin:12px 16px 0;padding:7px 11px;border-radius:7px;background:var(--soft);font-size:13px;max-width:1568px}
@media (min-width:1600px){.banner{margin-left:auto;margin-right:auto}}
[hidden]{display:none!important}
`;

const SCRIPT = `
(function(){
'use strict';
var $=function(id){return document.getElementById(id)};
// hosted (the Pages site): the demo fleet runs in this page (window.InfrascryEngine), or Connect calls your fleetops
var HOSTED=document.documentElement.getAttribute('data-mode')==='hosted';
var ENGINE=HOSTED?window.InfrascryEngine:null;
var MODE=HOSTED?(sessionStorage.getItem('is_mode')==='connect'?'connect':'demo'):'server';
var BASE=MODE==='connect'?(sessionStorage.getItem('is_base')||''):'';
var TOKEN=MODE==='demo'?'':(sessionStorage.getItem('fo_token')||'');
var schema=null,saved=[],current=null,last=null,sortCol=null,sortDir=1,pending=null;
var ENT={node:1,gpu:1,pod:1,job:1,pool:1};
function el(tag,cls,text){var e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined&&text!==null)e.textContent=String(text);return e}
function clear(n){while(n.firstChild)n.removeChild(n.firstChild)}
function iso(t){return typeof t==='number'&&isFinite(t)?new Date(t*1000).toISOString().replace('.000Z','Z'):String(t)}
function answered(status,t){var j=null;try{j=JSON.parse(t)}catch(e){}
  if(status===401){showLogin(true);throw {silent:true}}
  if(status<200||status>299)throw {status:status,body:j||{error:String(t).trim()||('HTTP '+status)}};return j}
function api(path,body){
  if(MODE==='demo')return Promise.resolve().then(function(){var r=ENGINE.call(body===undefined?'GET':'POST',path,body===undefined?'':JSON.stringify(body));return answered(r.status,r.body)});
  if(MODE==='connect'&&!BASE){showLogin(false);return Promise.reject({silent:true})}
  var o={headers:{}};if(TOKEN)o.headers.authorization='Bearer '+TOKEN;
  if(body!==undefined){o.method='POST';o.headers['content-type']='application/json';o.body=JSON.stringify(body)}
  return fetch(BASE+path,o).then(function(r){return r.text().then(function(t){return answered(r.status,t)})},
    function(){throw {status:0,body:{error:MODE==='connect'?'Could not reach '+BASE+'. Check the address, that the server is https (or on localhost), and that it allows this page: fleetops serve --cors-origin '+location.origin:'The server did not answer.'}}})}
function showLogin(bad){$('app').hidden=true;$('login').hidden=false;$('loginmsg').textContent=bad&&TOKEN?'That token was not accepted.':'';TOKEN='';sessionStorage.removeItem('fo_token');if(HOSTED){$('srv').value=BASE;(BASE?$('tok'):$('srv')).focus()}else $('tok').focus()}
function login(){
  if(HOSTED){var b=$('srv').value.trim().replace(/\\/+$/,'');if(!/^https?:\\/\\/[^\\/\\s]+$/.test(b)){$('loginmsg').textContent='The server address is scheme://host[:port], e.g. https://fleetops.example.com';$('srv').focus();return}
    BASE=b;sessionStorage.setItem('is_base',BASE);sessionStorage.setItem('is_mode','connect');MODE='connect'}
  TOKEN=$('tok').value.trim();if(TOKEN)sessionStorage.setItem('fo_token',TOKEN);$('tok').value='';$('login').hidden=true;$('app').hidden=false;renderMode();boot()}
function renderMode(){
  if(!HOSTED)return;
  $('mdemo').classList.toggle('on',MODE==='demo');$('mconn').classList.toggle('on',MODE==='connect');$('signout').hidden=MODE==='demo';
  $('banner').textContent=MODE==='demo'?'Demo fleet: synthetic data (two sites: GPUs, pods, faults, serving, KV cache and gateway spend). The engine runs in this page; nothing is sent anywhere.'
    :'Connected to '+BASE+' (read-only; the token stays in this tab).'}
function setMode(m){
  if(!HOSTED||m===MODE&&!(m==='connect'&&!BASE))return;
  sessionStorage.setItem('is_mode',m);MODE=m;last=null;clear($('tbl'));clear($('warn'));$('status').textContent='';hideError();
  if(m==='demo'){BASE='';TOKEN='';$('login').hidden=true;$('app').hidden=false;renderMode();boot();return}
  BASE=sessionStorage.getItem('is_base')||'';TOKEN=sessionStorage.getItem('fo_token')||'';
  if(!BASE){showLogin(false);return}
  renderMode();boot()}
function fmtNum(v){return Number.isInteger(v)?String(v):String(+v.toFixed(4))}
function rangeText(c){return c.records.toLocaleString('en-US')+' rec · '+iso(c.from).slice(0,10)+(iso(c.to).slice(0,10)!==iso(c.from).slice(0,10)?' → '+iso(c.to).slice(0,10):'')}
function fit(){var q=$('q');q.rows=Math.min(16,Math.max(5,q.value.split('\\n').length+1))}
function insert(text){var q=$('q'),s=q.selectionStart,e=q.selectionEnd;q.value=q.value.slice(0,s)+text+q.value.slice(e);q.focus();q.selectionStart=q.selectionEnd=s+text.length;fit()}
function renderDatasets(){
  var box=$('datasets');clear(box);
  var list=schema.datasets.slice().sort(function(a,b){return (b.coverage?1:0)-(a.coverage?1:0)||a.name.localeCompare(b.name)});
  list.forEach(function(d){
    var c=d.coverage,item=el('div','ds'+(c?'':' absent')),head=el('button','ds-head');head.type='button';
    head.appendChild(el('span','ds-name',d.name));head.appendChild(el('span','ds-meta',c?rangeText(c):'not in this store'));
    head.title=d.grain;item.appendChild(head);
    var detail=el('div',null);detail.hidden=true;
    detail.appendChild(el('div','ds-detail',d.grain+(c?' · sources: '+Object.keys(c.sources).join(', '):' · nothing stored: not answerable here, not zero')));
    var use=el('button','btn','FROM '+d.name);use.type='button';use.addEventListener('click',function(){if(!$('q').value.trim())$('q').value='FROM '+d.name+' | SINCE 1h | LIMIT 100';else insert(d.name);$('q').focus()});
    detail.appendChild(use);
    var ul=el('ul','fields'),names=Object.keys(d.fields);
    if(c)Object.keys(c.fields).forEach(function(f){if(names.indexOf(f)<0)names.push(f)});
    names.sort().forEach(function(f){var m=d.fields[f]||{},li=el('li'),b=el('button');b.type='button';
      b.appendChild(el('span','f-name',f));b.appendChild(el('span','f-type',(m.type||'')+(m.unit?' · '+m.unit:'')+(m.percentile?' · percentile':'')+(m.counter?' · counter':'')));
      b.appendChild(el('span','f-fill',c&&c.fields[f]?Math.round(c.fields[f].fill*100)+'%':''));
      b.title=m.desc||'uncatalogued';b.addEventListener('click',function(){insert(f)});li.appendChild(b);ul.appendChild(li)});
    detail.appendChild(ul);item.appendChild(detail);
    head.addEventListener('click',function(){detail.hidden=!detail.hidden});
    box.appendChild(item)})}
function literal(type,v){if(type==='number'&&v!==''&&isFinite(+v))return String(+v);if(type==='duration'&&/^\\d+(ms|s|m|h|d)$/.test(v))return v;return '"'+String(v).replace(/\\\\/g,'\\\\\\\\').replace(/"/g,'\\\\"')+'"'}
function renderSaved(){
  var box=$('saved');clear(box);var form=el('div','form');form.id='savedform';box.appendChild(form);
  saved.forEach(function(s){var b=el('button','sv');b.type='button';b.appendChild(el('b',null,s.name));b.appendChild(el('span',null,s.description));
    b.addEventListener('click',function(){pickSaved(s.name)});b.dataset.name=s.name;box.appendChild(b)})}
function pickSaved(name,values){
  var s=saved.filter(function(x){return x.name===name})[0];if(!s)return;
  Array.prototype.forEach.call(document.querySelectorAll('.sv'),function(b){b.classList.toggle('on',b.dataset.name===name)});
  var f=$('savedform');clear(f);$('saved').scrollTop=0;f.appendChild(el('b',null,s.name));
  var inputs={};Object.keys(s.params).forEach(function(k){var p=s.params[k],lab=el('label',null,k+' ('+p.type+(p.required?', required':'')+')');var id='p_'+k;lab.htmlFor=id;
    var i=el('input');i.id=id;i.type=p.type==='number'?'number':'text';i.placeholder=p.default!==undefined?String(p.default):'';if(p.desc)i.title=p.desc;
    if(values&&values[k]!==undefined)i.value=values[k];inputs[k]=i;f.appendChild(lab);f.appendChild(i)});
  f.appendChild(el('pre',null,s.text));
  var bar=el('div','bar'),run=el('button','btn primary','Run'),open=el('button','btn','Open in editor');run.type=open.type='button';
  function vals(){var v={};Object.keys(inputs).forEach(function(k){if(inputs[k].value!=='')v[k]=s.params[k].type==='number'?+inputs[k].value:inputs[k].value});return v}
  run.addEventListener('click',function(){runSaved(name,vals())});
  open.addEventListener('click',function(){var v=vals(),t=s.text;Object.keys(s.params).forEach(function(k){var x=v[k]!==undefined?v[k]:s.params[k].default;if(x!==undefined)t=t.split('$'+k).join(literal(s.params[k].type,String(x)))});$('q').value=t.replace(/ \\| /g,'\\n| ');fit();$('q').focus()});
  bar.appendChild(run);bar.appendChild(open);f.appendChild(bar)}
function opts(){var o={},a=$('at').value.trim(),m=$('max').value.trim();if(a)o.at=/^\\d+(\\.\\d+)?$/.test(a)?+a:a;if(m)o.maxRows=+m;return o}
function setHash(h){h.at=$('at').value.trim();h.max=$('max').value.trim();var u=new URLSearchParams();Object.keys(h).forEach(function(k){if(h[k]!==''&&h[k]!==undefined)u.set(k,h[k])});history.replaceState(null,'','#'+u.toString())}
function busy(on){$('run').disabled=$('explain').disabled=on;$('status').textContent=on?'running…':$('status').textContent}
function runText(explain){var text=$('q').value;if(!text.trim())return;current={kind:'text'};setHash({q:text});var b=opts();b.query=text;if(explain)b.explain=true;go(api('/api/fleet-query',b),explain)}
function runSaved(name,params){current={kind:'saved',name:name,params:params};setHash({saved:name,p:JSON.stringify(params)});var b=opts();b.name=name;b.params=params;go(api('/api/fleet-query/saved',b),false)}
function go(p,explain){hideError();busy(true);p.then(function(r){busy(false);if(explain)showPlan(r);else showResult(r)}).catch(function(e){busy(false);if(!e||e.silent)return;showError(e)})}
function hideError(){$('err').hidden=true;$('loc').textContent=''}
function showError(e){var b=(e&&e.body)||{error:String(e)};$('err').hidden=false;$('err').textContent=(e.status===422?'Over budget: ':e.status===413?'Too large: ':'')+(b.error||b.message);$('status').textContent='';
  if(b.line&&current&&current.kind==='text'){var q=$('q'),lines=q.value.split('\\n'),off=0;for(var i=0;i<b.line-1&&i<lines.length;i++)off+=lines[i].length+1;off+=Math.max(0,b.column-1);
    var end=Math.min(q.value.length,off+1);q.focus();q.setSelectionRange(off,end);var lh=parseFloat(getComputedStyle(q).lineHeight)||20;q.scrollTop=Math.max(0,(b.line-2)*lh);
    $('loc').textContent='at line '+b.line+', column '+b.column}}
function showPlan(r){last=null;$('plan').hidden=false;$('plan').textContent=r.text+'\\n\\n'+JSON.stringify({grain:r.grain,window:r.window,clock:r.clock,stages:r.stages,fanout:r.fanout,budgets:r.budgets,warnings:r.warnings},null,2);
  clear($('tbl'));$('status').textContent='plan only: nothing was scanned';clear($('warn'));$('csv').disabled=$('jsonx').disabled=true;$('grain').textContent=''}
function cellText(v,c){if(v===null||v===undefined)return null;if(c.time&&typeof v==='number')return iso(v);if(typeof v==='number')return fmtNum(v);if(typeof v==='object')return JSON.stringify(v);return String(v)}
function base(name){var i=name.lastIndexOf('.');return i<0?name:name.slice(i+1)}
function showResult(r){
  last=r;sortCol=null;sortDir=1;$('plan').hidden=true;
  if(current&&current.kind==='saved'&&r.text)$('q').value=r.text.replace(/ \\| /g,'\\n| ');fit();
  var st=$('status');clear(st);
  function item(label,value){var s=el('span');s.appendChild(document.createTextNode(label+' '));s.appendChild(el('b',null,value));st.appendChild(s)}
  item('clock',r.clock?iso(r.clock.at)+' ('+r.clock.from+')':'–');item('rows',r.rows.length.toLocaleString('en-US'));item('scanned',r.stats.scanned.toLocaleString('en-US'));item('time',r.stats.elapsedMs+' ms');
  st.appendChild(el('span','pill '+r.status,r.status));
  var w=$('warn');clear(w);(r.warnings||[]).forEach(function(x){w.appendChild(el('li',null,x))});
  $('grain').textContent=r.grain||'';$('csv').disabled=$('jsonx').disabled=false;renderTable()}
function cmp(a,b){if(a===b)return 0;if(a===null||a===undefined)return 1;if(b===null||b===undefined)return -1;if(typeof a==='number'&&typeof b==='number')return (a-b)*sortDir;return String(a).localeCompare(String(b))*sortDir}
function renderTable(){
  var r=last,t=$('tbl');clear(t);if(!r)return;
  if(!r.rows.length){var tr0=el('tr'),td0=el('td','empty','No rows. Check the time window (the clock is the latest record unless at is set) and the dataset\\'s coverage on the left.');tr0.appendChild(td0);t.appendChild(tr0);return}
  var rows=r.rows.slice();if(sortCol!==null)rows.sort(function(a,b){return cmp(a[sortCol],b[sortCol])});
  var thead=el('thead'),hr=el('tr');
  r.columns.forEach(function(c){var th=el('th');th.appendChild(document.createTextNode(c.name));if(sortCol===c.name)th.appendChild(el('span','s',sortDir>0?'▲':'▼'));
    th.appendChild(el('span','u',c.time?'UTC':(c.unit||c.type||'')));th.title='sort by '+c.name;
    th.addEventListener('click',function(){if(sortCol===c.name)sortDir=-sortDir;else{sortCol=c.name;sortDir=1}renderTable()});hr.appendChild(th)});
  thead.appendChild(hr);t.appendChild(thead);
  var tb=el('tbody');
  rows.forEach(function(row){var tr=el('tr');r.columns.forEach(function(c){var v=row[c.name],txt=cellText(v,c),td=el('td');
    if(txt===null){td.appendChild(el('span','unk','unknown'))}
    else if(/(^|\\.)certainty$/.test(c.name)){td.appendChild(el('span','badge '+(/^(observed|inferred|unknown)$/.test(txt)?txt:'unknown'),txt))}
    else if(typeof v==='object'){td.appendChild(el('span','obj',txt))}
    else{td.textContent=txt;if(c.time&&typeof v==='number')td.className='time';else if(typeof v==='number')td.className='num'}
    if(txt!==null&&ENT[base(c.name)]&&typeof v!=='object'){td.classList.add('ent');td.title='filter: '+c.name+' = '+txt;td.addEventListener('click',function(){drill(c.name,v)})}
    tr.appendChild(td)});tb.appendChild(tr)});
  t.appendChild(tb)}
function drill(col,v){var text=(last&&last.text&&current&&current.kind==='saved')?last.text.replace(/ \\| /g,'\\n| '):$('q').value.replace(/\\s+$/,'');
  var lit=typeof v==='number'?String(v):'"'+String(v).replace(/\\\\/g,'\\\\\\\\').replace(/"/g,'\\\\"')+'"';$('q').value=text+'\\n| WHERE '+col+' = '+lit;fit();runText(false)}
function download(name,type,text){var a=el('a');a.href=URL.createObjectURL(new Blob([text],{type:type}));a.download=name;document.body.appendChild(a);a.click();setTimeout(function(){URL.revokeObjectURL(a.href);a.remove()},0)}
function csvCell(v,c){var s=cellText(v,c);if(s===null)return '';if(/^[=+\\-@\\t\\r]/.test(s))s="'"+s;return /[",\\n\\r]/.test(s)?'"'+s.replace(/"/g,'""')+'"':s}
function exportCsv(){if(!last)return;var cols=last.columns,lines=[cols.map(function(c){return csvCell(c.name,{})}).join(',')];last.rows.forEach(function(r){lines.push(cols.map(function(c){return csvCell(r[c.name],c)}).join(','))});download('fleet-query.csv','text/csv',lines.join('\\r\\n')+'\\r\\n')}
function exportJson(){if(last)download('fleet-query.json','application/json',JSON.stringify(last,null,1))}
function fromHash(){var h=new URLSearchParams(location.hash.slice(1));if(h.get('at'))$('at').value=h.get('at');if(h.get('max'))$('max').value=h.get('max');
  if(h.get('q')){$('q').value=h.get('q');return {kind:'text'}}
  if(h.get('saved')){var p={};try{p=JSON.parse(h.get('p')||'{}')}catch(e){p={}}return {kind:'saved',name:h.get('saved'),params:p&&typeof p==='object'?p:{}}}
  return null}
function tab(name){Array.prototype.forEach.call(document.querySelectorAll('.tabs button'),function(b){b.classList.toggle('on',b.dataset.tab===name)});$('datasets').hidden=name!=='datasets';$('saved').hidden=name!=='saved'}
function boot(){
  Promise.all([api('/api/fleet-query/schema'),api('/api/fleet-query/saved')]).then(function(x){schema=x[0];saved=x[1];renderDatasets();renderSaved();
    var n=schema.datasets.filter(function(d){return d.coverage}).length;$('who').textContent=n+' of '+schema.datasets.length+' datasets in '+(MODE==='demo'?'the demo fleet':'this store');
    if(pending){var p=pending;pending=null;if(p.kind==='text')runText(false);else{tab('saved');pickSaved(p.name,p.params);runSaved(p.name,p.params)}}
    else if(!$('q').value.trim()){var first=saved[0];if(first){tab('saved');pickSaved(first.name)}}})
  .catch(function(e){if(!e||e.silent)return;showError(e)})}
document.addEventListener('DOMContentLoaded',function(){
  $('run').addEventListener('click',function(){runText(false)});$('explain').addEventListener('click',function(){runText(true)});
  $('q').addEventListener('input',fit);$('q').addEventListener('keydown',function(e){if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();runText(false)}});
  $('csv').addEventListener('click',exportCsv);$('jsonx').addEventListener('click',exportJson);
  $('signin').addEventListener('click',login);$('tok').addEventListener('keydown',function(e){if(e.key==='Enter')login()});
  $('signout').addEventListener('click',function(){showLogin(false)});
  if(HOSTED){$('mdemo').addEventListener('click',function(){setMode('demo')});$('mconn').addEventListener('click',function(){setMode('connect')});
    $('todemo').addEventListener('click',function(){setMode('demo')});$('srv').addEventListener('keydown',function(e){if(e.key==='Enter')$('tok').focus()})}
  if(MODE==='connect'&&!BASE){MODE='demo';sessionStorage.setItem('is_mode','demo')}
  renderMode();
  Array.prototype.forEach.call(document.querySelectorAll('.tabs button'),function(b){b.addEventListener('click',function(){tab(b.dataset.tab)})});
  pending=fromHash();fit();boot()});
})();
`;

const sha = s => `'sha256-${crypto.createHash('sha256').update(s, 'utf8').digest('base64')}'`;

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// The sign-in card: a token on a server; on the hosted page, the server's address and a token (Connect), or back to
// the demo fleet.
const LOGIN_SERVER = `<div id="login" class="card login" hidden><h2>${NAME}</h2><p>A token with the read role runs queries. It stays in this tab only.</p>
<p id="loginmsg"></p><input id="tok" type="password" autocomplete="off" placeholder="bearer token" aria-label="bearer token"><button id="signin" class="btn primary" type="button">Sign in</button></div>`;
const LOGIN_HOSTED = `<div id="login" class="card login" hidden><h2>Connect ${NAME} to your fleetops</h2>
<p>Queries go from this page straight to your server, with a token that has the read role. The token stays in this tab only.</p>
<p id="loginmsg"></p>
<label for="srv">Server</label><input id="srv" type="url" autocomplete="off" placeholder="https://fleetops.example.com or http://localhost:9401" spellcheck="false">
<label for="tok">Token (empty for a server running without tokens on localhost)</label><input id="tok" type="password" autocomplete="off" placeholder="bearer token">
<div class="row"><button id="signin" class="btn primary" type="button">Connect</button><button id="todemo" class="btn" type="button">Use the demo fleet</button></div>
<small>The server has to allow this page: <code>fleetops serve --tokens FILE --cors-origin ORIGIN</code> (or <code>fleetops query ui --cors-origin ORIGIN</code>), with this page's origin as ORIGIN. A server that is not on localhost has to be https.</small></div>`;

// The page. hosted: the Pages build (demo fleet in the page, or Connect); otherwise the server's page (same-origin API).
// csp: a <meta> Content-Security-Policy for a page served without headers; scripts: inline scripts to run before
// the page's own (the hosted engine); after: HTML put just before </body> (the side menu).
export function pageHtml({ hosted = false, csp = null, scripts = [], after = '' } = {}) {
  const top = `<header class="top"><h1>${NAME}</h1><span class="sub">${esc(TAGLINE)}</span><span class="spacer"></span>${hosted ? '<span class="modes" role="group" aria-label="Data"><button type="button" id="mdemo" class="on">Demo fleet</button><button type="button" id="mconn">Your fleetops</button></span>' : ''}<span class="sub" id="who"></span><button id="signout" class="btn" type="button">Sign out</button></header>${hosted ? '<p id="banner" class="banner" role="status"></p>' : ''}`;
  return `<!doctype html>
<html lang="en"${hosted ? ' data-mode="hosted"' : ''}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${csp ? `<meta http-equiv="Content-Security-Policy" content="${esc(csp)}">\n` : ''}<title>${NAME}: ${esc(TAGLINE)}</title><meta name="description" content="${NAME}: query GPUs, pods, serving, KV cache and cost across a fleet in one read-only language."><meta name="color-scheme" content="light dark"><style>${CSS}</style></head>
<body>
${hosted ? LOGIN_HOSTED : LOGIN_SERVER}
<div id="app">
${top}
<main class="layout">
<aside class="side card"><div class="tabs" role="tablist"><button type="button" data-tab="datasets" class="on">Datasets</button><button type="button" data-tab="saved">Saved queries</button></div>
<div id="datasets" class="panel"></div><div id="saved" class="panel" hidden></div></aside>
<section class="work">
<div class="editor card"><label for="q" class="lbl">Query: FROM dataset | SINCE 1h | WHERE … | FOLLOW holder AS h | SUMMARIZE … BY … | SORT … | LIMIT …</label>
<textarea id="q" spellcheck="false" autocomplete="off" autocapitalize="off"></textarea><div id="loc" class="loc"></div>
<div class="bar"><button id="run" class="btn primary" type="button">Run</button><button id="explain" class="btn" type="button">Explain</button>
<label>at <input id="at" placeholder="latest record" title="the query clock: an ISO time or epoch seconds; empty means the dataset's latest record"></label>
<label>max rows <input id="max" type="number" min="1" max="10000" placeholder="1000"></label><span class="hint">Ctrl/⌘ + Enter runs</span></div></div>
<div id="err" class="err" hidden role="alert"></div>
<div id="status" class="status" aria-live="polite"></div>
<ul id="warn" class="warn"></ul>
<div class="tools"><button id="csv" class="btn" type="button" disabled>Export CSV</button><button id="jsonx" class="btn" type="button" disabled>Export JSON</button><span id="grain" class="grain"></span></div>
<div class="tablewrap"><table id="tbl"></table></div>
<pre id="plan" hidden></pre>
</section></main></div>
${scripts.map(s => `<script>${s}</script>\n`).join('')}<script>${SCRIPT}</script>
${after}</body></html>`;
}

// The server's page: the side menu links to the hosted tools; the policy allows the page's script and style, the
// menu's script and the style it puts in its shadow root, each by hash, and requests to this origin only.
const MENU = menuScript();
const MENU_TAG = MENU && !/<\/script/i.test(MENU) ? `<script data-root="${PAGES_URL}" data-current="infrascry">\n${MENU}</script>\n` : '';
const MENU_STYLE = MENU_TAG ? (MENU.match(/<style>([\s\S]*?)<\/style>/) || [])[1] : undefined;
export const QUERY_HTML = pageHtml({ after: MENU_TAG });
export const PAGE_CSP = `default-src 'none'; script-src ${sha(SCRIPT)}${MENU_TAG ? ` ${sha(`\n${MENU}`)}` : ''}; style-src ${sha(CSS)}${MENU_STYLE !== undefined ? ` ${sha(MENU_STYLE)}` : ''}; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
export { CSS, SCRIPT };
export const PAGE_HEADERS = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer', 'content-security-policy': PAGE_CSP };

// ---- the standalone page `fleetops query run --html FILE` writes: no script at all, every value escaped -------------
const isoOf = t => new Date(t * 1000).toISOString().replace('.000Z', 'Z');
const STATIC_CSS = `${CSS.slice(0, CSS.indexOf('*{box-sizing'))}*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.45 var(--sans);padding:16px}
h1{font-size:16px;margin:0 0 8px}h1 .tag{font-weight:400;color:var(--muted);font-size:13px}pre.q{white-space:pre-wrap;word-break:break-word;font:13px/1.5 var(--mono);background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:8px;margin:0 0 10px}
.status{color:var(--muted);font-size:13px;margin:0 0 6px}.status b{color:var(--ink)}
ul.warn{margin:0 0 8px;padding:0;list-style:none}ul.warn li{background:var(--warn-bg);color:var(--warn-ink);border-radius:6px;padding:5px 9px;margin:0 0 4px;font-size:13px}
.tablewrap{overflow:auto;border:1px solid var(--line);border-radius:8px;background:var(--panel)}
table{border-collapse:collapse;width:max-content;min-width:100%;font-size:13px}
th,td{padding:5px 10px;border-bottom:1px solid var(--line);white-space:nowrap;text-align:left;vertical-align:top}
th{background:var(--panel)}th .u{display:block;font-weight:400;color:var(--muted);font-size:11px}
td.num{text-align:right;font-variant-numeric:tabular-nums}td.time{font-family:var(--mono);font-size:12px}
.unk{color:var(--unk);font-style:italic}.obj{font-family:var(--mono);font-size:12px;color:var(--muted)}
.badge{font-size:11px;padding:1px 7px;border-radius:9px;border:1px solid currentColor}.badge.observed{color:var(--ok)}.badge.inferred{color:var(--inf)}.badge.unknown{color:var(--unk)}`;

export function resultHtml(r) {
  const cell = (v, c) => {
    if (v === null || v === undefined) return '<td><span class="unk">unknown</span></td>';
    if (/(^|\.)certainty$/.test(c.name)) { const s = String(v), k = /^(observed|inferred|unknown)$/.test(s) ? s : 'unknown'; return `<td><span class="badge ${k}">${esc(s)}</span></td>`; }
    if (typeof v === 'object') return `<td><span class="obj">${esc(JSON.stringify(v))}</span></td>`;
    if (c.time && typeof v === 'number') return `<td class="time">${esc(isoOf(v))}</td>`;
    if (typeof v === 'number') return `<td class="num">${esc(Number.isInteger(v) ? v : +v.toFixed(4))}</td>`;
    return `<td>${esc(v)}</td>`;
  };
  // a time column is shown as ISO UTC, so its header says so (the JSON result keeps the store's unit)
  const head = r.columns.map(c => `<th>${esc(c.name)}<span class="u">${esc(c.time ? 'UTC' : c.unit || c.type || '')}</span></th>`).join('');
  const body = r.rows.length ? r.rows.map(row => `<tr>${r.columns.map(c => cell(row[c.name], c)).join('')}</tr>`).join('\n')
    : `<tr><td>No rows.</td></tr>`;
  const status = [`clock <b>${r.clock ? esc(`${isoOf(r.clock.at)} (${r.clock.from})`) : '–'}</b>`, `rows <b>${r.rows.length}</b>`, `scanned <b>${r.stats.scanned}</b>`, `<b>${esc(r.status)}</b>`, esc(r.grain || '')].join(' · ');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${sha(STATIC_CSS)}">
<meta name="color-scheme" content="light dark"><title>${NAME} result</title><style>${STATIC_CSS}</style></head>
<body><h1>${NAME} <small class="tag">${esc(TAGLINE)}</small></h1><pre class="q">${esc(r.text)}</pre><p class="status">${status}</p>
<ul class="warn">${(r.warnings || []).map(w => `<li>${esc(w)}</li>`).join('')}</ul>
<div class="tablewrap"><table><thead><tr>${head}</tr></thead><tbody>
${body}
</tbody></table></div></body></html>
`;
}
