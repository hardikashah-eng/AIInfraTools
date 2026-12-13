// Builds dist/studio/decide/index.html: Studio Decide, which chips for one workload across vendors, as one
// self-contained page. It carries the Inference Sizer's engine (accelerators, catalog, model), the Decide model
// (src/studio/decide-model.mjs) and, per vendor, what this stack sees on that vendor's chips: the gpu-health checks its
// profile can run and whether the chart's collector keeps its exporter's metrics, computed here from those sources.
// Nothing is fetched at run time.
//
//   node build-decide.mjs           write dist/studio/decide/index.html
//   node build-decide.mjs --check   fail if it is out of date (the fleetops tests check this too)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { VENDORS, CHECKS } from '../gpu-health/src/vendors.mjs';
import { INPUTS, DEFAULT_CHIPS, DEFAULT_MODEL } from './src/studio/decide-model.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
export const OUT = path.join(here, 'dist/studio/decide/index.html');
const requireCjs = createRequire(import.meta.url);
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
export const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

// ---- what this stack sees per vendor ---------------------------------------------------------------------------------
// gpu-health: the sample fields each vendor's profile maps (its exporter's metrics, or the TPU collector's JSONL), and
// so the health checks that can run; the chart: whether the collector's keep-list takes that exporter's series
export function telemetry({ vendors = VENDORS, checks = CHECKS, collectorYaml = read('deploy/helm/aiinfratools/templates/collector.yaml'), tpuCollector = read('gpu-health/tools/tpu-collect.py') } = {}) {
  const keepSrc = (collectorYaml.match(/source_labels: \[__name__\], regex: '([^']+)', action: keep/) || [])[1];
  if (!keepSrc) throw new Error('collector.yaml: no __name__ keep rule found');
  const keep = new RegExp(`^(?:${keepSrc})$`);
  const out = {};
  for (const [key, v] of Object.entries(vendors)) {
    const fieldsMap = (v.mapping && v.mapping.fields) || {};
    const fields = new Set(Object.values(fieldsMap).filter(Array.isArray).map(x => x[0]));
    if (v.mapping && v.mapping.tensorFrom) fields.add('tensor');
    let metric = Object.keys(fieldsMap).find(k => fieldsMap[k][0] === 'sm') || Object.keys(fieldsMap)[0] || null;
    if (!Object.keys(fieldsMap).length && key === 'tpu') { for (const m of tpuCollector.matchAll(/s\['(\w+)'\]\s*=/g)) fields.add(m[1]); metric = null; }
    metric = metric && metric.replace(/\{.*$/, '');
    const run = Object.keys(checks).filter(c => checks[c].some(f => fields.has(f)));
    out[key] = { name: v.name, checks: run, blind: Object.keys(checks).filter(c => !run.includes(c)), collected: metric ? keep.test(metric) : null, metric };
  }
  return out;
}

// ---- the page --------------------------------------------------------------------------------------------------------
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function modelScript() {
  const src = read('fleetops/src/studio/decide-model.mjs'), names = [];
  if (/^import\b/m.test(src)) throw new Error('decide-model.mjs: the bundled model has no imports');
  const body = src.split('\n').map((line, n) => {
    const m = line.match(/^export (function|const) ([A-Za-z_$][\w$]*)/);
    if (m) { names.push(m[2]); return line.slice('export '.length); }
    if (/^export\b/.test(line)) throw new Error(`decide-model.mjs:${n + 1}: only exported functions and consts can be bundled`);
    return line;
  }).join('\n');
  return `window.DecideModel = (() => {\n${body}\nreturn { ${names.join(', ')} };\n})();`;
}

const STYLE = `:root{--ink:#16181d;--muted:#5b616e;--line:#e3e5ea;--card:#fff;--bg:#f6f7f9;--accent:#2457d6;--chip:#eef2fc;--bad:#c62828;--warn:#b26a00;--ok:#2e7d32}
@media (prefers-color-scheme:dark){:root{--ink:#e9eaee;--muted:#a0a6b3;--line:#2b2f38;--card:#181b21;--bg:#111318;--accent:#7ea2ff;--chip:#1d2433;--bad:#ff6b6b;--warn:#ffb74d;--ok:#81c784}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header{display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;padding:14px 24px;background:var(--card);border-bottom:1px solid var(--line)}
header h1{font-size:18px;margin:0}header h1 a{color:inherit;text-decoration:none}header .tag{color:var(--muted);flex:1 1 300px}
nav.views{display:flex;gap:4px;padding:0 24px;background:var(--card);border-bottom:1px solid var(--line)}nav.views a{padding:10px 14px;color:var(--muted);text-decoration:none;border-bottom:2px solid transparent}
nav.views a[aria-current=page]{color:var(--ink);border-color:var(--accent);font-weight:600}
main{max-width:1240px;margin:0 auto;padding:20px 24px 48px}h2{font-size:16px;margin:0 0 6px}a{color:var(--accent)}
form{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:10px 14px;background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px}
label{display:flex;flex-direction:column;gap:3px;font-size:12px;color:var(--muted)}input,select{padding:6px 8px;border:1px solid var(--line);border-radius:6px;background:var(--card);color:var(--ink);font:inherit}
fieldset{grid-column:1/-1;border:0;padding:0;margin:0}legend{font-size:12px;color:var(--muted);margin-bottom:4px}.chips{display:flex;flex-wrap:wrap;gap:6px 14px}
.chips label{flex-direction:row;align-items:center;gap:5px;color:var(--ink);font-size:13px}.chips .vg{display:flex;gap:10px;align-items:center;padding:3px 0}.chips .vg b{font-size:12px;color:var(--muted);min-width:76px}
.acts{grid-column:1/-1;display:flex;gap:8px;flex-wrap:wrap}.btn{padding:7px 12px;border:1px solid var(--accent);border-radius:8px;background:var(--card);color:var(--accent);font:inherit;cursor:pointer}.btn.primary{background:var(--accent);color:#fff}
.pick{background:var(--card);border:1px solid var(--line);border-left:4px solid var(--ok);border-radius:10px;padding:12px 16px;margin:18px 0 12px}.pick.none{border-left-color:var(--bad)}.pick p{margin:4px 0}.sum{color:var(--muted);font-size:12.5px}
table.rank{width:100%;border-collapse:collapse;background:var(--card);border:1px solid var(--line);border-radius:10px;overflow:hidden}
.rank th,.rank td{text-align:left;vertical-align:top;padding:8px 10px;border-bottom:1px solid var(--line)}.rank th{font-size:12px;color:var(--muted);font-weight:600}
.rank td.n{text-align:right;white-space:nowrap}.rank small{color:var(--muted)}tr.picked{outline:2px solid var(--ok);outline-offset:-2px}tr.nofit td{opacity:.65}
.v{font-size:12px;color:var(--muted)}.ev{font-size:11px;border-radius:999px;padding:0 7px;border:1px solid var(--line)}.ev.est{border-color:var(--warn);color:var(--warn)}.ev.meas{border-color:var(--ok);color:var(--ok)}
.risks{margin:0;padding-left:16px;font-size:12.5px}.risks li.warn{color:var(--warn)}.risks li.info{color:var(--muted)}.w{color:var(--warn)}
textarea{width:100%;min-height:180px;margin-top:10px;font:12px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:8px;padding:10px}
.note{color:var(--muted);font-size:12px;margin-top:12px}code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}footer{max-width:1240px;margin:0 auto;padding:0 24px 32px;color:var(--muted);font-size:12px}`;

// the page: reads the form (and the URL hash, so a decision can be shared as a link), runs DecideModel.decide on the
// bundled engine, and shows the view; the memo is Markdown for a review or a ticket
const SCRIPT = `(function(){
  var D = window.DecideModel, E = { Model: window.SizerModel, Catalog: window.SizerCatalog, Registry: window.AIInfraAccelerators, telemetry: window.DecideTelemetry };
  var $ = function (s) { return document.querySelector(s); }, form = $('#req'), out = $('#out'), memoBox = $('#memo');
  function read() {
    var r = { model: form.model.value, basis: form.basis.value, chips: [], inputs: {} };
    Array.prototype.forEach.call(form.querySelectorAll('input[name=chip]:checked'), function (c) { r.chips.push(c.value); });
    D.INPUTS.forEach(function (i) { if (form[i.k].value !== '') r.inputs[i.k] = +form[i.k].value; });
    return r;
  }
  function toHash(r) { return '#model=' + encodeURIComponent(r.model) + '&chips=' + encodeURIComponent(r.chips.join(',')) + '&basis=' + r.basis + D.INPUTS.map(function (i) { return r.inputs[i.k] != null ? '&' + i.k + '=' + r.inputs[i.k] : ''; }).join(''); }
  function fromHash() {
    var h = {}; location.hash.slice(1).split('&').forEach(function (kv) { var i = kv.indexOf('='); if (i > 0) h[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1)); });
    if (h.model && form.model.querySelector('option[value="' + CSS.escape(h.model) + '"]')) form.model.value = h.model;
    if (h.basis === 'own' || h.basis === 'rent') form.basis.value = h.basis;
    if (h.chips) { var want = h.chips.split(','); Array.prototype.forEach.call(form.querySelectorAll('input[name=chip]'), function (c) { c.checked = want.indexOf(c.value) >= 0; }); }
    D.INPUTS.forEach(function (i) { if (h[i.k] != null && isFinite(+h[i.k])) form[i.k].value = h[i.k]; });
  }
  var last = null;
  function run() {
    var r = read();
    if (!r.chips.length) { out.innerHTML = '<section class="pick none"><h2>Pick at least one chip</h2></section>'; return; }
    try { last = D.decide(r, E); out.innerHTML = D.view(last); memoBox.hidden = true; history.replaceState(null, '', toHash(r)); }
    catch (e) { out.textContent = String(e.message || e); }
  }
  form.addEventListener('change', run);
  form.addEventListener('submit', function (e) { e.preventDefault(); run(); });
  $('#showmemo').addEventListener('click', function () { if (!last) return; memoBox.hidden = false; memoBox.value = D.memo(last); memoBox.select(); });
  $('#copymemo').addEventListener('click', function () { if (!last) return; var t = D.memo(last); if (navigator.clipboard) navigator.clipboard.writeText(t).then(function () { $('#copymemo').textContent = 'Copied'; setTimeout(function () { $('#copymemo').textContent = 'Copy decision memo'; }, 1500); }); else { memoBox.hidden = false; memoBox.value = t; memoBox.select(); } });
  fromHash(); run();
})();`;

export function decideHtml() {
  // the form's options come from the same catalog the page bundles
  const C = requireCjs(path.join(ROOT, 'inference-sizer/src/catalog.js'));
  const byVendor = new Map();
  for (const g of C.GPUS) { const k = g.vendor || 'Other'; if (!byVendor.has(k)) byVendor.set(k, []); byVendor.get(k).push(g); }
  const defaults = { conc: 500, avgIn: 2000, peakIn: 16000, avgOut: 400, ttft: 1000, tpot: 30 };
  const scripts = [read('inference-sizer/src/accelerators.js'), read('inference-sizer/src/catalog.js'), read('inference-sizer/src/model.js'),
    `window.DecideTelemetry = ${JSON.stringify(telemetry())};`, modelScript()];
  for (const s of scripts.concat(SCRIPT)) if (/<\/script/i.test(s)) throw new Error('a script contains a closing script tag');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<title>Decide · Intelligence Studio · AIInfraTools</title><style>${STYLE}</style></head>
<body>
<header><h1><a href="../">Intelligence Studio</a></h1><span class="tag">Decide: which chips for one workload, across NVIDIA, AMD, Intel, AWS, Google and SambaNova. Cost, latency headroom, how the figures were obtained, and what this stack can see on each.</span></header>
<nav class="views"><a href="../#home">Home</a><a href="../#fleet">Fleet map</a><a href="../#investigate">Investigate</a><a href="./" aria-current="page">Decide</a></nav>
<main>
<form id="req" autocomplete="off">
<label>Model<select name="model">${C.MODELS.map(m => `<option value="${esc(m.id)}"${m.id === DEFAULT_MODEL ? ' selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>
${INPUTS.map(i => `<label>${esc(i.label)}${i.unit ? ` (${esc(i.unit)})` : ''}<input name="${esc(i.k)}" type="number" min="0" step="any" value="${esc(defaults[i.k])}"></label>`).join('\n')}
<label>Prices<select name="basis"><option value="rent">Rented ($/chip-hour)</option><option value="own">Owned (amortized, where known)</option></select></label>
<fieldset><legend>Chips to compare</legend><div class="chips">${[...byVendor].map(([v, gs]) => `<div class="vg"><b>${esc(v)}</b>${gs.map(g => `<label><input type="checkbox" name="chip" value="${esc(g.id)}"${DEFAULT_CHIPS.includes(g.id) ? ' checked' : ''}>${esc(g.id)}</label>`).join('')}</div>`).join('')}</div></fieldset>
<div class="acts"><button class="btn primary" type="submit">Decide</button><button class="btn" type="button" id="copymemo">Copy decision memo</button><button class="btn" type="button" id="showmemo">Show memo</button></div>
</form>
<textarea id="memo" hidden readonly aria-label="Decision memo (Markdown)"></textarea>
<div id="out" aria-live="polite"><noscript>Decide runs in your browser and needs JavaScript.</noscript></div>
</main>
<footer>Computed in this page with the <a href="../../sizer/">Inference Sizer</a>'s engine; nothing is fetched or sent. Health checks per vendor come from gpu-health's profiles, and collection from the Helm chart's collector (check a real cluster with <code>aiinfra preflight</code>). Share a decision by its link: the inputs are in the address.</footer>
${scripts.map(s => `<script>\n${s}\n</script>`).join('\n')}
<script>
${SCRIPT}
</script>
</body></html>
`;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = decideHtml();
  if (process.argv.includes('--check')) {
    const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    if (current !== out) { console.error('dist/studio/decide/index.html is out of date: run npm run build in fleetops/'); process.exit(1); }
    console.log('dist/studio/decide/index.html is up to date');
  } else {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, out);
    console.log(`dist/studio/decide/index.html written (${(out.length / 1024).toFixed(0)} KB)`);
  }
}
