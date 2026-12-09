// Hybrid Path Doctor in the browser. window.PathDoctor is the CLI's own analysis (src/path-report.mjs, bundled by
// build.mjs). Files are read with FileReader and never sent anywhere; everything from a file is rendered as text.
(() => {
  const PD = window.PathDoctor, EX = window.PathDoctorExamples;
  const $ = id => document.getElementById(id);
  const state = { data: null, name: '', synthetic: false, sites: null, sitesName: '' };

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v; else if (k.startsWith('on')) el.addEventListener(k.slice(2), v); else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
    return el;
  }
  const ms = v => (v === null || v === undefined ? '–' : `${Math.round(v * 10) / 10} ms`);
  const usd = v => (v === null || v === undefined ? '–' : `$${Math.abs(v) < 0.01 ? v.toFixed(4) : v.toFixed(2)}`);
  const pct = v => (v === null || v === undefined ? '–' : `${Math.round(v * 1000) / 10}%`);
  const TONE = { met: 'good', pass: 'good', succeeded: 'good', observed: 'good', within_limit: 'good', none: 'good', ok: 'good',
    failing: 'bad', 'remote-and-slow': 'bad', missed: 'bad', violation: 'bad', violations: 'bad', failed: 'bad', over_limit: 'bad' };
  const tag = (text, tone) => h('span', { class: `tag ${tone || TONE[text] || 'warn'}` }, text ?? 'unknown');
  const table = (head, rows) => h('div', { class: 'scroll' }, h('table', null,
    h('thead', null, h('tr', null, head.map(c => h('th', { scope: 'col' }, c)))),
    h('tbody', null, rows)));
  const notes = list => (list && list.length ? h('ul', { class: 'notes' }, list.map(n => h('li', null, n))) : null);
  const panel = (title, sub, ...body) => h('section', { class: 'panel' }, h('h2', null, title), sub ? h('p', { class: 'sub' }, sub) : null, body);
  const fact = (value, label) => h('div', { class: 'fact' }, h('b', null, value), h('span', null, label));

  function setStatus(text, error = false) { const s = $('status'); s.textContent = text; s.className = error ? 'error' : ''; }

  function paths(list) {
    const missed = list.filter(p => p.slo === 'missed').length, unknown = list.filter(p => p.diagnosis === 'unknown').length;
    const fallbacks = list.filter(p => p.failedAttemptMs > 0).length;
    const shown = list.slice(0, 200);
    return panel('Requests', 'Each logical request, its attempts in dispatch order, and what dominated first content.',
      h('div', { class: 'facts' }, fact(list.length, 'requests'), fact(missed, 'missed the first-content SLO'),
        fact(fallbacks, 'spent time on failed attempts'), fact(unknown, 'without enough evidence for a verdict')),
      list.length ? table(['Request', 'First content', 'SLO', 'Attempts', 'Failed-attempt time', 'Diagnosis', 'Missing evidence'],
        shown.map(p => h('tr', null,
          h('td', { class: 'id' }, h('code', null, p.id)),
          h('td', { class: 'num' }, ms(p.clientFirstContentMs)),
          h('td', null, tag(p.slo)),
          h('td', { class: 'chain' }, p.attempts.map((a, i) => [i ? h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→') : null,
            `${a.site ?? 'unmapped'} `, tag(a.outcome)])),
          h('td', { class: 'num' }, ms(p.failedAttemptMs)),
          h('td', null, tag(p.diagnosis, p.diagnosis === 'unknown' ? 'warn' : 'bad'),
            p.candidates?.length ? h('div', { class: 'muted' }, p.candidates.map(c => `${c.layer} ${ms(c.ms)}`).join(', ')) : null),
          h('td', { class: 'muted gaps' }, p.gaps?.length ? p.gaps.join('; ') : '–')))) : h('p', { class: 'muted' }, 'No requests in this file.'),
      list.length > shown.length ? h('p', { class: 'muted' }, `Showing the first ${shown.length} of ${list.length}; download the JSON for all.`) : null,
      notes(['"unknown" means evidence is missing, not that the path was healthy. Missing delivery timing is never read as WAN delay.']));
  }

  function preflight(p) {
    return panel('LiteLLM export preflight', 'What the export shows, and what to capture next.',
      h('div', { class: 'facts' }, Object.entries(p.checks).map(([k, v]) => fact(v, k.replace(/([A-Z])/g, ' $1').toLowerCase()))),
      p.next?.length ? [h('h2', { style: 'margin-top:14px' }, 'Next'), h('ul', null, p.next.map(n => h('li', null, n)))] : null);
  }

  function fallback(f) {
    return panel('Dispatch policy and quota', `Findings: ${f.findings}. Residency is judged on observed dispatch only.`,
      f.requests.length ? table(['Request', 'Data class', 'Residency', 'Routes', 'Duplicate GPU time', 'Network cost'],
        f.requests.map(r => h('tr', null, h('td', null, h('code', null, r.requestId)), h('td', null, r.dataClass ?? '–'), h('td', null, tag(r.residency.verdict)),
          h('td', null, r.residency.routes.map(x => h('div', null, `${x.site ?? 'unmapped'} (${x.region ?? 'region unknown'}) `, tag(x.verdict)))),
          h('td', { class: 'num' }, ms(r.work?.duplicateGpuMs)),
          h('td', { class: 'num' }, r.network ? `${usd(r.network.costUsd)} ${r.network.costBasis ?? ''}` : '–')))) : null,
      f.requests.some(r => r.processing) ? [h('h2', { style: 'margin-top:14px' }, 'Provider processing evidence'),
        table(['Request', 'Attempt', 'Provider region', 'Processing policy', 'Placement gate'],
          f.requests.filter(r => r.processing).flatMap(r => r.processing.attempts.map(a =>
            h('tr', null, h('td', null, r.requestId), h('td', null, a.attemptId ?? '–'),
              h('td', null, a.processingRegion ?? 'unknown'), h('td', null, tag(a.verdict), ' ', a.why),
              h('td', null, tag(r.placementGate))))))] : null,
      f.proxyWindows?.length ? [h('h2', { style: 'margin-top:14px' }, 'Combined gateway admission'),
        table(['Scope', 'Window start (ms)', 'Proxies', 'Offered', 'Admitted', 'Limit (RPM)', 'Excess', 'Verdict'],
          f.proxyWindows.map(w => h('tr', null, h('td', null, w.scope), h('td', { class: 'num' }, w.startMs ?? '–'), h('td', { class: 'num' }, w.proxyCount ?? '–'),
            h('td', { class: 'num' }, w.offered ?? '–'), h('td', { class: 'num' }, w.primaryAdmitted ?? '–'), h('td', { class: 'num' }, w.limitRpm ?? '–'),
            h('td', { class: 'num' }, w.excess ?? '–'), h('td', null, tag(w.verdict), w.why ? h('div', { class: 'muted' }, w.why) : null))))] : null,
      notes(f.limitations));
  }

  function kv(k) {
    return panel('KV placement', `Colocate, move or recompute, compared on matched pairs. At least ${k.minPairs} pairs and ${pct(k.minSloRate)} SLO attainment are needed for a recommendation.`,
      k.cohorts.map(c => h('div', { style: 'margin-bottom:12px' },
        h('p', null, h('b', null, c.cohort), ': ', c.recommendation ? ['recommend ', tag(c.recommendation, 'good')] : tag('withheld'),
          ` · ${c.matchedPairs} of ${k.minPairs} matched pairs`, c.notes.length ? h('span', { class: 'muted' }, ` · ${c.notes.join(', ')}`) : null),
        table(['Strategy', 'SLO attainment', 'p99 successful TTFT', 'Cost per SLO-meeting request', 'Transfer p99'],
          Object.entries(c.strategies).map(([name, s]) => h('tr', null, h('td', null, name), h('td', { class: 'num' }, pct(s.sloAttainment)),
            h('td', { class: 'num' }, ms(s.p99SuccessfulTtftMs)), h('td', { class: 'num' }, usd(s.costPerSloRequestUsd)), h('td', { class: 'num' }, ms(s.transfer?.p99Ms))))))),
      notes(k.limitations));
  }

  function fabric(f) {
    return panel('GPU fabric', 'Collective incidents correlated with NIC and switch-port evidence. Correlation is a lead, not a root cause.',
      f.incidents.length ? table(['Time', 'Job / rank', 'Site', 'Kind', 'Attribution', 'NIC', 'Switch port'],
        f.incidents.map(i => h('tr', null, h('td', { class: 'num' }, i.t), h('td', null, `${i.job} / ${i.rank}`), h('td', null, i.site ?? '–'), h('td', null, i.kind),
          h('td', null, tag(i.attribution, 'warn')), h('td', null, tag(i.nic?.coverage, i.nic?.coverage === 'observed' ? 'good' : 'warn')),
          h('td', null, tag(i.switchPort?.coverage, i.switchPort?.coverage === 'observed' ? 'good' : 'warn'))))) : h('p', { class: 'muted' }, 'No incidents in this file.'),
      notes(f.limits));
  }

  function network(n) {
    return panel('Network legs', 'Probe timing per site pair (curl, blackbox_exporter). A lead names the phase that dominates; the server phase is never blamed on the network.',
      n.legs.length ? table(['From → to', 'Samples', 'Failed', 'DNS p95', 'Connect p95', 'TLS p95', 'Server p95', 'Lead'],
        n.legs.map(l => h('tr', null, h('td', null, `${l.from} → ${l.to}`), h('td', { class: 'num' }, l.samples), h('td', { class: 'num' }, l.failed),
          h('td', { class: 'num' }, ms(l.p95.dnsMs)), h('td', { class: 'num' }, ms(l.p95.connectMs)), h('td', { class: 'num' }, ms(l.p95.tlsMs)), h('td', { class: 'num' }, ms(l.p95.serverMs)),
          h('td', null, tag(l.lead), ' ', l.why, l.next ? h('div', { class: 'muted' }, l.next) : null)))) : h('p', { class: 'muted' }, 'No probe samples in this file.'),
      notes(n.notes));
  }

  function storage(s) {
    return panel('Model loads across sites', 'Where replicas pulled their weights from, how fast, and what crossing sites costs. Charges are estimates from the rate card.',
      s.routes.length ? table(['Site ← from', 'Loads', 'GB', 'Median GB/s', 'Median load', 'Estimated charge', 'Lead'],
        s.routes.map(r => h('tr', null, h('td', null, `${r.site} ← ${r.fromSite}${r.store ? ` (${r.store})` : ''}`), h('td', { class: 'num' }, r.loads), h('td', { class: 'num' }, r.gb),
          h('td', { class: 'num' }, r.medianGBps ?? '–'), h('td', { class: 'num' }, r.medianLoadS == null ? '–' : `${r.medianLoadS} s`), h('td', { class: 'num' }, r.crossSite ? usd(r.estimatedCharge) : '–'),
          h('td', null, tag(r.lead), r.next ? h('div', { class: 'muted' }, r.next) : null)))) : h('p', { class: 'muted' }, 'No model loads in this file.'),
      s.coldHits.length ? [h('h2', { style: 'margin-top:14px' }, 'Requests that hit a loading replica'),
        table(['Request', 'Attempt', 'Site', 'Replica', 'Model', 'Load left'], s.coldHits.map(c => h('tr', null, h('td', null, h('code', null, c.request ?? '–')), h('td', null, c.attempt ?? '–'),
          h('td', null, c.site ?? '–'), h('td', null, c.replica), h('td', null, c.model), h('td', { class: 'num' }, `${c.loadRemainingS} s`))))] : null,
      notes(s.notes));
  }

  function download(report) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2) + '\n'], { type: 'application/json' }));
    const a = h('a', { href: url, download: 'path-doctor-report.json' }); document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function render() {
    const out = $('out'); out.replaceChildren();
    if (!state.data) return;
    let mode = $('mode').value, report;
    try {
      if (mode === 'auto') mode = PD.looksLikeOtlpExport(state.data) ? 'litellm' : 'evidence';
      report = mode === 'litellm'
        ? PD.litellmReport(state.data, { sites: state.sites ?? {}, service: $('service').value.trim() || undefined })
        : PD.diagnoseEvidence(state.data);
    } catch (e) { setStatus(`Could not read ${state.name}: ${e.message}`, true); return; }
    setStatus(`${state.name}: read as ${mode === 'litellm' ? 'a LiteLLM OTel v2 export' : 'Path Doctor evidence'}` +
      (mode === 'litellm' ? (state.sites ? `, sites from ${state.sitesName}` : ', no site map (attempts stay unmapped)') : '') + '.');
    out.append(...[
      state.synthetic ? h('div', { class: 'banner' }, 'Synthetic example, not field evidence.') : null,
      paths(report.paths),
      report.preflight ? preflight(report.preflight) : null,
      report.fallback ? fallback(report.fallback) : null,
      report.kv ? kv(report.kv) : null,
      report.fabric ? fabric(report.fabric) : null,
      report.network ? network(report.network) : null,
      report.storage ? storage(report.storage) : null,
      h('section', { class: 'panel' }, h('div', { class: 'row' }, h('h2', { style: 'margin:0;flex:1' }, 'Report JSON'),
        h('button', { type: 'button', onclick: () => download(report) }, 'Download JSON')),
        h('details', null, h('summary', null, 'Show'), h('pre', null, JSON.stringify(report, null, 2))))].filter(Boolean)); // absent sections are null
  }

  function load(data, name, synthetic, mode = 'auto') { Object.assign(state, { data, name, synthetic }); $('mode').value = mode; render(); }
  const readJson = (file, then) => {
    const r = new FileReader();
    r.onload = () => { try { then(JSON.parse(r.result)); } catch (e) { setStatus(`${file.name} is not valid JSON: ${e.message}`, true); } };
    r.onerror = () => setStatus(`Could not read ${file.name}.`, true);
    r.readAsText(file);
  };
  const openFile = file => file && readJson(file, data => {
    if (state.sitesName === 'the synthetic site map') { state.sites = null; state.sitesName = ''; } // never apply the example's map to real data
    load(data, file.name, false, $('mode').value);
  });

  $('sample-incident').addEventListener('click', () => { state.sites = null; $('sites').value = ''; load(structuredClone(EX.incident), 'Synthetic incident', true, 'evidence'); });
  $('sample-network').addEventListener('click', () => { state.sites = null; $('sites').value = ''; load(structuredClone(EX.network), 'Synthetic network and model-load evidence', true, 'evidence'); });
  $('sample-litellm').addEventListener('click', () => {
    state.sites = structuredClone(EX.sites); state.sitesName = 'the synthetic site map'; $('sites').value = '';
    load(structuredClone(EX.litellm), 'Synthetic LiteLLM export', true, 'litellm');
  });
  $('file').addEventListener('change', e => openFile(e.target.files[0]));
  $('sites').addEventListener('change', e => {
    const f = e.target.files[0];
    if (!f) { state.sites = null; render(); return; }
    readJson(f, data => { state.sites = data; state.sitesName = f.name; render(); });
  });
  $('mode').addEventListener('change', render);
  $('service').addEventListener('change', render);
  const drop = $('drop');
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); openFile(e.dataTransfer.files[0]); });

  // #sample, #sample-litellm and #sample-network open an example directly, for links from the docs and the tools menu
  const fromHash = () => {
    if (location.hash === '#sample') $('sample-incident').click();
    else if (location.hash === '#sample-litellm') $('sample-litellm').click();
    else if (location.hash === '#sample-network') $('sample-network').click();
  };
  window.addEventListener('hashchange', fromHash);
  fromHash();
})();
