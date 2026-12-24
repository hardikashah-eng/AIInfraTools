// An AI bill of materials for a hybrid fleet: what each site actually serves (the model repository and revision, the
// engine and its version, the container image, quantization and precision, LoRA adapters) and what the gateway can
// route to (hosted APIs and self-hosted endpoints), read from the files the sites already have. It shows where sites
// that should be the same are not (a different model revision or engine version behind one model name), flags what is
// not pinned (a model at the hub's moving `main`, an image by tag), matches the engines against security advisories in
// OSV format, and writes the inventory as a CycloneDX 1.6 BOM with machine-learning-model components.
import crypto from 'node:crypto';
import { fromFile, siteEntries } from './drift.mjs';
import { regionOf } from './residency.mjs';

export const RULES = {
  'bom/model-skew': ['error', 'One served model name is a different model repository or revision at different sites'],
  'bom/engine-skew': ['warning', 'One served model runs on different engine versions at different sites'],
  'bom/precision-skew': ['warning', 'One served model runs with different quantization or precision at different sites'],
  'bom/unpinned-revision': ['warning', 'A model is loaded without a revision: the hub\'s main branch can change under it'],
  'bom/unpinned-image': ['warning', 'An engine image is referenced by tag, not digest'],
  'bom/unknown-engine-version': ['note', 'The engine version cannot be read, so advisories cannot be matched'],
  'bom/advisory': ['error', 'An engine version is affected by a security advisory'],
};

const ENGINES = [['vllm', /vllm/i], ['sglang', /sglang/i], ['tensorrt-llm', /tensorrt[-_]?llm|trtllm/i], ['tgi', /text-generation-inference|\btgi\b/i]];
const DIGEST = /@sha256:([0-9a-f]{64})$/i;

