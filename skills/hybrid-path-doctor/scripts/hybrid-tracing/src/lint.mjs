// Trace conformance and privacy lint for OTLP/JSON exports from a hybrid inference stack (gateway, engines, agents).
// A cross-site trace is evidence only if it can be read: every service names itself and its site, GenAI spans carry the
// attributes the semantic conventions require, the clocks agree well enough that a child does not start before its
// parent, and nothing in it is data that should never have left the site: prompt and completion content, personal
// data, credentials. This reads an export and reports what is missing or should not be there. Values it flags are
// never echoed: a finding names the attribute, the span and a masked sample (two characters and a length).
import { attrs, collect, violations, readRequests, kindOf, KIND } from './skew.mjs';

export const RULES = {
  'resource/no-service-name': ['error', 'A resource has no service.name'],
  'resource/unknown-service': ['warning', 'A resource uses the SDK default service name'],
  'resource/no-site': ['warning', 'A resource names no site, region or cluster, so its spans cannot be placed'],
  'schema/missing': ['note', 'Spans carry no schemaUrl, so the semantic conventions version is unknown'],
  'schema/mixed': ['warning', 'Services export different semantic conventions versions'],
  'genai/missing-operation': ['error', 'A GenAI span has no gen_ai.operation.name'],
  'genai/missing-provider': ['error', 'A GenAI span has no gen_ai.provider.name'],
  'genai/missing-model': ['warning', 'A GenAI inference span has no gen_ai.request.model'],
  'genai/missing-usage': ['note', 'A successful GenAI inference span records no token usage'],
  'genai/deprecated-attribute': ['warning', 'A span uses a deprecated GenAI attribute'],
  'genai/error-without-type': ['warning', 'A failed GenAI span has no error.type'],
  'privacy/content-captured': ['error', 'Prompt, completion or tool content is recorded in the trace'],
  'privacy/secret': ['error', 'A value looks like a credential'],
  'privacy/pii': ['error', 'A value looks like personal data'],
  'privacy/user-id': ['warning', 'A span or resource records an end-user identifier'],
  'span/missing-time': ['warning', 'A span has no start or end time'],
  'span/negative-duration': ['error', 'A span ends before it starts'],
  'span/duplicate-id': ['error', 'Two different spans share a trace and span id'],
  'span/orphan': ['note', 'A span\'s parent is not in the export'],
  'clock/causality': ['warning', 'A child span on another machine starts before its parent'],
};

export const DEFAULTS = {
  site_keys: ['site', 'cloud.region', 'cloud.availability_zone', 'k8s.cluster.name'],
  allow_content: false, pii: true, secrets: true, ignore_keys: [],
};

const INFERENCE_OPS = new Set(['chat', 'text_completion', 'generate_content', 'responses']);
const GENAI_NAME = /^(chat|text_completion|generate_content|embeddings|execute_tool|invoke_agent|create_agent|responses)(\s|$)/;
const CONTENT_KEYS = new Set(['gen_ai.input.messages', 'gen_ai.output.messages', 'gen_ai.system_instructions', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result',
  'gen_ai.prompt', 'gen_ai.completion', 'llm.input_messages', 'llm.output_messages', 'input.value', 'output.value', 'llm.prompts']);
const CONTENT_PREFIX = /^(gen_ai\.(prompt|completion)\.\d+\.|llm\.(input|output)_messages\.)/;
const CONTENT_EVENTS = /^gen_ai\.(content\.(prompt|completion)|(user|system|assistant|tool)\.message|choice|client\.inference\.operation\.details)$/;
const DEPRECATED = { 'gen_ai.system': 'gen_ai.provider.name', 'gen_ai.usage.prompt_tokens': 'gen_ai.usage.input_tokens', 'gen_ai.usage.completion_tokens': 'gen_ai.usage.output_tokens',
  'gen_ai.prompt': 'gen_ai.input.messages (opt-in)', 'gen_ai.completion': 'gen_ai.output.messages (opt-in)',
  // semantic-conventions-genai v0.1.0 (PR #374) renames cache creation to cache write
  'gen_ai.usage.cache_creation.input_tokens': 'gen_ai.usage.cache_write.input_tokens' };
const USER_KEYS = new Set(['enduser.id', 'enduser.pseudo.id', 'user.id', 'user.email', 'user.name', 'user.full_name']);

