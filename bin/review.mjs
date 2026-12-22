#!/usr/bin/env node
// aiinfra review: the Hybrid Inference Review pilot report. What runs where (on-prem, neocloud, API), at what cost
// per token on each site, within the residency policy, and what moving it would save.
//
//   aiinfra review REVIEW.yaml [--format text|md|html] [--out FILE] [--json] [--fail]
//   aiinfra review --demo [--format html --out review.html]   three sites on three vendors' chips and an API
//   aiinfra review --example                                    print the demo's review file, to start your own
//
//   Cost       each workload on each site: GPUs the Inference Sizer provisions for its traffic and latency targets
//              at the site's $/GPU-hour, or the API's token prices; $ a year and $ per million tokens
//   Placement  the cheapest site each workload's data may go to, GPUs a site has left counted; savings against
//              where it runs today
//   Residency  a workload running where its data class may not go, a workload with no compliant site, and, with
//              `gateway:`, every gateway path (fallbacks included) that leaves the allowed regions
//              (aiinfra inference residency)
//   Sources    where every price and count came from
//
// --fail exits 3 when there is a residency violation (for CI). The report only reads: it runs the Inference Sizer and
// aiinfra inference residency with --json, and writes only --out. Method: docs/REVIEW.md in the repository.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml, toYaml } from '../inference-ops/src/cli.mjs';
import { matches } from '../inference-ops/src/residency.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOURS = 8760, SECONDS = HOURS * 3600;
const GPU_KINDS = new Set(['onprem', 'neocloud', 'cloud']);
const REG = createRequire(import.meta.url)('../inference-sizer/src/accelerators.js');

