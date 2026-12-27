// The store's current findings as metrics for the tools a team already watches: an OTLP/JSON ExportMetricsServiceRequest
// (any OpenTelemetry collector or backend) or Datadog's POST /api/v2/series payload. Files only: nothing is sent.
//
//   aiinfra.finding.count     gauge, unit {finding}: findings in each diagnostic command's latest run, by severity and
//                             entity type (and entity id with perEntity); series seen earlier in the window report 0
//   aiinfra.finding.run.age   gauge, unit s: seconds since each command's latest run, so a stalled diagnostic shows
//
// "Current" is each command's newest run (its records share one t) within [at - maxAgeS, at]. A clean run imports no
// records, so a cleared finding stays until a newer run with findings replaces it or it ages out of the window.
// Formats: OTLP JSON encoding (64-bit integers as decimal strings, enums as integers, lowerCamelCase keys) and the
// /v1/metrics request, https://opentelemetry.io/docs/specs/otlp/; names and units after
// https://opentelemetry.io/docs/specs/semconv/general/naming/ (.count for a non-monotonic count) and
// https://opentelemetry.io/docs/specs/semconv/general/metrics/ ({finding}). Datadog: type 3 = gauge, points of
// { timestamp (s), value }, at most 512000 bytes a payload, points at most 1 hour old or 10 minutes ahead,
// https://docs.datadoghq.com/api/latest/metrics/submit-metrics/; tags lower-cased, other characters to _, starting with a
// letter, at most 200 characters, https://docs.datadoghq.com/getting_started/tagging/.
import fs from 'node:fs';

export const DD_MAX_BYTES = 512000, DD_MAX_PAST_S = 3600, DD_MAX_AHEAD_S = 600, DD_TAG_MAX = 200;
const SEV = ['critical', 'high', 'warning', 'note'];

// rows: [{ command, severity, entityType, entityId?, value }], runs: [{ command, t, age }]
export function currentFindings(store, { at, maxAgeS = 86400, from, perEntity = false } = {}) {
  if (!Number.isFinite(at)) throw new Error('at: a time is needed');
  const lo = Number.isFinite(from) ? from : at - maxAgeS;
  const recs = store.query('finding', { from: lo, to: at }).filter(r => r.t >= lo && r.t <= at);
  const latest = new Map();
  for (const r of recs) if (!(latest.get(r.command) >= r.t)) latest.set(r.command, r.t);
  const key = r => [r.command, r.severity, (r.entity && r.entity.type) || 'unknown', perEntity ? String((r.entity && r.entity.id) ?? '') : ''].join('\u0000');
  const rows = new Map();
  for (const r of recs) {
    const k = key(r);
    if (!rows.has(k)) rows.set(k, { command: r.command, severity: r.severity, entityType: (r.entity && r.entity.type) || 'unknown', ...(perEntity ? { entityId: String((r.entity && r.entity.id) ?? '') } : {}), value: 0 });
    if (r.t === latest.get(r.command)) rows.get(k).value++;
  }
  const out = [...rows.values()].sort((a, b) => a.command.localeCompare(b.command) || SEV.indexOf(a.severity) - SEV.indexOf(b.severity)
    || a.entityType.localeCompare(b.entityType) || String(a.entityId ?? '').localeCompare(String(b.entityId ?? '')));
  const runs = [...latest].sort((a, b) => a[0].localeCompare(b[0])).map(([command, t]) => ({ command, t, age: Math.max(0, Math.round(at - t)) }));
  return { from: lo, to: at, rows: out, runs, findings: out.reduce((n, r) => n + r.value, 0) };
}

// "env:prod,cluster:a" → [['env', 'prod'], ['cluster', 'a']]
export function parseTags(s) {
  if (s == null || s === true || s === '') return [];
  return String(s).split(',').map(x => x.trim()).filter(Boolean).map(x => {
    const i = x.indexOf(':');
    if (i < 1 || i === x.length - 1) throw new Error(`--tags: "${x}" is not key:value`);
    return [x.slice(0, i), x.slice(i + 1)];
  });
}

const attr = (key, v) => ({ key, value: { stringValue: String(v) } });
const nanos = at => String(BigInt(Math.floor(at)) * 1000000000n);
const ATTR = { command: 'aiinfra.finding.command', severity: 'aiinfra.finding.severity', entityType: 'aiinfra.finding.entity.type', entityId: 'aiinfra.finding.entity.id' };

