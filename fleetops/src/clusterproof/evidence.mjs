// ClusterProof evidence bundles (format v0): what was measured on a GPU cluster, as a hash-chained file a tenant, a
// provider or an auditor can check without trusting either side's database.
//
// A bundle is a directory: evidence.jsonl (one record per line) and raw/<sha256> (the tool outputs the records cite,
// stored by their digest). Each line is chained like gpu-health's audit log (../../../gpu-health/src/audit.mjs):
//   prev  the previous line's hash; the first line's is SHA-256 of nothing
//   hash  SHA-256 of prev + "\n" + the line's canonical JSON without its hash: keys sorted, no whitespace, which for
//         the values a record allows is RFC 8785 (JCS): sections 3.2.1 (no whitespace), 3.2.2.3 (ECMAScript numbers)
//         and 3.2.3 (keys by UTF-16 code units)
//   seq   the line's position, from 1
// Editing, removing, inserting or reordering a line breaks a hash; changing a raw file breaks its digest. Cutting the
// end off leaves a shorter valid chain, so the head (the last hash) is published or kept elsewhere and checked with
// `verify --head`. Unknown fields are errors: a v0 reader never ignores a field a later version adds.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { append, hashOf } from '../../../gpu-health/src/audit.mjs';
import { VENDORS } from '../../../gpu-health/src/vendors.mjs';

export const API = 'clusterproof.aiinfratools/v0', KIND = 'clusterproof.evidence', FILE = 'evidence.jsonl';
// burn-in: sustained load (DCGM targeted stress, RVS gst/iet, hl-smi stress); diag: the vendor's diagnostic (DCGM diag,
// RVS, hl-smi, SNFM); collective: NCCL, RCCL or HCCL tests; storage: fio; throughput: an inference benchmark;
// inventory: versions and serials; availability: an up or down observation; note: a person's remark
export const TYPES = ['burn-in', 'diag', 'collective', 'storage', 'throughput', 'inventory', 'availability', 'note'];
const NEEDS_NODE = new Set(['burn-in', 'diag', 'inventory']);
export const VERDICTS = ['pass', 'fail', 'info'];
// gpu-health's vendor profiles, so a record joins the device records of the same chip; other for anything else
export const VENDOR_KEYS = [...Object.keys(VENDORS), 'other'];
const FIELDS = ['apiVersion', 'kind', 'seq', 'prev', 'hash', 't', 'type', 'subject', 'tool', 'verdict', 'measurements', 'artifacts', 'by'];
const SUBJECT = ['cluster', 'node', 'nodes', 'device', 'vendor', 'sku'], TOOL = ['name', 'version', 'command'];
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/, NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/, HEX = /^[0-9a-f]{64}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
export const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');
const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
const str = (v, max = 200) => typeof v === 'string' && v.trim() !== '' && v.length <= max;