const luhn = digits => { let sum = 0, alt = false; for (let i = digits.length - 1; i >= 0; i--) { let d = Number(digits[i]); if (alt) { d *= 2; if (d > 9) d -= 9; } sum += d; alt = !alt; } return sum % 10 === 0; };
export const SECRETS = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key id', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['API key (sk-…)', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['JWT', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ['bearer token', /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/i],
  ['key in a URL', /[?&](api[_-]?key|key|token|access_token|sig|signature)=[^&\s]{8,}/i],
];
export const PII = [
  ['email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ['payment card number', /\b(?:\d[ -]?){13,19}\b/, m => { const d = m.replace(/\D/g, ''); return d.length >= 13 && d.length <= 19 && luhn(d); }],
  ['US social security number', /\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/],
  ['phone number', /(?<![\w.])\+\d{1,3}[ -]?\(?\d{1,4}\)?(?:[ -]?\d{2,4}){2,4}(?!\w)/],
];

// two characters and a length: enough to find it, not enough to read it
export const mask = s => { const t = String(s); return `${t.slice(0, 2)}… (${t.length} chars)`; };
// every kind of match in a value (one sample per kind); a pattern with a check tries each candidate
export const scan = (value, list) => {
  const s = typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
  const hits = [];
  for (const [what, re, check] of list) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    for (const m of s.matchAll(g)) if (!check || check(m[0])) { hits.push({ what, sample: mask(m[0]) }); break; }
  }
  return hits;
};
const an = w => (/^[aeiou]/i.test(w) || /^(API|SSN|AWS)\b/.test(w) ? 'an' : 'a');
const flat = list => (list || []).flatMap(a => {
  const v = a.value || {};
  if (v.kvlistValue) return flat(v.kvlistValue.values).map(x => ({ key: `${a.key}.${x.key}`, value: x.value }));
  if (v.arrayValue) return (v.arrayValue.values || []).map((x, i) => ({ key: `${a.key}[${i}]`, value: x }));
  return [{ key: a.key, value: v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? (v.bytesValue != null ? '(bytes)' : undefined) }];
});
const versionOf = url => { const m = /\/schemas\/(\d+\.\d+(?:\.\d+)?)\/?$/.exec(String(url || '')); return m ? m[1] : null; };
const nano = v => { if (v == null || v === '' || v === '0' || v === 0) return null; try { return BigInt(v); } catch { return null; } };