export function toOtlp(cur, { at, tags = [] } = {}) {
  const t = nanos(at);
  const point = (value, attrs) => ({ timeUnixNano: t, asInt: String(value), attributes: attrs });
  return { resourceMetrics: [{
    resource: { attributes: [attr('service.name', 'fleetops'), ...tags.map(([k, v]) => attr(k, v))] },
    scopeMetrics: [{ scope: { name: 'aiinfra-tools/fleetops/findings-metrics' }, metrics: [
      { name: 'aiinfra.finding.count', unit: '{finding}', description: 'Findings in each diagnostic command\'s latest run (fleetops data import findings)',
        gauge: { dataPoints: cur.rows.map(r => point(r.value, Object.entries(ATTR).filter(([f]) => r[f] !== undefined).map(([f, k]) => attr(k, r[f])))) } },
      { name: 'aiinfra.finding.run.age', unit: 's', description: 'Seconds since each diagnostic command\'s latest run with findings',
        gauge: { dataPoints: cur.runs.map(r => point(r.age, [attr(ATTR.command, r.command)])) } },
    ] }],
  }] };
}

// A tag must start with a letter (Datadog's tagging rules): fleetops' own keys do, so only a --tags key can fail, and it
// fails here, before any file is written. At most DD_TAG_MAX UTF-16 code units, never cutting a surrogate pair: tags
// keep letters outside the Basic Multilingual Plane (such as 𠮷, U+20BB7), and half of one is no character at all.
export function ddTag(k, v) {
  const s = `${k}:${v}`.toLowerCase().replace(/[^\p{L}\p{N}_\-:./]/gu, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '');
  if (!/^\p{L}/u.test(s)) throw new Error(`--tags: "${k}:${v}" is "${s}" as a Datadog tag, which must start with a letter`);
  const cut = s.slice(0, DD_TAG_MAX), last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
const DD = { command: 'command', severity: 'severity', entityType: 'entity_type', entityId: 'entity_id' };

// Payloads of { series }, each at most DD_MAX_BYTES as UTF-8 JSON (the bytes that are posted; a JS string's length
// counts UTF-16 code units, which undercounts non-ASCII tags such as a CJK entity id up to 3 bytes to 1).
const utf8 = x => Buffer.byteLength(x, 'utf8'), DD_EMPTY = utf8('{"series":[]}');
export function toDatadog(cur, { at, tags = [] } = {}) {
  const ts = Math.floor(at), extra = tags.map(([k, v]) => ddTag(k, v)), base = ['source:fleetops', ...extra];
  const series = [
    ...cur.rows.map(r => ({ metric: 'aiinfra.finding.count', type: 3, points: [{ timestamp: ts, value: r.value }],
      tags: [...base, ...Object.entries(DD).filter(([f]) => r[f] !== undefined).map(([f, k]) => ddTag(k, r[f]))] })),
    ...cur.runs.map(r => ({ metric: 'aiinfra.finding.run.age', type: 3, points: [{ timestamp: ts, value: r.age }], tags: [...base, ddTag('command', r.command)] })),
  ];
  const payloads = [];
  let batch = [], size = DD_EMPTY;
  for (const s of series) {
    const n = utf8(JSON.stringify(s)) + 1;
    if (batch.length && size + n > DD_MAX_BYTES) { payloads.push({ series: batch }); batch = []; size = DD_EMPTY; }
    batch.push(s); size += n;
  }
  if (batch.length) payloads.push({ series: batch });
  return payloads;
}

// Writes FILE: one OTLP request, or one Datadog payload per line (JSON Lines). Returns what the CLI prints.
export function writeFindingsMetrics(store, file, { format, at, now = Date.now() / 1000, tags = [], ...opts }) {
  const cur = currentFindings(store, { at, ...opts }), warnings = [];
  let lines, series;
  if (format === 'otel-metrics') { lines = [toOtlp(cur, { at, tags })]; series = cur.rows.length + cur.runs.length; }
  else if (format === 'datadog') {
    lines = toDatadog(cur, { at, tags }); series = lines.reduce((n, p) => n + p.series.length, 0);
    if (at < now - DD_MAX_PAST_S || at > now + DD_MAX_AHEAD_S) warnings.push('Datadog keeps points at most 1 hour old and 10 minutes ahead: post this soon after --at, or omit --at');
  } else throw new Error('format: otel-metrics | datadog');
  if (!cur.runs.length) warnings.push(`no findings between ${new Date(cur.from * 1000).toISOString()} and ${new Date(cur.to * 1000).toISOString()}: import some with fleetops data import findings FILE`);
  fs.writeFileSync(file, lines.length ? lines.map(x => JSON.stringify(x)).join('\n') + '\n' : '');
  return { file, format, at: Math.floor(at), from: cur.from, series, payloads: lines.length, findings: cur.findings, commands: cur.runs.length, warnings };
}