// NVIDIA's NGC containers (Triton Inference Server, and the framework containers) are tagged by their monthly release,
// YY.MM, then a variant: tritonserver:24.05-trtllm-python-py3, tritonserver:24.05-vllm-python-py3, …:25.01-py3. That is
// the container's release, not the version of the vLLM or TensorRT-LLM inside it (NGC's support matrix maps one to the
// other), so it is never read as the engine version. Known from the image's registry (nvcr.io), its name (tritonserver,
// for mirrors) or NGC's -py3 suffix.
const NGC_RELEASE = /^(\d{2}\.(?:0[1-9]|1[0-2]))(?![\d.])/;
const ngcRelease = (img, tag) => {
  const m = tag && NGC_RELEASE.exec(tag);
  return m && (/^nvcr\.io\//i.test(img) || /(^|\/)tritonserver(:|$)/i.test(img.replace(DIGEST, '')) || /-py3$/i.test(tag)) ? m[1] : null;
};

// the engine and its version from an image reference (or an explicit override): vllm/vllm-openai:v0.11.2 → vllm 0.11.2
export function engineOf(image, override = null) {
  const img = image ? String(image) : '';
  const name = (ENGINES.find(([, re]) => re.test(img)) || [img ? null : 'vllm'])[0] || 'unknown';
  if (override) { const [e, v] = String(override).includes('@') ? String(override).split('@') : [name, override]; return { engine: e, version: String(v).replace(/^v/, ''), source: 'given' }; }
  const tag = img.replace(DIGEST, '').split('/').pop().split(':')[1];
  const release = ngcRelease(img, tag);
  if (release) return { engine: name, version: null, source: `NGC container release ${release} (the container's year.month, not the ${name} version)` };
  const m = tag && /^v?(\d+\.\d+(?:\.\d+)?(?:[.-]?(?:post|rc|a|b|dev)\d*)?)/i.exec(tag);
  return { engine: name, version: m ? m[1] : null, source: m ? 'image tag' : img ? (DIGEST.test(img) ? 'image digest only' : `image tag ${tag || '(none)'}`) : 'no image' };
}

// LoRA adapters from --lora-modules: name=path, JSON objects, or several separated by spaces
export function loras(v) {
  if (v == null || v === true) return [];
  return String(v).split(/\s+(?=[^\s=]+=|\{)/).filter(Boolean).map(x => {
    if (x.trim().startsWith('{')) { try { const j = JSON.parse(x); return { name: j.name, path: j.path, base: j.base_model_name || null }; } catch { return { name: x, path: null }; } }
    const i = x.indexOf('=');
    return i > 0 ? { name: x.slice(0, i), path: x.slice(i + 1) } : { name: x, path: x };
  });
}

// vLLM's --task / --runner, as a model card task
const TASK = { generate: 'text-generation', embed: 'feature-extraction', embedding: 'feature-extraction', pooling: 'feature-extraction', score: 'text-classification', classify: 'text-classification', reward: 'text-classification', transcription: 'automatic-speech-recognition' };
const SEVERITY = { critical: 'critical', high: 'high', moderate: 'medium', medium: 'medium', low: 'low', info: 'info', none: 'none' };

// one inventory row per (site, served model)
export function inventory(sites, { versions = {} } = {}) {
  const rows = [];
  for (const [site, files] of Object.entries(sites)) {
    const parsed = files.map(f => fromFile(f.text, f.name));
    for (const e of siteEntries(site, parsed)) {
      const s = e.settings;
      const eng = engineOf(s.image, versions[site]);
      rows.push({ site, served: e.model, model: s.model != null ? String(s.model) : null, revision: s.revision != null ? String(s.revision) : null,
        tokenizer: s.tokenizer != null ? String(s.tokenizer) : null, tokenizerRevision: s.tokenizer_revision != null ? String(s.tokenizer_revision) : null,
        task: TASK[String(s.task || s.runner || '').toLowerCase()] || null, quantization: s.quantization ?? null, dtype: s.dtype ?? null, kvCacheDtype: s.kv_cache_dtype ?? null,
        image: s.image || null, digest: s.image && DIGEST.test(s.image) ? DIGEST.exec(s.image)[1] : null,
        engine: eng.engine, engineVersion: eng.version, engineSource: eng.source, loras: loras(s.lora_modules) });
    }
  }
  return rows;
}

// what the gateway can route to: every deployment, its provider, model, endpoint host and region
export function gatewayRoutes(cfg, policy = {}) {
  if (!cfg || !Array.isArray(cfg.model_list)) throw new Error('the gateway config has no model_list');
  return cfg.model_list.map(d => {
    const lp = d.litellm_params || {}, model = String(lp.model || '');
    const provider = model.includes('/') ? model.split('/')[0] : 'openai';
    let host = null;
    try { if (lp.api_base && !String(lp.api_base).startsWith('os.environ/')) host = new URL(lp.api_base).host; } catch { host = null; }
    const r = regionOf(d, policy);
    return { group: String(d.model_name), model, provider, host, region: r.region, id: (d.model_info && d.model_info.id) || null, selfHosted: !!host && /^(hosted_vllm|openai|vllm|sglang)$/.test(provider) };
  });
}

// ---- versions and advisories (OSV) ----------------------------------------------------------------------------------

// PEP 440-ish comparison: release numbers, then dev < a < b < rc < release < post
const RANK = { dev: 0, a: 1, alpha: 1, b: 2, beta: 2, rc: 3, '': 4, post: 5 };
function parts(v) {
  const m = /^v?(\d+(?:\.\d+)*)(?:[.-]?(dev|a|alpha|b|beta|rc|post)\.?(\d*))?/i.exec(String(v).trim());
  if (!m) return null;
  return { nums: m[1].split('.').map(Number), rank: RANK[(m[2] || '').toLowerCase()], n: Number(m[3] || 0) };
}
export function cmpVersion(a, b) {
  const x = parts(a), y = parts(b);
  if (!x || !y) return String(a).localeCompare(String(b));
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) { const d = (x.nums[i] || 0) - (y.nums[i] || 0); if (d) return Math.sign(d); }
  return Math.sign(x.rank - y.rank) || Math.sign(x.n - y.n);
}

export function advisoriesOf(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.flatMap(advisoriesOf);
  if (Array.isArray(v.vulns)) return v.vulns;
  if (Array.isArray(v.results)) return v.results.flatMap(r => advisoriesOf(r));
  if (v.id && Array.isArray(v.affected)) return [v];
  return [];
}

// is this version inside one OSV affected entry?
export function affects(aff, version) {
  if ([].concat(aff.versions || []).some(x => cmpVersion(x, version) === 0)) return true;
  for (const r of aff.ranges || []) {
    if (r.type === 'GIT') continue;
    let inside = false;
    const events = (r.events || []).slice().sort((p, q) => cmpVersion(Object.values(p)[0], Object.values(q)[0]));
    for (const e of events) {
      if (e.introduced != null && (e.introduced === '0' || cmpVersion(version, e.introduced) >= 0)) inside = true;
      if (e.fixed != null && cmpVersion(version, e.fixed) >= 0) inside = false;
      if (e.last_affected != null && cmpVersion(version, e.last_affected) > 0) inside = false;
      if (e.limit != null && cmpVersion(version, e.limit) >= 0) inside = false;
    }
    if (inside) return true;
  }
  return false;
}

const PKG = { vllm: 'vllm', sglang: 'sglang', 'tensorrt-llm': 'tensorrt-llm', tgi: 'text-generation-inference' };
export function matchAdvisories(rows, advisories) {
  const out = [];
  for (const row of rows) {
    if (!row.engineVersion) continue;
    const pkg = PKG[row.engine] || row.engine;
    for (const a of advisories) {
      const hit = (a.affected || []).find(x => x.package && String(x.package.name).toLowerCase() === pkg && (!x.package.ecosystem || /pypi|github/i.test(x.package.ecosystem)) && affects(x, row.engineVersion));
      if (!hit) continue;
      const fixed = (hit.ranges || []).flatMap(r => (r.events || []).filter(e => e.fixed).map(e => e.fixed)).sort(cmpVersion);
      const sev = (a.database_specific && a.database_specific.severity) || (hit.ecosystem_specific && hit.ecosystem_specific.severity) || null;
      out.push({ id: a.id, aliases: a.aliases || [], summary: a.summary || a.details || '', severity: sev, site: row.site, served: row.served, engine: row.engine, version: row.engineVersion,
        fixed: fixed.find(f => cmpVersion(f, row.engineVersion) > 0) || null });
    }
  }
  return out;
}

// ---- parity and findings ---------------------------------------------------------------------------------------------

const quant = r => [r.quantization, r.dtype, r.kvCacheDtype].map(x => x ?? 'default').join('/');
export function findings(rows, advisories = []) {
  const out = [];
  const add = (rule, o) => out.push(Object.assign({ rule, level: RULES[rule][0] }, o));
  const byServed = new Map();
  for (const r of rows) { if (!byServed.has(r.served)) byServed.set(r.served, []); byServed.get(r.served).push(r); }
  const skew = [];
  for (const [served, rs] of byServed) {
    if (rs.length < 2) continue;
    const distinct = f => [...new Set(rs.map(f))];
    const models = distinct(r => `${r.model || '?'}@${r.revision || 'main'}`);
    if (models.length > 1) { add('bom/model-skew', { served, sites: rs.map(r => r.site), message: `${served} is ${rs.map(r => `${r.model || '?'}@${r.revision || 'unpinned'} at ${r.site}`).join(', ')}`, fix: 'Load the same repository at the same revision everywhere (--revision <commit>).' }); skew.push(served); }
    const engines = distinct(r => `${r.engine} ${r.engineVersion || '?'}`);
    if (engines.length > 1 && rs.every(r => r.engineVersion)) { add('bom/engine-skew', { served, sites: rs.map(r => r.site), message: `${served} runs ${rs.map(r => `${r.engine} ${r.engineVersion} at ${r.site}`).join(', ')}`, fix: 'Roll every site to the same engine version, or record why one differs.' }); skew.push(served); }
    if (distinct(quant).length > 1) { add('bom/precision-skew', { served, sites: rs.map(r => r.site), message: `${served} runs quantization/dtype/KV dtype ${rs.map(r => `${quant(r)} at ${r.site}`).join(', ')}`, fix: 'Use one precision everywhere, or serve the variants under different names.' }); skew.push(served); }
  }
  for (const r of rows) {
    if (!r.revision && r.model && !r.model.startsWith('/')) add('bom/unpinned-revision', { served: r.served, sites: [r.site], message: `${r.site}: ${r.model} has no --revision, so each restart can pull a different commit`, fix: 'Pin --revision (and --tokenizer-revision) to a commit hash.' });
    if (r.image && !r.digest) add('bom/unpinned-image', { served: r.served, sites: [r.site], message: `${r.site}: ${r.image} is a tag`, fix: 'Reference the image by @sha256 digest.' });
    if (!r.engineVersion) add('bom/unknown-engine-version', { served: r.served, sites: [r.site], message: `${r.site}: the ${r.engine} version of ${r.served} is unknown (${r.engineSource})`, fix: `Tag the image with its version or pass --engine-version ${r.site}=<version>.` });
  }
  for (const a of advisories) add('bom/advisory', { served: a.served, sites: [a.site], advisory: a.id, message: `${a.site}: ${a.engine} ${a.version} (serving ${a.served}) is affected by ${a.id}${a.severity ? ` (${a.severity})` : ''}${a.summary ? `: ${a.summary}` : ''}`, fix: a.fixed ? `Upgrade ${a.engine} to ${a.fixed} or later.` : 'No fixed version is listed: read the advisory for mitigations.' });
  const order = { error: 0, warning: 1, note: 2 };
  out.sort((a, b) => order[a.level] - order[b.level] || String(a.served).localeCompare(String(b.served)) || a.rule.localeCompare(b.rule));
  return { findings: out, skewed: [...new Set(skew)] };
}

export function report(rows, { routes = [], advisories = [] } = {}) {
  const matched = matchAdvisories(rows, advisories);
  const f = findings(rows, matched);
  const n = lvl => f.findings.filter(x => x.level === lvl).length;
  return { kind: 'aiinfra.inference.bom', version: 1, sites: [...new Set(rows.map(r => r.site))], rows, routes, advisories: matched,
    counts: { components: rows.length, routes: routes.length, skew: f.skewed.length, advisories: matched.length, error: n('error'), warning: n('warning'), note: n('note') }, findings: f.findings };
}

// ---- CycloneDX 1.6 ---------------------------------------------------------------------------------------------------

const uuidOf = s => { const h = crypto.createHash('sha256').update(s).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${(8 + (parseInt(h[16], 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const enc = s => encodeURIComponent(s).replace(/%2F/g, '/');
const props = o => Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => ({ name: `aiinfra:${k}`, value: String(v) }));

export function cyclonedx(r, { at = new Date().toISOString(), toolVersion = '0' } = {}) {
  const comps = new Map(), deps = new Map();
  const put = (ref, c) => { if (!comps.has(ref)) comps.set(ref, Object.assign({ 'bom-ref': ref }, c, { properties: [] })); return comps.get(ref); };
  const site = (c, s) => { if (!c.properties.some(p => p.name === 'aiinfra:site' && p.value === s)) c.properties.push({ name: 'aiinfra:site', value: s }); };
  for (const row of r.rows) {
    let modelRef = null;
    if (row.model) {
      const [group, ...rest] = row.model.includes('/') && !row.model.startsWith('/') ? row.model.split('/') : [null, row.model];
      const name = rest.join('/') || row.model;
      modelRef = `model:${row.model}@${row.revision || 'unpinned'}`;
      const c = put(modelRef, Object.assign({ type: 'machine-learning-model', name }, group ? { group } : {}, row.revision ? { version: row.revision } : {},
        group ? { purl: `pkg:huggingface/${enc(group)}/${enc(name)}${row.revision ? `@${enc(row.revision)}` : ''}` } : {},
        row.task ? { modelCard: { modelParameters: { task: row.task } } } : {}));
      site(c, row.site);
      c.properties.push(...props({ [`served-name@${row.site}`]: row.served, [`quantization@${row.site}`]: row.quantization, [`dtype@${row.site}`]: row.dtype, [`kv-cache-dtype@${row.site}`]: row.kvCacheDtype }));
      for (const l of row.loras) { const lr = `adapter:${l.name}@${l.path || '?'}`; site(put(lr, { type: 'machine-learning-model', name: l.name, description: `LoRA adapter on ${row.model}`, properties: [] }), row.site); deps.set(lr, new Set([...(deps.get(lr) || []), modelRef])); }
    }
    let engRef = null;
    if (row.engine !== 'unknown') {
      engRef = `engine:${row.engine}@${row.engineVersion || 'unknown'}`;
      site(put(engRef, Object.assign({ type: 'framework', name: row.engine }, row.engineVersion ? { version: row.engineVersion, purl: `pkg:pypi/${PKG[row.engine] || row.engine}@${row.engineVersion}` } : {})), row.site);
    }
    if (row.image) {
      const ref = row.image.replace(DIGEST, ''), repo = ref.includes(':') && !/:\d+\//.test(ref.slice(ref.lastIndexOf(':'))) ? ref.slice(0, ref.lastIndexOf(':')) : ref;
      const tag = ref.length > repo.length ? ref.slice(repo.length + 1) : null;
      const imgRef = `image:${row.image}`;
      const c = put(imgRef, Object.assign({ type: 'container', name: repo }, tag ? { version: tag } : row.digest ? { version: `sha256:${row.digest}` } : {},
        { purl: `pkg:oci/${enc(repo.split('/').pop())}${row.digest ? `@sha256%3A${row.digest}` : tag ? `@${enc(tag)}` : ''}?repository_url=${enc(repo)}${tag && row.digest ? `&tag=${enc(tag)}` : ''}` },
        row.digest ? { hashes: [{ alg: 'SHA-256', content: row.digest }] } : {}));
      site(c, row.site);
      deps.set(imgRef, new Set([...(deps.get(imgRef) || []), ...[engRef, modelRef].filter(Boolean)]));
    } else if (engRef && modelRef) deps.set(engRef, new Set([...(deps.get(engRef) || []), modelRef]));
  }
  const services = r.routes.map(x => ({ 'bom-ref': `route:${x.group}:${x.id || x.model}`, name: x.group, provider: { name: x.provider }, ...(x.host ? { endpoints: [`https://${x.host}`] } : {}),
    properties: props({ model: x.model, region: x.region, 'self-hosted': x.selfHosted }) }));
  const vulns = r.advisories.reduce((m, a) => {
    const ref = `engine:${a.engine}@${a.version}`;
    const v = m.get(a.id) || { 'bom-ref': `vuln:${a.id}`, id: a.id, source: { name: 'OSV', url: `https://osv.dev/vulnerability/${encodeURIComponent(a.id)}` }, description: a.summary || undefined, ...(a.severity ? { ratings: [{ severity: SEVERITY[String(a.severity).toLowerCase()] || 'unknown', method: 'other' }] } : {}), affects: [] };
    if (!v.affects.some(x => x.ref === ref)) v.affects.push({ ref });
    m.set(a.id, v);
    return m;
  }, new Map());
  const bom = {
    bomFormat: 'CycloneDX', specVersion: '1.6', version: 1,
    metadata: { timestamp: at, tools: { components: [{ type: 'application', name: 'aiinfra inference bom', version: toolVersion }] }, properties: props({ sites: r.sites.join(',') }) },
    components: [...comps.values()].map(c => (c.properties.length ? c : Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'properties')))),
    ...(services.length ? { services } : {}),
    dependencies: [...deps.entries()].map(([ref, on]) => ({ ref, dependsOn: [...on] })),
    ...(vulns.size ? { vulnerabilities: [...vulns.values()] } : {}),
  };
  bom.serialNumber = `urn:uuid:${uuidOf(JSON.stringify(Object.assign({}, bom, { metadata: Object.assign({}, bom.metadata, { timestamp: null }) })))}`;
  return bom;
}