export function lint(requests, rules = {}) {
  const cfg = Object.assign({}, DEFAULTS, rules);
  const ignore = new Set(cfg.ignore_keys || []);
  const groups = new Map();
  const add = (rule, key, o) => {
    const id = `${rule}|${key}`;
    if (!groups.has(id)) groups.set(id, Object.assign({ rule, level: RULES[rule][0], count: 0, examples: [] }, o));
    const g = groups.get(id);
    g.count++;
    if (o.example && g.examples.length < 3 && !g.examples.includes(o.example)) g.examples.push(o.example);
    delete g.example;
  };
  const services = new Set(), schemas = new Map(), seen = new Map(), traces = new Set();
  let spans = 0, genai = 0;
  const checkValue = (key, value, where, service) => {
    if (ignore.has(key)) return;
    if (cfg.secrets) for (const h of scan(value, SECRETS)) add('privacy/secret', `${service}|${key}|${h.what}`, { service, attribute: key, what: h.what, sample: h.sample, example: where, message: `${service}: ${key} holds what looks like ${an(h.what)} ${h.what} (${h.sample})`, fix: 'Remove it at the source, and redact it in the collector (transform or redaction processor) until then; rotate the credential.' });
    if (cfg.pii) for (const h of scan(value, PII)) add('privacy/pii', `${service}|${key}|${h.what}`, { service, attribute: key, what: h.what, sample: h.sample, example: where, message: `${service}: ${key} holds what looks like ${an(h.what)} ${h.what} (${h.sample})`, fix: 'Stop recording it, or hash or redact it in the collector before export.' });
  };
  for (const req of requests || []) {
    for (const rs of req.resourceSpans || []) {
      const rlist = (rs.resource && rs.resource.attributes) || [];
      const ra = attrs(rlist);
      const service = ra['service.name'] != null && ra['service.name'] !== '' ? String(ra['service.name']) : '(no service.name)';
      services.add(service);
      if (service === '(no service.name)') add('resource/no-service-name', service, { service, message: 'A resource has no service.name', fix: 'Set OTEL_SERVICE_NAME or service.name in the resource.' });
      else if (/^unknown_service/.test(service)) add('resource/unknown-service', service, { service, message: `${service} is the SDK default name`, fix: 'Set OTEL_SERVICE_NAME.' });
      if (!cfg.site_keys.some(k => ra[k] != null && ra[k] !== '')) add('resource/no-site', service, { service, message: `${service} names none of ${cfg.site_keys.join(', ')}`, fix: 'Add a site attribute in the resource (OTEL_RESOURCE_ATTRIBUTES or the collector\'s resource processor).' });
      // ignore_keys holds for resource attributes as for span attributes: the user-id check too, not only the value scan
      for (const a of flat(rlist)) { if (ignore.has(a.key)) continue; if (USER_KEYS.has(a.key)) add('privacy/user-id', `${service}|${a.key}`, { service, attribute: a.key, message: `${service}: the resource records ${a.key}`, fix: 'Drop it, or replace it with a pseudonymous id.' }); checkValue(a.key, a.value, 'resource', service); }
      for (const ss of rs.scopeSpans || rs.instrumentationLibrarySpans || []) {
        const ver = versionOf(ss.schemaUrl) || versionOf(rs.schemaUrl);
        if (!schemas.has(service)) schemas.set(service, new Set());
        schemas.get(service).add(ver);
        for (const sp of ss.spans || []) {
          spans++;
          const ref = `${String(sp.traceId || '?').slice(0, 8)}…/${sp.spanId || '?'}`;
          traces.add(sp.traceId);
          const id = `${sp.traceId}/${sp.spanId}`;
          if (seen.has(id)) { if (JSON.stringify(seen.get(id)) !== JSON.stringify(sp)) add('span/duplicate-id', service, { service, example: ref, message: `${service}: different spans share a trace and span id`, fix: 'Check the exporter and any span id rewriting in the pipeline; a retransmitted span must be identical.' }); continue; }
          seen.set(id, sp);
          const st = nano(sp.startTimeUnixNano), en = nano(sp.endTimeUnixNano);
          if (st == null || en == null) add('span/missing-time', service, { service, example: ref, message: `${service}: spans without a start or end time`, fix: 'Make sure spans are ended before export.' });
          else if (en < st) add('span/negative-duration', service, { service, example: ref, message: `${service}: spans that end before they start`, fix: 'A clock step during the span, or a bug in manual timing: check the host clock (chrony) and the instrumentation.' });
          const list = flat(sp.attributes);
          const a = Object.fromEntries(list.map(x => [x.key, x.value]));
          for (const x of list) {
            if (ignore.has(x.key)) continue;
            const base = x.key.replace(/\[\d+\].*$/, '').replace(/^(gen_ai\.(prompt|completion)|llm\.(input|output)_messages)\.\d+\..*$/, '$1.*');
            if (!cfg.allow_content && (CONTENT_KEYS.has(base) || CONTENT_PREFIX.test(x.key))) add('privacy/content-captured', `${service}|${base}`, { service, attribute: base, example: ref, message: `${service}: ${base} records prompt or completion content`, fix: 'Turn content capture off (e.g. OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=false, LiteLLM turn_off_message_logging) or delete it in the collector.' });
            if (USER_KEYS.has(x.key)) add('privacy/user-id', `${service}|${x.key}`, { service, attribute: x.key, example: ref, message: `${service}: spans record ${x.key}`, fix: 'Drop it, or replace it with a pseudonymous id.' });
            checkValue(x.key, x.value, ref, service);
          }
          for (const ev of sp.events || []) {
            if (CONTENT_EVENTS.test(String(ev.name || '')) && !cfg.allow_content) add('privacy/content-captured', `${service}|event:${ev.name}`, { service, attribute: `event ${ev.name}`, example: ref, message: `${service}: ${ev.name} events record message content`, fix: 'Turn content capture off at the source or drop these events in the collector.' });
            for (const x of flat(ev.attributes)) checkValue(`event ${ev.name}: ${x.key}`, x.value, ref, service);
          }
          const hasGenai = list.some(x => x.key.startsWith('gen_ai.'));
          if (!hasGenai && !GENAI_NAME.test(String(sp.name || ''))) continue;
          genai++;
          // the client-span conventions apply to callers of a model (gateways, SDKs, agents); an engine's own server
          // span carries gen_ai.* attributes without an operation and is checked for deprecations only
          const client = a['gen_ai.operation.name'] != null || GENAI_NAME.test(String(sp.name || '')) || kindOf(sp.kind) === KIND.CLIENT;
          for (const [old, now] of Object.entries(DEPRECATED)) if (a[old] != null) add('genai/deprecated-attribute', `${service}|${old}`, { service, attribute: old, example: ref, message: `${service}: ${old} is deprecated`, fix: `Use ${now}: upgrade the instrumentation.` });
          if (!client) continue;
          const op = a['gen_ai.operation.name'] ?? (GENAI_NAME.exec(String(sp.name || '')) || [])[1];
          if (a['gen_ai.operation.name'] == null) add('genai/missing-operation', service, { service, example: ref, message: `${service}: GenAI spans without gen_ai.operation.name`, fix: 'Upgrade the instrumentation or set gen_ai.operation.name (chat, embeddings, execute_tool…).' });
          if (a['gen_ai.provider.name'] == null && a['gen_ai.system'] == null) add('genai/missing-provider', service, { service, example: ref, message: `${service}: GenAI spans without gen_ai.provider.name`, fix: 'Set gen_ai.provider.name (openai, aws.bedrock, gcp.vertex_ai…; a self-hosted engine names itself).' });
          if (INFERENCE_OPS.has(op) && a['gen_ai.request.model'] == null) add('genai/missing-model', service, { service, example: ref, message: `${service}: inference spans without gen_ai.request.model`, fix: 'Set gen_ai.request.model; without it a span can\'t be tied to a deployment.' });
          const failed = [2, '2', 'STATUS_CODE_ERROR'].includes(sp.status && sp.status.code);
          if (failed && a['error.type'] == null) add('genai/error-without-type', service, { service, example: ref, message: `${service}: failed GenAI spans without error.type`, fix: 'Set error.type (the exception type or HTTP status class) on failures.' });
          if (!failed && INFERENCE_OPS.has(op) && a['gen_ai.usage.input_tokens'] == null && a['gen_ai.usage.output_tokens'] == null && a['gen_ai.usage.prompt_tokens'] == null) add('genai/missing-usage', service, { service, example: ref, message: `${service}: successful inference spans without token usage`, fix: 'Record gen_ai.usage.input_tokens and output_tokens; cost and capacity reports need them.' });
        }
      }
    }
  }
  // parents missing from the export, and cross-machine causality (skew.mjs's clock domains)
  // skew.mjs reads times as BigInt: give it only spans whose times parse, and the first of any duplicate id (both
  // reported above)
  const once = new Set();
  const keep = sp => { const id = `${sp.traceId}/${sp.spanId}`; if (once.has(id) || nano(sp.startTimeUnixNano) == null || nano(sp.endTimeUnixNano) == null) return false; once.add(id); return true; };
  const timed = (requests || []).map(rq => Object.assign({}, rq, { resourceSpans: (rq.resourceSpans || []).map(rs => Object.assign({}, rs, {
    scopeSpans: (rs.scopeSpans || rs.instrumentationLibrarySpans || []).map(ss => Object.assign({}, ss, { spans: (ss.spans || []).filter(keep) })),
    instrumentationLibrarySpans: undefined })) }));
  const all = collect(timed);
  const ids = new Set(all.map(s => `${s.traceId}/${s.spanId}`));
  const orphans = all.filter(s => s.parent && !ids.has(`${s.traceId}/${s.parent}`));
  if (orphans.length) add('span/orphan', 'orphan', { message: `${orphans.length} spans whose parent is not in the export (${new Set(orphans.map(s => s.traceId)).size} traces)`, fix: 'Expected for a partial export; otherwise check tail sampling keeps whole traces and every site exports to the same pipeline.', example: `${String(orphans[0].traceId).slice(0, 8)}…/${orphans[0].spanId}` });
  for (const g of groups.values()) if (g.rule === 'span/orphan') g.count = orphans.length;
  const v = violations(all);
  if (v.startBeforeParent || v.endAfterParent) {
    add('clock/causality', 'clock', { message: `${v.startBeforeParent} of ${v.checked} cross-machine children start before their parent${v.endAfterParent ? `, ${v.endAfterParent} servers end after their client` : ''}`, fix: 'Fix the clocks (chrony to a shared reference, see docs/CLOCKS.md) and correct stored traces with aiinfra fix-skew.' });
    groups.get('clock/causality|clock').count = v.startBeforeParent + v.endAfterParent;
  }
  // schema versions: missing, and mixed across services
  const versions = [...new Set([...schemas.values()].flatMap(s => [...s]).filter(Boolean))].sort();
  const missing = [...schemas.entries()].filter(([, s]) => s.has(null)).map(([k]) => k);
  if (missing.length) add('schema/missing', 'schema', { message: `no schemaUrl from ${missing.join(', ')}`, fix: 'Upgrade the SDKs or instrumentations; recent ones set schemaUrl.' });
  if (versions.length > 1) add('schema/mixed', 'schema', { message: `semantic conventions ${versions.join(', ')} across ${[...schemas.entries()].filter(([, s]) => [...s].some(Boolean)).map(([k, s]) => `${k} ${[...s].filter(Boolean).join('/')}`).join(', ')}`, fix: 'Align instrumentation versions, or add a schema transform in the collector, before comparing sites.' });
  const findings = [...groups.values()];
  const order = { error: 0, warning: 1, note: 2 };
  findings.sort((x, y) => order[x.level] - order[y.level] || x.rule.localeCompare(y.rule) || String(x.service || '').localeCompare(String(y.service || '')));
  const n = lvl => findings.filter(f => f.level === lvl).length;
  return { kind: 'aiinfra.hybrid.lint', version: 1, spans, genaiSpans: genai, traces: traces.size, services: [...services].sort(), schemaVersions: versions,
    clock: v, counts: { error: n('error'), warning: n('warning'), note: n('note') }, findings };
}

export const lintText = (text, rules) => lint(readRequests(text), rules);
