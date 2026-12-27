// One shape for what the diagnostic commands find, so "what needs a person now" is one query across every tool:
//
//   { t, severity: critical|high|warning|note, command, entity: { type, id }, title, action, evidence: [...], source }
//
// The commands keep their own --json output; these normalizers read it. Known shapes: fleetops qos, disagg, impact,
// dra, nvsentinel-coverage and recovery, and aiinfra inference vllm-preflight, sglang-preflight, keys, policy, bom, drift,
// survive and exit. Any other JSON with a `findings` array whose items carry a severity (or level), a message (or
// summary, title, reason) and an action (or fix, advice, do) is read the same way, so a new command's findings import
// without a change here.
// Nothing is invented: an item without a severity or a message is skipped and counted, never guessed.

export const SEVERITIES = ['critical', 'high', 'warning', 'note'];
const SEV = { critical: 'critical', blocker: 'critical', blocking: 'critical', fatal: 'critical', high: 'high', error: 'high', major: 'high',
  medium: 'warning', warning: 'warning', warn: 'warning', moderate: 'warning', low: 'note', info: 'note', note: 'note', notice: 'note', minor: 'note' };
export const severityOf = s => (typeof s === 'string' && Object.hasOwn(SEV, s.toLowerCase()) ? SEV[s.toLowerCase()] : null);
export const RANK = Object.fromEntries(SEVERITIES.map((s, i) => [s, i]));

const str = v => (v == null || v === '' ? null : String(v));
const first = (o, keys) => { for (const k of keys) if (Object.hasOwn(o, k) && o[k] != null && o[k] !== '') return o[k]; return null; };
// What a finding is about: the most specific identifying field it carries.
const ENTITY_KEYS = ['gpu', 'uuid', 'node', 'pod', 'pool', 'set', 'model', 'provider', 'key', 'object', 'profile', 'flag', 'served', 'target', 'team', 'job', 'file'];
function entityOf(f) {
  if (f.entity && typeof f.entity === 'object' && f.entity.id != null) return { type: String(f.entity.type || 'unknown'), id: String(f.entity.id) };
  for (const k of ENTITY_KEYS) if (Object.hasOwn(f, k) && f[k] != null && typeof f[k] !== 'object') return { type: k === 'set' ? 'disaggregatedset' : k, id: String(f[k]) };
  return { type: 'unknown', id: null };
}
// What it rests on: the item's own fields other than the ones the finding already carries.
const CARRIED = new Set(['severity', 'level', 'message', 'summary', 'title', 'reason', 'action', 'fix', 'advice', 'do', 'entity']);
const evidenceOf = f => { const e = {}; for (const [k, v] of Object.entries(f)) if (!CARRIED.has(k) && v != null) e[k] = v; return Object.keys(e).length ? [e] : []; };

function generic(items, { command, t }, stats) {
  const out = [];
  for (const f of items || []) {
    if (!f || typeof f !== 'object') { stats.skipped++; continue; }
    const severity = severityOf(first(f, ['severity', 'level'])), title = str(first(f, ['message', 'summary', 'title', 'reason']));
    if (!severity || !title) { stats.skipped++; continue; }
    out.push({ t, severity, command, entity: entityOf(f), title, action: str(first(f, ['action', 'fix', 'advice', 'do'])), evidence: evidenceOf(f) });
  }
  return out;
}