// a record's problems (chain fields aside), each { path, message }
export function checkRecord(r) {
  const out = [], bad = (p, m) => out.push({ path: p, message: m });
  if (!isObj(r)) return [{ path: '$', message: 'a record is a JSON object' }];
  for (const k of Object.keys(r)) if (!FIELDS.includes(k)) bad(k, `unknown field "${k}" (v0 has ${FIELDS.join(', ')})`);
  if (r.apiVersion !== API) bad('apiVersion', `write "${API}"`);
  if (r.kind !== KIND) bad('kind', `write "${KIND}"`);
  if (typeof r.t !== 'string' || !ISO.test(r.t) || !Number.isFinite(Date.parse(r.t))) bad('t', 'an ISO 8601 UTC time, e.g. 2026-12-21T04:00:00Z');
  if (!TYPES.includes(r.type)) bad('type', `one of ${TYPES.join(', ')}`);
  if (!VERDICTS.includes(r.verdict)) bad('verdict', `one of ${VERDICTS.join(', ')}`);
  const s = r.subject;
  if (!isObj(s)) bad('subject', 'an object with cluster (and node or nodes)');
  else {
    for (const k of Object.keys(s)) if (!SUBJECT.includes(k)) bad(`subject.${k}`, `unknown field (v0 has ${SUBJECT.join(', ')})`);
    if (!(typeof s.cluster === 'string' && ID.test(s.cluster))) bad('subject.cluster', 'a name: letters, digits and ._:/@-');
    if (s.node !== undefined && !(typeof s.node === 'string' && ID.test(s.node))) bad('subject.node', 'a node name');
    if (s.nodes !== undefined && !(Array.isArray(s.nodes) && s.nodes.length >= 2 && s.nodes.every(n => typeof n === 'string' && ID.test(n)) && new Set(s.nodes).size === s.nodes.length)) bad('subject.nodes', 'two or more different node names (one node: write node)');
    if (s.node !== undefined && s.nodes !== undefined) bad('subject', 'node or nodes, not both');
    if (NEEDS_NODE.has(r.type) && s.node === undefined) bad('subject.node', `a ${r.type} record names its node`);
    if (s.device !== undefined && !(typeof s.device === 'string' && ID.test(s.device))) bad('subject.device', 'a device index or UUID, as text');
    if (s.device !== undefined && s.node === undefined) bad('subject.device', 'a device belongs to a node: write node too');
    if (s.vendor !== undefined && !VENDOR_KEYS.includes(s.vendor)) bad('subject.vendor', `one of ${VENDOR_KEYS.join(', ')}`);
    if (s.sku !== undefined && !str(s.sku, 64)) bad('subject.sku', 'the chip, e.g. H100, MI300X, Gaudi3');
  }
  if (r.type !== 'note' || r.tool !== undefined) {
    if (!isObj(r.tool) || !str(r.tool.name, 64)) bad('tool', 'what measured it: { name, version?, command? }');
    else for (const k of Object.keys(r.tool)) if (!TOOL.includes(k) || !str(r.tool[k], 1000)) bad(`tool.${k}`, TOOL.includes(k) ? 'non-empty text' : `unknown field (v0 has ${TOOL.join(', ')})`);
  }
  if (r.measurements !== undefined) {
    if (!isObj(r.measurements)) bad('measurements', 'an object: name → { value, unit }');
    else for (const [k, m] of Object.entries(r.measurements)) {
      if (!NAME.test(k)) bad(`measurements.${k}`, 'a name: a letter, then letters, digits and _.-');
      if (!isObj(m) || !Number.isFinite(m.value) || !str(m.unit, 32) || Object.keys(m).some(x => x !== 'value' && x !== 'unit')) bad(`measurements.${k}`, '{ value: a number, unit: text }, e.g. { "value": 391.2, "unit": "GB/s" }');
    }
  }
  if (r.artifacts !== undefined) {
    if (!Array.isArray(r.artifacts)) bad('artifacts', 'a list of { name, sha256, bytes }');
    else r.artifacts.forEach((a, i) => {
      if (!isObj(a) || !str(a.name, 255) || /[/\\]/.test(a.name) || !HEX.test(a.sha256) || !Number.isSafeInteger(a.bytes) || a.bytes < 0 || Object.keys(a).length !== 3) bad(`artifacts[${i}]`, '{ name: a file name, sha256: 64 lower-case hex digits, bytes: a count }');
    });
  }
  if (r.by !== undefined && !str(r.by, 200)) bad('by', 'who recorded it, as text');
  return out;
}

// add one record to a bundle: the raw files are copied in by digest, then the line is chained and appended
export function addRecord(dir, body, rawFiles = []) {
  const v = verifyBundle(dir, { missingOk: true });
  if (!v.ok) throw new Error(`the bundle at ${dir} does not verify (${v.problems[0].message}); fix it or start a new bundle`);
  const artifacts = rawFiles.map(f => { const b = fs.readFileSync(f); return { name: path.basename(f), sha256: sha256(b), bytes: b.length, b }; });
  const rec = Object.assign({ apiVersion: API, kind: KIND }, body, artifacts.length ? { artifacts: [...(body.artifacts || []), ...artifacts.map(({ b, ...a }) => a)] } : {});
  const probs = checkRecord(rec);
  if (probs.length) throw new Error(probs.map(p => `${p.path}: ${p.message}`).join('\n'));
  fs.mkdirSync(path.join(dir, 'raw'), { recursive: true });
  for (const a of artifacts) { const to = path.join(dir, 'raw', a.sha256); if (!fs.existsSync(to)) fs.writeFileSync(to, a.b, { flag: 'wx' }); }
  for (const a of rec.artifacts || []) if (!fs.existsSync(path.join(dir, 'raw', a.sha256))) throw new Error(`artifact ${a.name}: no raw/${a.sha256} in the bundle; pass the file with --raw`);
  return append(path.join(dir, FILE), rec);
}

