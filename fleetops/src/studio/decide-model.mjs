// Studio Decide: which chips for one workload, across vendors. For a model, a traffic shape and TTFT/TPOT targets it
// sizes every candidate chip with the Inference Sizer's engine and ranks them by what they cost, how much latency
// headroom they leave, how their figures were obtained (vendor specifications or estimated inputs), and what this stack can see
// on them (gpu-health's checks, the chart's collector). It shortlists the cheapest spec-backed modeled fit and says
// what the cheaper estimated chips would save. Everything is computed from the arguments: no imports, so
// build-decide.mjs bundles it into the page and tests run it in node with the same engine.
//
//   decide(request, { Model, Catalog, Registry, telemetry }) → result      view(result) → HTML      memo(result) → Markdown

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (x, d = 0) => (x == null || !Number.isFinite(x) ? '–' : x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
const ms = s => (s == null || !Number.isFinite(s) ? '–' : `${Math.round(s * 1000)} ms`);

// the traffic and target inputs the page and the memo expose, with the sizer's names
export const INPUTS = [
  { k: 'conc', label: 'Concurrent sessions', unit: '' },
  { k: 'avgIn', label: 'Average prompt', unit: 'tokens' },
  { k: 'peakIn', label: 'Peak prompt', unit: 'tokens' },
  { k: 'avgOut', label: 'Average output', unit: 'tokens' },
  { k: 'ttft', label: 'TTFT target', unit: 'ms' },
  { k: 'tpot', label: 'TPOT target', unit: 'ms' },
];
// the candidate chips by default: one current 8-way part per vendor that publishes one, and the estimated newcomers
export const DEFAULT_CHIPS = ['B200', 'H200', 'MI355X', 'MI300X', 'Gaudi3', 'Trainium2', 'TPU-v6e', 'SN50'];
export const DEFAULT_MODEL = 'llama33-70b';

// per vendor, from gpu-health's profiles and the chart's collector (build-decide.mjs computes it from the sources):
// { [vendorKey]: { name, checks: [...], blind: [...], collected: true|false|null, exporter } }
export function riskFor(row, vendorTelemetry, Registry) {
  const r = [];
  if (row.estimated) r.push({ level: 'warn', kind: 'estimated', text: `Estimated figures (${row.estimated.basis}${row.estimated.assumed.length ? `; assumed ${row.estimated.assumed.join(', ')}` : ''}): benchmark before buying.` });
  if (row.found) {
    if (row.headroom.tpot < 1.1) r.push({ level: 'warn', kind: 'tpot', text: `TPOT ${ms(row.tpotS)} leaves under 10% headroom on the ${row.targets.tpotMs} ms target.` });
    if (row.headroom.ttft < 1.1) r.push({ level: 'warn', kind: 'ttft', text: `Peak-prompt TTFT ${ms(row.ttftPeakS)} leaves under 10% headroom on the ${row.targets.ttftMs} ms target.` });
  }
  const t = vendorTelemetry[row.vendorKey];
  if (!t) r.push({ level: 'warn', kind: 'telemetry', text: 'gpu-health has no profile for this vendor: no health checks.' });
  else {
    if (t.blind.length) r.push({ level: t.blind.length > 5 ? 'warn' : 'info', kind: 'telemetry', text: `gpu-health is blind to ${t.blind.join(', ')} on ${t.name}.` });
    if (t.collected === false) r.push({ level: 'warn', kind: 'collector', text: `The chart's collector does not keep ${t.name} exporter metrics, so fleetops gets no GPU telemetry from these nodes (aiinfra preflight shows it per cluster).` });
  }
  const v = Registry.VENDORS[row.vendorKey];
  if (v && !(v.images && v.images.vllm)) r.push({ level: 'info', kind: 'image', text: `No validated vLLM image for ${v.name} in the registry: serving manifests need --image.` });
  return r;
}

// request: { model, chips: [ids], inputs: { conc, ttft, … }, basis: 'rent' | 'own', prices: { id: $/chip-hour } }
export function decide(request, { Model, Catalog, Registry, telemetry = {} }) {
  const modelId = request.model || DEFAULT_MODEL;
  const m = Catalog.MODELS.find(x => x.id === modelId);
  if (!m) throw new Error(`unknown model ${modelId}`);
  const basis = request.basis === 'own' ? 'own' : 'rent';
  const ids = [...new Set((request.chips && request.chips.length ? request.chips : DEFAULT_CHIPS))];
  const inputs = {};
  for (const { k } of INPUTS) if (request.inputs && request.inputs[k] != null && request.inputs[k] !== '' && Number.isFinite(+request.inputs[k])) inputs[k] = +request.inputs[k];
  if (inputs.avgIn != null && inputs.peakIn == null) inputs.peakIn = Math.max(m.peakIn ?? Model.SETTINGS.peakIn, inputs.avgIn);
  const rows = [];
  for (const id of ids) {
    const g = Catalog.GPUS.find(x => x.id === id);
    if (!g) throw new Error(`unknown chip ${id}`);
    const reg = Registry.byId(id) || {};
    const vendorKey = g.vendorKey || reg.vendorKey || Registry.vendorKeyOf(g);
    // owned: the registry's amortized on-prem $/chip-hour where it has one (cloud-only chips have none: rent applies)
    const own = basis === 'own' && reg.onprem != null;
    const override = request.prices?.[id];
    const customPrice = override != null && override !== '' && Number.isFinite(+override) && +override >= 0;
    const price = customPrice ? +override : own ? reg.onprem : g.price;
    const s = Object.assign({}, Model.SETTINGS, m, g, inputs, { price, model: m.id, gpu: id, gpuLabel: g.label });
    const r = Model.plan(s, { noSens: true });
    const c = r.chosen;
    const est = c ? (c.mode === 'disagg' ? { ttftAvgS: r.dis.P.ttftAvg, ttftPeakS: r.dis.P.ttftPeak, tpotS: r.dis.D.tpotOp } : { ttftAvgS: r.agg.best.ttftAvg, ttftPeakS: r.agg.best.ttftPeak, tpotS: r.agg.best.tpotOp }) : {};
    const row = {
      id, label: g.label.replace(/ \(estimated\)$/, ''), vendor: g.vendor || (Registry.VENDORS[vendorKey] || {}).name || vendorKey, vendorKey,
      estimated: g.estimated || null, priceBasis: customPrice ? 'yours' : own ? 'own' : 'rent', price,
      found: !!c, mode: c ? c.mode : null,
      layout: !c ? '' : c.mode === 'disagg' ? `prefill ${r.dis.P.N}×${r.dis.P.label}, decode ${r.dis.D.N}×${r.dis.D.label}` : `${r.agg.best.N}×${r.agg.best.label}`,
      chips: c ? c.provGPUs : null, nodes: c ? c.totalNodes : null, perNode: r.md.D,
      costPerHour: c ? c.provGPUs * price : null, perMOut: c ? r.econ.perMOut : null,
      ttftPeakS: est.ttftPeakS ?? null, tpotS: est.tpotS ?? null,
      floors: { tpotS: r.tpotFloor, ttftS: r.ttftFloor },
      targets: { ttftMs: s.ttft, tpotMs: s.tpot },
      headroom: c ? { ttft: s.ttft / 1000 / est.ttftPeakS, tpot: s.tpot / 1000 / est.tpotS } : null,
      why: c ? r.reason : `No modeled layout meets TTFT ${s.ttft} ms and TPOT ${s.tpot} ms (fastest: TPOT ${ms(r.tpotFloor)}, peak-prompt TTFT ${ms(r.ttftFloor)}).`,
      kw: c ? c.kw : null,
    };
    row.telemetry = telemetry[vendorKey] || null;
    row.risks = riskFor(row, telemetry, Registry);
    rows.push(row);
  }
  rows.sort((a, b) => (b.found - a.found) || ((a.costPerHour ?? Infinity) - (b.costPerHour ?? Infinity)) || a.id.localeCompare(b.id));
  const found = rows.filter(r => r.found);
  const cheapest = found[0] || null, specBacked = found.find(r => !r.estimated) || null;
  const s0 = Object.assign({}, Model.SETTINGS, m, inputs);
  let pick = null, reason = '';
  if (!found.length) reason = 'No candidate layout is modeled to meet both targets. Relax TPOT or TTFT, or add larger parts (rack-scale domains).';
  else if (specBacked) {
    pick = specBacked;
    reason = `${specBacked.label} is the cheapest modeled fit using vendor specifications: ${num(specBacked.chips)} chips, $${num(specBacked.costPerHour)}/h, $${num(specBacked.perMOut, 2)} per million output tokens.`;
    if (cheapest !== specBacked) reason += ` ${cheapest.label} would cost $${num(specBacked.costPerHour - cheapest.costPerHour)}/h less (${Math.round((1 - cheapest.costPerHour / specBacked.costPerHour) * 100)}%), but it also relies on estimated specifications. Benchmark both before committing.`;
  } else { pick = cheapest; reason = `Only chips with estimated specifications are modeled to meet the targets; ${cheapest.label} is the cheapest. Benchmark it before committing.`; }
  const vendors = [...new Set(found.map(r => r.vendor))];
  // the CLI line that sizes the same chips at the same inputs (at the catalog's rented prices: --compare takes one price list)
  const cli = `aiinfra sizer --model ${m.id} --compare ${ids.join(',')}${Object.entries(inputs).map(([k, v]) => ` --set ${k}=${v}`).join('')}`;
  return { model: { id: m.id, name: m.name }, basis, inputs: Object.fromEntries(INPUTS.map(({ k }) => [k, s0[k]])), rows, pick: pick && pick.id, cheapest: cheapest && cheapest.id, reason, vendorsThatFit: vendors, cli };
}

const CLI_SCOPE = 'Catalog-price-only sizing replay (excludes owned prices and custom overrides)';
const BADGE = { rent: 'rented', own: 'owned', yours: 'your price' };
export function view(res) {
  const pick = res.rows.find(r => r.id === res.pick);
  const head = `<section class="${pick ? 'pick' : 'pick none'}" data-pick="${esc(res.pick || '')}"><h2>${pick ? `Modeled shortlist: ${esc(pick.label)}` : 'No modeled fit'}</h2><p>${esc(res.reason)}</p>
<p class="sum">${esc(res.model.name)} · ${num(res.inputs.conc)} concurrent sessions · ${num(res.inputs.avgIn)}-token prompts (peak ${num(res.inputs.peakIn)}) · ${num(res.inputs.avgOut)}-token answers · TTFT ${num(res.inputs.ttft)} ms, TPOT ${num(res.inputs.tpot)} ms · prices: ${res.basis === 'own' ? 'owned (amortized) where known' : 'rented'}</p></section>`;
  const rows = res.rows.map((r, i) => `<tr data-chip="${esc(r.id)}" class="${[r.found ? '' : 'nofit', r.id === res.pick ? 'picked' : ''].filter(Boolean).join(' ')}">
<td class="rank">${r.found ? i + 1 : '–'}</td>
<td><b>${esc(r.label)}</b><br><span class="v v-${esc(r.vendorKey)}">${esc(r.vendor)}</span> <span class="ev ${r.estimated ? 'est' : 'meas'}" title="${esc(r.estimated ? r.estimated.note : 'Model inputs from the vendor\'s spec sheet')}">${r.estimated ? 'estimated' : 'spec sheet'}</span></td>
<td>${r.found ? `${num(r.chips)} <small>(${num(r.nodes)}×${num(r.perNode)})</small><br><small>${esc(r.layout)}</small>` : `<small>${esc(r.why)}</small>`}</td>
<td class="n">${r.found ? `$${num(r.costPerHour)}/h<br><small>$${num(r.price, 2)}/chip-h, ${BADGE[r.priceBasis]}</small>` : '–'}</td>
<td class="n">${r.found ? `$${num(r.perMOut, 2)}` : '–'}</td>
<td class="n">${r.found ? `${ms(r.ttftPeakS)} <small>${num(r.headroom.ttft, 1)}×</small><br>${ms(r.tpotS)} <small>${num(r.headroom.tpot, 1)}×</small>` : '–'}</td>
<td>${r.telemetry ? `<small>${esc(r.telemetry.checks.length)} of ${esc(r.telemetry.checks.length + r.telemetry.blind.length)} health checks${r.telemetry.collected === false ? '; <b class="w">not collected</b>' : r.telemetry.collected === null ? '; via its own collector' : ''}</small>` : '<small class="w">no gpu-health profile</small>'}</td>
<td><ul class="risks">${r.risks.map(k => `<li class="${esc(k.level)}" data-risk="${esc(k.kind)}">${esc(k.text)}</li>`).join('')}</ul></td></tr>`).join('');
  return `${head}
<table class="rank"><thead><tr><th>#</th><th>Chip</th><th>Chips (nodes) · layout</th><th>Cost</th><th>$ / M output</th><th>TTFT peak · TPOT <small>(headroom)</small></th><th>What this stack sees</th><th>Risks</th></tr></thead><tbody>${rows}</tbody></table>
<p class="note">${CLI_SCOPE}: <code>${esc(res.cli)}</code>. Results are modeled, not measured. Sizing is first-order (roofline and queueing, <a href="../../sizer/">Inference Sizer</a> method); calibrate with your own benchmarks. Prices are placeholders unless you set them.</p>`;
}

export function memo(res) {
  const pick = res.rows.find(r => r.id === res.pick);
  const L = [`# Modeled shortlist: ${res.model.name}`, '',
    `Workload: ${num(res.inputs.conc)} concurrent sessions, ${num(res.inputs.avgIn)}-token prompts (peak ${num(res.inputs.peakIn)}), ${num(res.inputs.avgOut)}-token answers. Targets: TTFT ${num(res.inputs.ttft)} ms, TPOT ${num(res.inputs.tpot)} ms. Prices: ${res.basis === 'own' ? 'owned, amortized where known' : 'rented'}.`, '',
    `**${pick ? `Shortlist: ${pick.label}` : 'No modeled fit'}.** ${res.reason}`, '',
    '| # | Chip | Vendor | Specification source | $/chip-h (input) | Chips | $/h | $/M out | TTFT peak | TPOT | Risks |', '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...res.rows.map((r, i) => `| ${r.found ? i + 1 : '–'} | ${r.label} | ${r.vendor} | ${r.estimated ? 'estimated' : 'spec sheet'} | ${r.price} (${BADGE[r.priceBasis]}) | ${r.found ? num(r.chips) : '–'} | ${r.found ? num(r.costPerHour) : '–'} | ${r.found ? num(r.perMOut, 2) : '–'} | ${ms(r.ttftPeakS)} | ${ms(r.tpotS)} | ${r.found ? r.risks.map(k => k.kind).join(', ') || '–' : 'does not fit'} |`),
    '', `${CLI_SCOPE}: \`${res.cli}\``, '', 'Results are modeled, not measured. Sizing is first-order (AIInfraTools Inference Sizer); prices are placeholders unless set. Estimated chips need a benchmark before any purchase.', ''];
  return L.join('\n');
}
