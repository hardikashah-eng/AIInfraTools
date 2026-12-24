// An evidence pack: the reports the tools already produce (policy and residency checks, key audits, BOMs, drift,
// exit readiness, trace lints, Path Doctor diagnoses, approval queues and their audit logs), gathered into one
// directory with a SHA-256 for every file, a map from each report to the controls it supports, and one root digest
// over all of it. A pack can name the previous pack's root, so packs form a chain; and it can be signed with an
// Ed25519 key, so a reviewer can check who produced it. Nothing here certifies anything: it maps evidence to controls
// for an auditor to judge.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Control families, at the level the public texts make unambiguous. Override or extend with --controls.
export const CONTROLS = {
  'ISO42001-A.2': { framework: 'ISO/IEC 42001', title: 'A.2 Policies related to AI' },
  'ISO42001-A.4': { framework: 'ISO/IEC 42001', title: 'A.4 Resources for AI systems' },
  'ISO42001-A.6': { framework: 'ISO/IEC 42001', title: 'A.6 AI system life cycle' },
  'ISO42001-A.7': { framework: 'ISO/IEC 42001', title: 'A.7 Data for AI systems' },
  'ISO42001-A.9': { framework: 'ISO/IEC 42001', title: 'A.9 Use of AI systems' },
  'ISO42001-A.10': { framework: 'ISO/IEC 42001', title: 'A.10 Third-party and customer relationships' },
  'SOC2-CC6.1': { framework: 'SOC 2', title: 'CC6.1 Logical access security' },
  'SOC2-CC7.2': { framework: 'SOC 2', title: 'CC7.2 Monitoring of system components' },
  'SOC2-CC8.1': { framework: 'SOC 2', title: 'CC8.1 Change management' },
  'SOC2-CC9.2': { framework: 'SOC 2', title: 'CC9.2 Vendor and business partner risk' },
  'NIST-AI-RMF-GOVERN': { framework: 'NIST AI RMF', title: 'GOVERN' },
  'NIST-AI-RMF-MEASURE': { framework: 'NIST AI RMF', title: 'MEASURE' },
  'NIST-AI-RMF-MANAGE': { framework: 'NIST AI RMF', title: 'MANAGE' },
  'EU-AI-Act-Art12': { framework: 'EU AI Act', title: 'Art. 12 Record-keeping' },
  'EU-AI-Act-Art14': { framework: 'EU AI Act', title: 'Art. 14 Human oversight' },
  'EU-AI-Act-Art15': { framework: 'EU AI Act', title: 'Art. 15 Accuracy, robustness and cybersecurity' },
  'EU-AI-Act-Art17': { framework: 'EU AI Act', title: 'Art. 17 Quality management system' },
};

export const MAP = {
  'policy': ['ISO42001-A.2', 'ISO42001-A.7', 'SOC2-CC8.1', 'NIST-AI-RMF-GOVERN', 'EU-AI-Act-Art17'],
  'sarif': ['ISO42001-A.2', 'SOC2-CC8.1', 'EU-AI-Act-Art17'],
  'residency': ['ISO42001-A.7', 'ISO42001-A.10', 'NIST-AI-RMF-GOVERN'],
  'keys': ['SOC2-CC6.1', 'ISO42001-A.9', 'NIST-AI-RMF-GOVERN'],
  'bom': ['ISO42001-A.4', 'ISO42001-A.6', 'SOC2-CC7.2', 'NIST-AI-RMF-MEASURE', 'EU-AI-Act-Art15'],
  'drift': ['ISO42001-A.6', 'SOC2-CC7.2', 'NIST-AI-RMF-MEASURE'],
  'exit': ['ISO42001-A.10', 'SOC2-CC9.2', 'NIST-AI-RMF-MANAGE', 'EU-AI-Act-Art15'],
  'survive': ['SOC2-CC9.2', 'NIST-AI-RMF-MANAGE', 'EU-AI-Act-Art15'],
  'trace-lint': ['ISO42001-A.6', 'SOC2-CC7.2', 'EU-AI-Act-Art12'],
  'path-diagnosis': ['SOC2-CC7.2', 'NIST-AI-RMF-MEASURE'],
  'approval-audit-log': ['SOC2-CC8.1', 'NIST-AI-RMF-MANAGE', 'EU-AI-Act-Art12', 'EU-AI-Act-Art14'],
  'approval-queue': ['SOC2-CC8.1', 'NIST-AI-RMF-MANAGE', 'EU-AI-Act-Art14'],
};