// impact: one finding, the action it ends with
const IMPACT_SEV = { 'shift-first': 'critical', drain: 'high', 'checkpoint-requeue': 'high', quarantine: 'high', watch: 'warning', 'no-evidence': 'note', unresolved: 'note' };
function impact(x, ctx) {
  const a = x.action || {}, severity = IMPACT_SEV[a.verdict];
  if (!severity) return [];
  const t = Number.isFinite(x.at) ? x.at : ctx.t;
  const hard = (x.evidence || []).filter(e => e.severity === 'hard').map(e => e.code).filter(Boolean);
  return [{ t, severity, command: 'fleetops impact', entity: { type: x.kind || 'target', id: String(x.target) },
    title: `${a.verdict} ${x.target}${hard.length ? `: ${[...new Set(hard)].slice(0, 4).join(', ')}` : ''}${(x.workloads || []).length ? ` (${x.workloads.length} workload(s))` : ''}`,
    action: str(a.do), evidence: (x.evidence || []).slice(0, 10) }];
}
// dra: claims on a device that is gone (high), pending claims no node can take (warning)
function dra(x, ctx) {
  const out = [];
  for (const s of x.stale || []) out.push({ t: ctx.t, severity: 'high', command: 'fleetops dra', entity: { type: 'claim', id: `${s.namespace}/${s.claim}` },
    title: `claim ${s.namespace}/${s.claim} holds ${s.pool}/${s.device}, which no ResourceSlice publishes`, action: 'check the GPU and the DRA driver on that node; delete and recreate the pods once it is back or replaced', evidence: [s] });
  for (const p of x.pending || []) if (!p.fits) out.push({ t: ctx.t, severity: 'warning', command: 'fleetops dra', entity: { type: 'claim', id: `${p.namespace}/${p.claim}` },
    title: `claim ${p.namespace}/${p.claim} is pending: ${p.reason}`, action: 'free or add devices of the class it asks for, or change what it asks for', evidence: [p] });
  return out;
}
// drift: a setting that differs across sites; a behaviour difference breaks requests routed there
function drift(x, ctx) {
  const out = [];
  for (const m of x.models || []) for (const d of m.diffs || []) out.push({ t: ctx.t, severity: d.class === 'behavior' ? 'high' : 'warning', command: 'aiinfra inference drift',
    entity: { type: 'model', id: String(m.model) }, title: `${m.model}: ${d.key} differs across sites (${Object.entries(d.values || {}).map(([s, v]) => `${s}=${v}`).join(', ')})`,
    action: `align ${d.key} across ${(m.sites || []).join(', ')}${d.why ? `: ${d.why}` : ''}`, evidence: [d] });
  return out;
}
// survive: a model short of capacity in its worst failure scenario
function survive(x, ctx) {
  const adds = ((x.repair || {}).adds) || [], unfixable = ((x.repair || {}).unfixable) || [];
  return (x.worst || []).filter(w => w.shortfall > 0).map(w => {
    const a = adds.filter(r => r.model === w.model), u = unfixable.filter(r => r.model === w.model);
    return { t: ctx.t, severity: 'high', command: 'aiinfra inference survive', entity: { type: 'model', id: String(w.model) },
      title: `${w.model} is short ${w.shortfall} under "${w.worstScenario}" (demand ${w.demand}, left ${w.capacityLeft})`,
      action: a.length ? `add ${a.map(r => `${r.replicas} replica(s) of ${r.deployment} at ${r.site}`).join(', ')}` : u.length ? 'no configured site can absorb it: add capacity elsewhere or accept the risk in writing' : 'run aiinfra inference survive for the repair',
      evidence: [w] };
  });
}
// exit: providers the fleet cannot leave within their notice
const EXIT_SEV = { 'not-ready': 'high', 'at-risk': 'warning', 'ready-with-adds': 'note' };
function exit(x, ctx) {
  return (x.providers || []).filter(p => EXIT_SEV[p.verdict]).map(p => ({ t: ctx.t, severity: EXIT_SEV[p.verdict], command: 'aiinfra inference exit', entity: { type: 'provider', id: String(p.provider) },
    title: `${p.provider}: ${p.verdict}${(p.reasons || []).length ? ` (${p.reasons[0]})` : ''}`, action: `plan the replacement capacity for ${p.provider} within its ${p.noticeDays ?? '?'}-day notice (aiinfra inference exit lists the adds)`,
    evidence: [{ provider: p.provider, verdict: p.verdict, reasons: p.reasons, noticeDays: p.noticeDays }] }));
}

// The command an output came from: its wrapper key (fleetops), its `kind` (aiinfra inference), or its shape.
export function detect(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
  for (const k of ['qos', 'disagg', 'impact', 'dra']) if (Object.hasOwn(x, k) && x[k] && typeof x[k] === 'object') return { command: `fleetops ${k}`, body: x[k], shape: k };
  if (Object.hasOwn(x, 'nvsentinelCoverage') && x.nvsentinelCoverage && typeof x.nvsentinelCoverage === 'object') return { command: 'fleetops nvsentinel-coverage', body: x.nvsentinelCoverage, shape: 'generic' };
  if (Object.hasOwn(x, 'recovery') && x.recovery && typeof x.recovery === 'object') return { command: 'fleetops recovery', body: x.recovery, shape: 'generic' };
  if (typeof x.kind === 'string' && x.kind.startsWith('aiinfra.inference.')) return { command: `aiinfra inference ${x.kind.slice('aiinfra.inference.'.length)}`, body: x, shape: x.kind.slice('aiinfra.inference.'.length) };
  if (Array.isArray(x.models) && x.models.some(m => Array.isArray(m && m.diffs))) return { command: 'aiinfra inference drift', body: x, shape: 'drift' };
  if (Array.isArray(x.worst) && Array.isArray(x.scenarios)) return { command: 'aiinfra inference survive', body: x, shape: 'survive' };
  if (Array.isArray(x.findings) && typeof x.target === 'string' && typeof x.verdict === 'string' && (x.findings[0] || {}).flag !== undefined) return { command: 'aiinfra inference sglang-preflight', body: x, shape: 'generic' };
  if (Array.isArray(x.findings)) return { command: null, body: x, shape: 'generic' };
  return null;
}

// Findings from one command's --json output. `command` overrides what detect() says; `t` is when it ran (default: an
// `at` in the output, else now). Returns { command, findings, skipped }.
export function normalize(x, { command, t = Math.floor(Date.now() / 1000) } = {}) {
  const d = detect(x), stats = { skipped: 0 };
  if (!d) return { command: command || null, findings: [], skipped: 0, recognized: false };
  const cmd = command || d.command || 'unknown', ctx = { command: cmd, t };
  let out;
  if (d.shape === 'impact') out = impact(d.body, ctx);
  else if (d.shape === 'dra') out = dra(d.body, ctx);
  else if (d.shape === 'drift') out = drift(d.body, ctx);
  else if (d.shape === 'survive') out = survive(d.body, ctx);
  else if (d.shape === 'exit') out = exit(d.body, ctx);
  else out = generic(d.body.findings, ctx, stats);
  for (const f of out) { f.command = cmd; f.source = 'findings'; }
  return { command: cmd, findings: out.sort((a, b) => RANK[a.severity] - RANK[b.severity]), skipped: stats.skipped, recognized: true };
}