// every check, from the bundle alone: line by line, each problem with its line and a code
export function verifyBundle(dir, { head = null, missingOk = false } = {}) {
  const file = path.join(dir, FILE), problems = [], P = (line, code, message) => problems.push({ line, code, message });
  const sum = { kind: 'clusterproof.evidence-verify', bundle: dir, ok: false, records: 0, head: null, byType: {}, byVerdict: {}, vendors: [], nodes: 0, artifacts: 0, problems, list: [] };
  if (!fs.existsSync(file)) { if (!missingOk) P(0, 'no-bundle', `no ${FILE} in ${dir}`); sum.ok = !problems.length && !head; return sum; }
  const text = fs.readFileSync(file, 'utf8'), vendors = new Set(), nodes = new Set(), seen = new Set();
  let prev = sha256(''), n = 0, sawHead = false;
  text.split('\n').forEach((raw, i) => {
    if (!raw.trim()) return;
    const line = i + 1;
    let r;
    try { r = JSON.parse(raw); } catch { P(line, 'not-json', `line ${line} is not JSON`); prev = null; n++; return; }
    n++;
    for (const p of checkRecord(r)) P(line, 'field', `line ${line}: ${p.path}: ${p.message}`);
    if (r.seq !== n) P(line, 'seq', `line ${line}: seq ${r.seq}, expected ${n}: records were removed or reordered`);
    if (prev !== null && r.prev !== prev) P(line, 'prev', `line ${line}: prev does not match the record before it: a record before it was changed, removed or inserted`);
    if (typeof r.hash !== 'string' || hashOf(r.prev, r) !== r.hash) P(line, 'hash', `line ${line}: the content does not match its hash: the record was edited`);
    prev = r.hash;
    if (head && r.hash === head) sawHead = true;
    for (const a of Array.isArray(r.artifacts) ? r.artifacts : []) {
      if (!a || !HEX.test(a.sha256)) continue;
      const f = path.join(dir, 'raw', a.sha256);
      if (!fs.existsSync(f)) { P(line, 'artifact-missing', `line ${line}: ${a.name}: raw/${a.sha256} is missing`); continue; }
      const b = fs.readFileSync(f);
      if (sha256(b) !== a.sha256) P(line, 'artifact-changed', `line ${line}: ${a.name}: raw/${a.sha256.slice(0, 12)}… was changed after it was recorded`);
      else if (b.length !== a.bytes) P(line, 'artifact-size', `line ${line}: ${a.name}: ${b.length} bytes, the record says ${a.bytes}`);
      seen.add(a.sha256);
    }
    const s = isObj(r.subject) ? r.subject : {};
    if (s.vendor) vendors.add(s.vendor);
    for (const x of [s.node, ...(Array.isArray(s.nodes) ? s.nodes : [])]) if (x) nodes.add(x);
    sum.byType[r.type] = (sum.byType[r.type] || 0) + 1; sum.byVerdict[r.verdict] = (sum.byVerdict[r.verdict] || 0) + 1;
    sum.list.push({ seq: r.seq, t: r.t, type: r.type, verdict: r.verdict, cluster: s.cluster, node: s.node || (s.nodes || []).join(','), device: s.device, vendor: s.vendor, sku: s.sku, tool: (r.tool || {}).name, measurements: r.measurements, artifacts: (r.artifacts || []).map(a => a && a.name) });
  });
  if (text && !text.endsWith('\n')) P(n, 'cut', 'the last line has no line end: the bundle was cut mid-write');
  if (head && !sawHead) P(0, 'head', `the head ${String(head).slice(0, 12)}… recorded earlier is not in the chain: records were removed from the end or rewritten`);
  const rawDir = path.join(dir, 'raw');
  sum.unreferenced = fs.existsSync(rawDir) ? fs.readdirSync(rawDir).filter(f => !seen.has(f)).length : 0;
  Object.assign(sum, { ok: !problems.length, records: n, head: prev, vendors: [...vendors].sort(), nodes: nodes.size, artifacts: seen.size });
  return sum;
}