// what a report is, and whether it carries findings, from its own fields
export function classify(name, text) {
  const isEvent = e => e && typeof e === 'object' && !Array.isArray(e) && e.event && e.id != null;
  const auditLog = v => {
    const chained = v.filter(e => e.hash);
    const head = chained.length ? chained[chained.length - 1].hash : null;
    return { kind: 'approval-audit-log', summary: `${v.length} events${head ? `; chain head ${head.slice(0, 12)}…` : ''}`, chainHead: head, findings: 0 };
  };
  let v;
  try { v = JSON.parse(text); } catch {
    try { v = text.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l)); } catch { return { kind: 'unclassified', summary: 'not JSON' }; }
    return v.length && v.every(isEvent) ? auditLog(v) : { kind: 'unclassified', summary: `${v.length} JSON lines` };
  }
  if (isEvent(v)) return auditLog([v]); // a log with one event parses as one JSON object
  if (!v || typeof v !== 'object') return { kind: 'unclassified', summary: 'not a report' };
  const k = String(v.kind || '');
  const errs = c => (c && (c.error || 0)) || 0;
  if (k === 'aiinfra.inference.policy') return { kind: 'policy', summary: `${errs(v.counts)} errors, ${v.counts.warning} warnings`, findings: errs(v.counts) };
  if (k === 'aiinfra.inference.keys') return { kind: 'keys', summary: `${v.active} active keys; ${errs(v.counts)} errors, ${v.counts.warning} warnings`, findings: errs(v.counts) };
  if (k === 'aiinfra.inference.bom') return { kind: 'bom', summary: `${(v.counts && v.counts.skew) || 0} skews, ${(v.counts && v.counts.advisories) || 0} advisories`, findings: ((v.counts && v.counts.skew) || 0) + ((v.counts && v.counts.advisories) || 0) };
  // exit's --fail gates on not-ready and at-risk (adds slower than the notice: the fleet runs short for the gap), so
  // both are open findings here too
  if (k === 'aiinfra.inference.exit') {
    const n = verdict => (v.providers || []).filter(p => p && p.verdict === verdict).length, notReady = n('not-ready'), atRisk = n('at-risk');
    return { kind: 'exit', summary: `${notReady} providers not ready to exit, ${atRisk} at risk`, findings: notReady + atRisk };
  }
  if (k === 'aiinfra.hybrid.lint') return { kind: 'trace-lint', summary: `${errs(v.counts)} errors, ${(v.counts && v.counts.warning) || 0} warnings`, findings: errs(v.counts) };
  if (v.version === '2.1.0' && Array.isArray(v.runs)) { const n = v.runs.flatMap(r => r.results || []).filter(r => r.level === 'error').length; return { kind: 'sarif', summary: `${n} error results`, findings: n }; }
  if (Array.isArray(v.rows) && v.counts && 'violation' in v.counts && Array.isArray(v.uncovered)) return { kind: 'residency', summary: `${v.counts.violation} violations, ${v.counts.unknown} unknown`, findings: v.counts.violation + (v.counts.missing || 0) };
  if (Array.isArray(v.scenarios) && Array.isArray(v.worst) && v.repair) return { kind: 'survive', summary: `${v.failing || 0} failing scenarios`, findings: v.failing || 0 };
  if (Array.isArray(v.models) && Array.isArray(v.behaviorDiffs)) return { kind: 'drift', summary: `${v.behaviorDiffs.length} behavior differences`, findings: v.behaviorDiffs.length };
  if (v.schemaVersion === 1 && Array.isArray(v.paths)) return { kind: 'path-diagnosis', summary: `${v.paths.length} requests`, findings: 0 };
  if (Array.isArray(v.actions) && v.actions.every(a => a && a.status)) return { kind: 'approval-queue', summary: `${v.actions.length} actions`, findings: 0 };
  return { kind: 'unclassified', summary: k ? `kind ${k}` : 'unknown report' };
}

// canonical JSON: sorted keys, so the same content always hashes the same
export const canonical = v => (Array.isArray(v) ? `[${v.map(canonical).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}` : JSON.stringify(v));
export const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
export const rootOf = m => sha256(canonical(Object.assign({}, m, { root: undefined })));

// files to pack: the given files, and *.json, *.jsonl, *.sarif under the given directories
export function collect(inputs) {
  const out = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(json|jsonl|sarif)$/i.test(e.name)) out.push(p); } };
  for (const i of inputs) { if (!fs.existsSync(i)) throw new Error(`no such file or directory: ${i}`); if (fs.statSync(i).isDirectory()) walk(i); else out.push(i); }
  return [...new Set(out)];
}

export function controlTable(files, catalog = CONTROLS, map = MAP) {
  return Object.entries(catalog).map(([id, c]) => {
    const ev = files.filter(f => (map[f.kind] || []).includes(id));
    return { id, framework: c.framework, title: c.title, evidence: ev.map(f => f.name), status: !ev.length ? 'no evidence' : ev.some(f => f.findings > 0) ? 'evidence with findings' : 'evidence' };
  });
}

export function build(inputs, { at = new Date().toISOString(), previous = null, controls = null } = {}) {
  const catalog = Object.assign({}, CONTROLS, (controls && controls.controls) || {});
  const map = Object.assign({}, MAP, (controls && controls.map) || {});
  const used = new Set();
  const files = collect(inputs).map((p, i) => {
    const buf = fs.readFileSync(p);
    let name = `${String(i + 1).padStart(3, '0')}-${path.basename(p)}`;
    while (used.has(name)) name = '_' + name; used.add(name);
    const c = classify(p, buf.toString('utf8'));
    return Object.assign({ name, source: p, sha256: sha256(buf), bytes: buf.length }, c);
  });
  if (!files.length) throw new Error('no reports found: give --in with report files or directories');
  const manifest = { kind: 'aiinfra.evidence.manifest', version: 1, created: at, files: files.map(f => ({ name: f.name, source: f.source, sha256: f.sha256, bytes: f.bytes, kind: f.kind, summary: f.summary, findings: f.findings ?? null, chainHead: f.chainHead || undefined })),
    controls: controlTable(files, catalog, map), previous: previous ? { root: previous.root, created: previous.created } : null };
  manifest.root = rootOf(manifest);
  return manifest;
}