// Three sites on NVIDIA, AMD and Intel chips and one API. Every price is an example, not a quote: the GPU prices are
// the Inference Sizer catalog's placeholders (inference-sizer/src/accelerators.js: `onprem` for the on-prem site,
// `price` for rented ones) and the API price is the one in inference-ops/examples/spill-options.yaml.
export const DEMO = {
  name: 'Example hybrid inference review',
  policy: 'inference-ops/examples/residency-policy.yaml',
  gateway: 'inference-ops/examples/residency-litellm.yaml',
  sites: [
    { name: 'fra-dc1', kind: 'onprem', region: 'fra-dc1', gpu: 'H100', gpus: 32, price_per_gpu_hour: 1.4, price_source: 'example: Inference Sizer catalog on-prem placeholder for H100, not a quote' },
    { name: 'ams-neocloud', kind: 'neocloud', region: 'ams-neocloud', gpu: 'MI300X', price_per_gpu_hour: 2.6, price_source: 'example: Inference Sizer catalog rent placeholder for MI300X, not a quote' },
    { name: 'us-neocloud', kind: 'neocloud', region: 'us-east', gpu: 'Gaudi3', price_per_gpu_hour: 2.2, price_source: 'example: Inference Sizer catalog rent placeholder for Gaudi 3, not a quote' },
    { name: 'api-us', kind: 'api', region: 'us', models: ['llama33-70b', 'qwen3-32b', 'llama31-8b'], in_per_mtok: 0.88, out_per_mtok: 0.88, price_source: 'example: inference-ops/examples/spill-options.yaml, not a quote' },
  ],
  workloads: [
    { name: 'support-agent', model: 'llama33-70b', rps: 3, peak_factor: 2, isl: 2000, osl: 400, current: 'api-us' },
    { name: 'chat-global', model: 'llama33-70b', rps: 0.5, peak_factor: 3, isl: 1500, osl: 300, current: 'fra-dc1' },
    { name: 'code-assist', model: 'qwen3-32b', rps: 6, peak_factor: 2, isl: 4000, osl: 300, tpot_ms: 25, current: 'us-neocloud' },
  ],
};

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { o._.push(a); continue; }
    const k = a.slice(2), n = argv[i + 1];
    o[k] = ['json', 'demo', 'example', 'fail', 'help'].includes(k) || n === undefined || n.startsWith('--') ? true : (i++, n);
  }
  return o;
}
const readData = f => { const t = fs.readFileSync(f, 'utf8'); return /\.json$/i.test(f) ? JSON.parse(t) : parseYaml(t); };
function cli(file, a) {
  const r = spawnSync(process.execPath, [path.join(ROOT, file), ...a], { encoding: 'utf8', maxBuffer: 64 << 20 });
  try { const j = JSON.parse(r.stdout); return j && j.error ? { error: String(j.error) } : j; } catch { return { error: (r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n').pop() }; }
}
const posNum = (v, what) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new Error(`${what} must be a number ≥ 0 (got ${v})`); return n; };

// ---- input --------------------------------------------------------------------------------------------------------
export function normalize(rv, base = ROOT) {
  if (!rv || typeof rv !== 'object') throw new Error('the review file holds no map');
  const sites = [].concat(rv.sites || []), wls = [].concat(rv.workloads || []);
  if (!sites.length || !wls.length) throw new Error('a review needs sites: and workloads:');
  const names = new Set();
  for (const s of sites) {
    if (!s.name) throw new Error('every site needs a name');
    if (names.has(s.name)) throw new Error(`site ${s.name} is listed twice`); names.add(s.name);
    s.kind = String(s.kind || (s.gpu ? 'onprem' : 'api'));
    if (s.kind === 'api') { posNum(s.in_per_mtok, `site ${s.name}: in_per_mtok`); posNum(s.out_per_mtok, `site ${s.name}: out_per_mtok`); }
    else if (!GPU_KINDS.has(s.kind)) throw new Error(`site ${s.name}: kind is onprem, neocloud, cloud or api (got ${s.kind})`);
    else if (!s.gpu) throw new Error(`site ${s.name}: a ${s.kind} site needs gpu: (an Inference Sizer id, e.g. H100, MI300X, Gaudi3)`);
    if (s.gpus != null) posNum(s.gpus, `site ${s.name}: gpus`);
    if (s.price_per_gpu_hour != null) posNum(s.price_per_gpu_hour, `site ${s.name}: price_per_gpu_hour`);
  }
  for (const w of wls) {
    if (!w.name || !w.model) throw new Error('every workload needs a name and a model (an Inference Sizer id)');
    posNum(w.rps, `workload ${w.name}: rps`);
    if (w.current != null && !names.has(w.current)) throw new Error(`workload ${w.name}: current site ${w.current} is not in sites:`);
  }
  const at = f => (f && typeof f === 'string' ? path.resolve(base, f) : null);
  const policyFile = at(rv.policy), policy = policyFile ? readData(policyFile) : rv.policy && typeof rv.policy === 'object' ? rv.policy : { classes: {} };
  return { name: rv.name || 'Hybrid inference review', policy, policyFile, gatewayFile: at(rv.gateway), sites, workloads: wls };
}

// the data class: given (data:), else the policy class whose groups name the workload
export function classOf(w, policy) {
  const C = (policy && policy.classes) || {};
  if (w.data) { if (!C[w.data]) return { name: w.data, allowed: null, source: 'data: (not in the policy)' }; return { name: w.data, allowed: C[w.data].allowed, source: 'data:' }; }
  for (const [name, c] of Object.entries(C)) if (matches(c.groups, w.name)) return { name, allowed: c.allowed, source: `policy groups of ${name}` };
  return null;
}
// a site with no region can't be shown to be allowed; an unclassified workload is checked nowhere (and said so)
const allowedOn = (cls, s) => !cls || (cls.allowed ? !!s.region && matches(cls.allowed, s.region) : false);

// ---- cost of one workload on one site -----------------------------------------------------------------------------
export function option(w, s, sizer = sizeOn) {
  const isl = Number(w.isl ?? 2000), osl = Number(w.osl ?? 400), rps = Number(w.rps);
  const tokensYear = rps * SECONDS * (isl + osl), outYear = rps * SECONDS * osl;
  const per = y => ({ perYear: y, perMTokens: tokensYear > 0 ? y / (tokensYear / 1e6) : null, perMOutputTokens: outYear > 0 ? y / (outYear / 1e6) : null });
  if (s.kind === 'api') {
    if (s.models && !matches(s.models, w.model)) return { site: s.name, fits: false, why: `${s.name} does not serve ${w.model}` };
    return { site: s.name, fits: true, gpus: 0, ...per(rps * SECONDS * (isl * s.in_per_mtok + osl * s.out_per_mtok) / 1e6) };
  }
  const r = sizer(w, s, { isl, osl, rps });
  if (r.error) return { site: s.name, fits: false, why: `Inference Sizer: ${r.error}` };
  if (!r.found) return { site: s.name, fits: false, why: `no ${s.gpu} layout meets TTFT ${r.targets ? r.targets.ttftMs : '?'} ms / TPOT ${r.targets ? r.targets.tpotMs : '?'} ms` };
  return { site: s.name, fits: true, gpus: r.provisionedGpus, mode: r.mode, pricePerGpuHour: r.pricePerGpuHour, ...per(r.costPerHour * HOURS) };
}

// the price a GPU site with no price_per_gpu_hour is sized at: the catalog's amortized on-prem placeholder (`onprem`)
// for an on-prem site, its rent placeholder (`price`) for a rented one (inference-sizer/src/accelerators.js). The
// sizer alone only knows the rent figure, which made owned GPUs cost as much as rented ones.
export function placeholderPrice(s) {
  const a = REG.ACCELERATORS.find(x => x.id === s.gpu);
  if (!a) return null;
  if (s.kind === 'onprem' && a.onprem != null) return { price: a.onprem, source: `the Inference Sizer catalog's amortized on-prem placeholder for ${a.id}, not a quote: give price_per_gpu_hour` };
  return { price: a.price, source: `the Inference Sizer catalog's rent placeholder for ${a.id}${s.kind === 'onprem' ? ' (the catalog has no on-prem figure for it)' : ''}, not a quote: give price_per_gpu_hour` };
}

// the sizer at the workload's average rate (dau = rps × 86,400, one request each) with its peak factor and targets
function sizeOn(w, s, { isl, osl, rps }) {
  const price = s.price_per_gpu_hour ?? (placeholderPrice(s) || {}).price;
  const set = { dau: rps * 86400, rpu: 1, peakFactor: w.peak_factor ?? 3, concSource: 'dau', avgIn: isl, avgOut: osl, ...(isl > 16000 ? { peakIn: isl } : {}), ...(osl > 2000 ? { peakOut: osl } : {}),
    ...(w.ttft_ms != null ? { ttft: w.ttft_ms } : {}), ...(w.tpot_ms != null ? { tpot: w.tpot_ms } : {}), ...(price != null ? { price } : {}), ...(w.sizer || {}) };
  return cli('inference-sizer/tools/size.mjs', ['--model', w.model, '--gpu', s.gpu, ...Object.entries(set).flatMap(([k, v]) => ['--set', `${k}=${v}`]), '--json']);
}

// ---- the review ---------------------------------------------------------------------------------------------------
export function review(input, { sizer, gateway = gatewayAudit } = {}) {
  const R = input, findings = [], sources = [];
  const rows = R.workloads.map(w => {
    const cls = classOf(w, R.policy);
    const options = R.sites.map(s => ({ ...option(w, s, sizer), allowed: allowedOn(cls, s), region: s.region || null }));
    return { name: w.name, model: w.model, rps: Number(w.rps), isl: Number(w.isl ?? 2000), osl: Number(w.osl ?? 400), class: cls ? cls.name : null, classSource: cls ? cls.source : null, allowedRegions: cls && cls.allowed ? [].concat(cls.allowed) : null, current: w.current || null, options };
  });

  // placement: the workload that loses most by missing its best site picks first; GPUs a site has are used up
  const left = Object.fromEntries(R.sites.filter(s => s.gpus != null).map(s => [s.name, Number(s.gpus)]));
  const ok = r => r.options.filter(x => x.fits && x.allowed).sort((a, b) => a.perYear - b.perYear);
  const regret = r => { const o = ok(r); return o.length > 1 ? o[1].perYear - o[0].perYear : o.length ? Infinity : -1; };
  for (const r of [...rows].sort((a, b) => regret(b) - regret(a) || a.name.localeCompare(b.name))) {
    const pick = ok(r).find(x => !(x.site in left) || x.gpus <= left[x.site]);
    const cur = r.current ? r.options.find(x => x.site === r.current) : null;
    if (pick && pick.site in left) left[pick.site] -= pick.gpus;
    r.proposed = pick ? pick.site : null;
    r.currentPerYear = cur && cur.fits ? cur.perYear : null;
    r.proposedPerYear = pick ? pick.perYear : null;
    r.savingsPerYear = r.currentPerYear != null && pick ? r.currentPerYear - pick.perYear : null;
    if (cur && !cur.allowed && r.class) findings.push({ severity: 'violation', kind: 'placement', workload: r.name, site: cur.site, why: `${r.name} carries ${r.class} data and runs on ${cur.site} (region ${cur.region || 'not given'}), outside ${(r.allowedRegions || ['no allowed region: the class is not in the policy']).join(', ')}` });
    if (!pick) findings.push({ severity: 'violation', kind: 'no-site', workload: r.name, why: ok(r).length ? `every compliant site is out of GPUs for ${r.name}` : `no site both allowed for ${r.class || 'its'} data and able to serve ${r.model} at its targets` });
    if (!r.class) findings.push({ severity: 'warning', kind: 'unclassified', workload: r.name, why: `${r.name} has no data class (data:, or a policy class whose groups name it): placed on any site, residency not checked` });
  }
  const gpusLeft = left;

  // the gateway's own paths
  let gatewayResult = null;
  if (R.gatewayFile) {
    if (!R.policyFile) throw new Error('gateway: needs policy: as a file (aiinfra inference residency reads both)');
    const g = gateway(R.gatewayFile, R.policyFile);
    if (g.error) gatewayResult = { file: R.gatewayFile, error: g.error };
    else {
      const bad = (g.rows || []).filter(x => x.verdict !== 'ok');
      gatewayResult = { file: R.gatewayFile, counts: g.counts || null, uncovered: g.uncovered || [] };
      for (const x of bad) findings.push({ severity: x.verdict === 'violation' ? 'violation' : 'warning', kind: 'gateway', workload: x.group, site: x.deployment, why: `gateway: ${(x.path || [x.group]).join(' → ')} reaches ${x.deployment} in ${x.region || 'an unknown region'}${x.why ? ` (${x.why})` : ''}` });
      for (const u of g.uncovered || []) findings.push({ severity: 'warning', kind: 'gateway', workload: u, why: `gateway: model group ${u} is in no data class of the policy` });
    }
  }

  // sources: every price and count
  for (const s of R.sites) {
    if (s.kind === 'api') sources.push(`${s.name}: $${s.in_per_mtok}/M input, $${s.out_per_mtok}/M output tokens (${s.price_source || 'the review file'})`);
    else {
      const p = rows.flatMap(r => r.options).find(x => x.site === s.name && x.pricePerGpuHour != null), ph = placeholderPrice(s);
      sources.push(`${s.name}: ${s.gpu} at $${s.price_per_gpu_hour ?? (p ? p.pricePerGpuHour : ph ? ph.price : '?')}/GPU-hour (${s.price_per_gpu_hour != null ? s.price_source || 'the review file' : ph ? ph.source : 'the Inference Sizer catalog placeholder, not a quote: give price_per_gpu_hour'})${s.gpus != null ? `; ${s.gpus} GPUs available to these workloads (the review file)` : ''}`);
    }
  }
  sources.push('GPU counts: the Inference Sizer at the workload\'s average rate × peak factor and its TTFT/TPOT targets, spec-sheet efficiencies (not measured; calibrate with fleetops calibrate)');
  sources.push(`Residency: ${R.policyFile ? path.relative(process.cwd(), R.policyFile) || R.policyFile : 'policy in the review file'}${gatewayResult ? `; gateway ${path.relative(process.cwd(), R.gatewayFile) || R.gatewayFile} audited by aiinfra inference residency` : ''}`);

  const total = k => rows.reduce((a, r) => (r[k] == null || a == null ? null : a + r[k]), 0);
  return {
    name: R.name, sites: R.sites.map(s => ({ name: s.name, kind: s.kind, region: s.region || null, gpu: s.gpu || null, gpus: s.gpus ?? null, gpusLeft: s.name in gpusLeft ? gpusLeft[s.name] : null })),
    workloads: rows, totals: { currentPerYear: total('currentPerYear'), proposedPerYear: total('proposedPerYear'), savingsPerYear: total('savingsPerYear') },
    findings: findings.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'violation' ? -1 : 1)), gateway: gatewayResult, sources, violations: findings.filter(f => f.severity === 'violation').length,
  };
}