export function sign(manifest, privatePem) {
  const key = crypto.createPrivateKey(privatePem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`the signing key is ${key.asymmetricKeyType}, not ed25519: openssl genpkey -algorithm ed25519 -out evidence.key`);
  return { alg: 'ed25519', signs: 'manifest.root', root: manifest.root, publicKey: crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' }), signature: crypto.sign(null, Buffer.from(manifest.root, 'utf8'), key).toString('base64') };
}

export function summaryMd(m, signature) {
  const by = s => m.controls.filter(c => c.status === s).length;
  return [
    `# Evidence pack`,
    '',
    `Created ${m.created}. Root digest \`${m.root}\`${m.previous ? `; follows pack \`${m.previous.root}\` (${m.previous.created})` : ''}.`,
    signature ? `Signed with Ed25519; check with \`aiinfra inference evidence --verify <this directory> --pubkey <the signer's public key>\`.` : 'Not signed. Check its integrity with `aiinfra inference evidence --verify <this directory>`.',
    '',
    `${by('evidence')} controls have evidence, ${by('evidence with findings')} have evidence with open findings, ${by('no evidence')} have none in this pack.`,
    '',
    '| Control | Framework | Status | Evidence |', '| --- | --- | --- | --- |',
    ...m.controls.map(c => `| ${c.title} | ${c.framework} | ${c.status} | ${c.evidence.join(', ') || '–'} |`),
    '', '## Files', '', '| File | Kind | Summary | SHA-256 |', '| --- | --- | --- | --- |',
    ...m.files.map(f => `| ${f.name} | ${f.kind} | ${f.summary} | \`${f.sha256.slice(0, 16)}…\` |`),
    '', 'This pack maps evidence to control families as a starting point. It does not certify compliance: an assessor decides whether the evidence meets each control.', '',
  ].join('\n');
}

export function writePack(dir, manifest, signature) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} exists and is not empty: give a new directory for the pack`);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  for (const f of manifest.files) fs.copyFileSync(f.source, path.join(dir, 'files', f.name));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 1) + '\n');
  if (signature) fs.writeFileSync(path.join(dir, 'signature.json'), JSON.stringify(signature, null, 1) + '\n');
  fs.writeFileSync(path.join(dir, 'SUMMARY.md'), summaryMd(manifest, signature));
}

export function verify(dir, { publicPem = null, previous = null } = {}) {
  const problems = [], notes = [];
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (rootOf(m) !== m.root) problems.push('manifest.json was changed after it was made: its root digest does not match its content');
  const listed = new Set(m.files.map(f => f.name));
  for (const f of m.files) {
    const p = path.join(dir, 'files', f.name);
    if (!fs.existsSync(p)) { problems.push(`${f.name} is missing`); continue; }
    if (sha256(fs.readFileSync(p)) !== f.sha256) problems.push(`${f.name} does not match its SHA-256 in the manifest`);
  }
  if (fs.existsSync(path.join(dir, 'files'))) for (const n of fs.readdirSync(path.join(dir, 'files'))) if (!listed.has(n)) problems.push(`${n} is in the pack but not in the manifest`);
  const sp = path.join(dir, 'signature.json');
  let signed = null;
  if (fs.existsSync(sp)) {
    const s = JSON.parse(fs.readFileSync(sp, 'utf8'));
    const key = crypto.createPublicKey(publicPem || s.publicKey);
    if (s.root !== m.root) problems.push('signature.json signs a different root than the manifest');
    else if (!crypto.verify(null, Buffer.from(m.root, 'utf8'), key, Buffer.from(s.signature, 'base64'))) problems.push(publicPem ? 'the signature does not verify with the given public key' : 'the signature does not verify with its embedded public key');
    else signed = publicPem ? 'verified with the given public key' : 'verified with the key embedded in the pack (this shows integrity, not who signed: pass --pubkey)';
  } else if (publicPem) problems.push('a public key was given but the pack is not signed');
  if (previous) {
    if (rootOf(previous) !== previous.root) problems.push('the previous manifest was changed after it was made');
    if (!m.previous) problems.push('this pack does not name a previous pack');
    else if (m.previous.root !== previous.root) problems.push(`this pack follows ${m.previous.root.slice(0, 12)}…, not the given previous pack ${previous.root.slice(0, 12)}…`);
    else notes.push('follows the given previous pack');
  }
  return { kind: 'aiinfra.evidence.verify', ok: problems.length === 0, root: m.root, files: m.files.length, signed, problems, notes };
}