function gatewayAudit(config, policy) { return cli('inference-ops/tools/inference.mjs', ['residency', '--config', config, '--policy', policy, '--json']); }

// ---- render -------------------------------------------------------------------------------------------------------
const money = x => (x == null || !Number.isFinite(x) ? '–' : (x < 0 ? '−' : '') + '$' + (Math.abs(x) >= 100 ? Math.round(Math.abs(x)).toLocaleString('en-US') : Math.abs(x).toFixed(2)));
const cell = o => (!o.fits ? 'no fit' : `${money(o.perMTokens)}/M${o.gpus ? ` (${o.gpus} GPUs)` : ''}${o.allowed ? '' : ' ✗'}`);

// one model of the report, drawn as text, Markdown or HTML
function sections(r) {
  const S = [];
  S.push({ h: 'Placement', head: ['Workload', 'Data class', 'Today', 'Proposed', '$/year today', '$/year proposed', 'Saves/year'],
    rows: r.workloads.map(w => [w.name, w.class || 'none', w.current || '–', w.proposed || 'none', money(w.currentPerYear), money(w.proposedPerYear), money(w.savingsPerYear)]),
    note: `Total: ${money(r.totals.currentPerYear)} a year today, ${money(r.totals.proposedPerYear)} proposed, ${money(r.totals.savingsPerYear)} saved.` });
  S.push({ h: 'Cost per million tokens per site', head: ['Workload', ...r.sites.map(s => `${s.name} (${s.kind}${s.gpu ? ', ' + s.gpu : ''})`)],
    rows: r.workloads.map(w => [`${w.name} (${w.model}, ${w.rps} req/s)`, ...w.options.map(cell)]),
    note: 'Input and output tokens together; ✗ marks a site the workload\'s data may not go to. A GPU site is billed every hour for the GPUs sized to the peak.' });
  S.push({ h: 'Residency findings', list: r.findings.length ? r.findings.map(f => `${f.severity.toUpperCase()}: ${f.why}`) : ['none'] });
  S.push({ h: 'Sources', list: r.sources });
  return S;
}
export function render(r, format = 'text') {
  const S = sections(r);
  if (format === 'md') return `# ${r.name}\n\n**${r.violations} residency violation${r.violations === 1 ? '' : 's'}**; ${money(r.totals.savingsPerYear)} a year to save.\n` + S.map(s => `\n## ${s.h}\n\n` +
    (s.head ? `| ${s.head.join(' | ')} |\n|${s.head.map(() => ' --- ').join('|')}|\n` + s.rows.map(x => `| ${x.join(' | ')} |`).join('\n') + (s.note ? `\n\n${s.note}` : '') : s.list.map(l => `- ${l}`).join('\n'))).join('\n') + '\n';
  if (format === 'html') {
    const e = x => String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${e(r.name)}</title><style>body{font:14px/1.45 system-ui,sans-serif;max-width:1100px;margin:2em auto;padding:0 1em;color:#111}` +
      'table{border-collapse:collapse;width:100%;margin:.5em 0}th,td{border:1px solid #ccc;padding:4px 8px;text-align:left}th{background:#f3f3f3}.v{color:#a00;font-weight:600}' +
      '@media print{body{margin:0}h2{break-after:avoid}table{break-inside:avoid}}</style></head><body>' +
      `<h1>${e(r.name)}</h1><p><span class="${r.violations ? 'v' : ''}">${r.violations} residency violation${r.violations === 1 ? '' : 's'}</span>; ${e(money(r.totals.savingsPerYear))} a year to save. Print this page to PDF to forward it.</p>` +
      S.map(s => `<h2>${e(s.h)}</h2>` + (s.head ? `<table><tr>${s.head.map(h => `<th>${e(h)}</th>`).join('')}</tr>${s.rows.map(x => `<tr>${x.map(c => `<td>${e(c)}</td>`).join('')}</tr>`).join('')}</table>${s.note ? `<p>${e(s.note)}</p>` : ''}`
        : `<ul>${s.list.map(l => `<li${/^VIOLATION/.test(l) ? ' class="v"' : ''}>${e(l)}</li>`).join('')}</ul>`)).join('') + '<p><small>aiinfra review: estimates from the Inference Sizer, not measurements.</small></p></body></html>\n';
  }
  const pad = (rows) => { const w = rows[0].map((_, i) => Math.max(...rows.map(x => String(x[i]).length))); return rows.map(x => '  ' + x.map((c, i) => String(c).padEnd(w[i])).join('  ').trimEnd()).join('\n'); };
  return `${r.name}\n${r.violations} residency violation${r.violations === 1 ? '' : 's'}; ${money(r.totals.savingsPerYear)} a year to save\n` +
    S.map(s => `\n${s.h.toUpperCase()}\n` + (s.head ? pad([s.head, ...s.rows]) + (s.note ? `\n  ${s.note}` : '') : s.list.map(l => `  ${l}`).join('\n'))).join('\n') + '\n';
}

export function main(argv) {
  const o = args(argv);
  if (o.help) { process.stdout.write(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1).filter(l => l.startsWith('//')).map(l => l.slice(3)).join('\n') + '\n'); return 0; }
  if (o.example) { process.stdout.write(`# aiinfra review file. Relative paths are read from this file's folder. Prices are examples, not quotes.\n${toYaml({ ...DEMO, policy: path.join(ROOT, DEMO.policy), gateway: path.join(ROOT, DEMO.gateway) })}\n`); return 0; }
  const fmt = o.format && o.format !== true ? o.format : 'text';
  if (!['text', 'md', 'html'].includes(fmt)) { process.stderr.write(`aiinfra review: --format is text, md or html (got ${fmt})\n`); return 2; }
  const file = o._[0] || (o.input !== true && o.input);
  if (!o.demo && !file) { process.stderr.write('aiinfra review: give a review file (aiinfra review --example prints one), or --demo\n'); return 2; }
  const input = o.demo ? normalize(structuredClone(DEMO), ROOT) : normalize(readData(path.resolve(file)), path.dirname(path.resolve(file)));
  const r = review(input), text = o.json ? JSON.stringify(r, null, 1) + '\n' : render(r, fmt);
  if (o.out && o.out !== true) { fs.writeFileSync(o.out, o.json ? text : render(r, fmt)); process.stderr.write(`wrote ${o.out}\n`); } else process.stdout.write(text);
  return o.fail && r.violations ? 3 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exit(main(process.argv.slice(2))); } catch (e) { process.stderr.write('aiinfra review: ' + e.message + '\n'); process.exit(1); }
}
