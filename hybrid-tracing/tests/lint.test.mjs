import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RULES, lint, lintText, mask, scan, SECRETS, PII } from '../src/lint.mjs';

const cli = fileURLToPath(new URL('../tools/hybrid.mjs', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, 'lint', ...args], { encoding: 'utf8' });
const EX = fileURLToPath(new URL('../examples/lint-trace.json', import.meta.url));
const s = v => ({ stringValue: v });
const A = o => Object.entries(o).map(([key, value]) => ({ key, value: typeof value === 'object' ? value : typeof value === 'number' ? { intValue: String(value) } : typeof value === 'boolean' ? { boolValue: value } : s(value) }));
const span = (o = {}) => Object.assign({ traceId: 't1', spanId: 's' + Math.random().toString(16).slice(2, 8), startTimeUnixNano: '1000', endTimeUnixNano: '2000', name: 'x' }, o);
const req = (resource, spans, schemaUrl) => ({ resourceSpans: [{ resource: { attributes: A(resource) }, scopeSpans: [Object.assign({ spans }, schemaUrl ? { schemaUrl } : {})] }] });
const rules = r => r.findings.map(f => f.rule).sort();
const SITE = { 'service.name': 'svc', site: 'dc1' };
const V = 'https://opentelemetry.io/schemas/1.37.0';

test('masking and scanning: every kind found once, values never echoed', () => {
  assert.equal(mask('jane.doe@example.com'), 'ja… (20 chars)');
  assert.deepEqual(scan('a jane@example.com b 4111-1111-1111-1111 c', PII).map(h => h.what), ['email address', 'payment card number']);
  assert.deepEqual(scan('order 4111111111111112 and 1234567890123', PII), [], 'numbers that fail the Luhn check are not cards');
  assert.deepEqual(scan('ssn 123-45-6789', PII).map(h => h.what), ['US social security number']);
  assert.deepEqual(scan('ssn 000-45-6789', PII), []);
  assert.deepEqual(scan('call +1 415 555 0100', PII).map(h => h.what), ['phone number']);
  assert.deepEqual(scan('version 1.2.3 and 10.1.2.80', PII), []);
  assert.deepEqual(scan(null, PII), []);
  assert.deepEqual(scan({ nested: 'x@y.io' }, PII).map(h => h.what), ['email address']);
  const secrets = ['-----BEGIN RSA PRIVATE KEY-----', 'AKIAIOSFODNN7EXAMPLE', 'ghp_' + 'a'.repeat(36), 'xoxb-1234567890-abc', 'sk-' + 'x'.repeat(24), 'eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl', 'Bearer ' + 'y'.repeat(24), 'https://h/x?token=abcdefgh123'];
  assert.deepEqual(secrets.map(v => scan(v, SECRETS)[0].what), SECRETS.map(([w]) => w));
  for (const [, [lvl]] of Object.entries(RULES)) assert.ok(['error', 'warning', 'note'].includes(lvl));
});

test('resources: service name, the SDK default, a site', () => {
  const r = lint([req({}, []), req({ 'service.name': 'unknown_service:node' }, []), req(SITE, []), req({ 'service.name': 'x', 'cloud.region': 'eu' }, [])]);
  assert.deepEqual(rules(r), ['resource/no-service-name', 'resource/no-site', 'resource/no-site', 'resource/unknown-service', 'schema/missing']);
  assert.deepEqual(r.services, ['(no service.name)', 'svc', 'unknown_service:node', 'x']);
  assert.equal(lint([req({ 'service.name': 'x', zone: 'z' }, [], V)], { site_keys: ['zone'] }).findings.length, 0);
  assert.deepEqual(lint([]).findings, []);
  assert.deepEqual(lint(undefined).counts, { error: 0, warning: 0, note: 0 });
});

test('GenAI client spans: required, recommended and deprecated attributes; engine server spans are not held to them', () => {
  const good = span({ name: 'chat m', attributes: A({ 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'openai', 'gen_ai.request.model': 'm', 'gen_ai.usage.input_tokens': 1, 'gen_ai.usage.output_tokens': 2 }) });
  assert.deepEqual(lint([req(SITE, [good], V)]).findings, []);
  const bare = span({ name: 'chat m', kind: 'SPAN_KIND_CLIENT', attributes: A({ 'gen_ai.request.temperature': { doubleValue: 0.2 } }) });
  assert.deepEqual(rules(lint([req(SITE, [bare], V)])), ['genai/missing-model', 'genai/missing-operation', 'genai/missing-provider', 'genai/missing-usage']);
  const old = span({ kind: 3, attributes: A({ 'gen_ai.operation.name': 'text_completion', 'gen_ai.system': 'openai', 'gen_ai.usage.prompt_tokens': 3, 'gen_ai.usage.completion_tokens': 4 }) });
  assert.deepEqual(rules(lint([req(SITE, [old], V)])), ['genai/deprecated-attribute', 'genai/deprecated-attribute', 'genai/deprecated-attribute', 'genai/missing-model']);
  const cw = span({ name: 'chat m', attributes: A({ 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'anthropic', 'gen_ai.request.model': 'm', 'gen_ai.usage.input_tokens': 1, 'gen_ai.usage.cache_creation.input_tokens': 5 }) });
  const cwf = lint([req(SITE, [cw], V)]).findings;
  assert.deepEqual(cwf.map(f => [f.rule, f.attribute]), [['genai/deprecated-attribute', 'gen_ai.usage.cache_creation.input_tokens']]);
  assert.match(cwf[0].fix, /Use gen_ai\.usage\.cache_write\.input_tokens/);
  const cwNew = span({ name: 'chat m', attributes: A({ 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'anthropic', 'gen_ai.request.model': 'm', 'gen_ai.usage.input_tokens': 1, 'gen_ai.usage.cache_write.input_tokens': 5 }) });
  assert.deepEqual(lint([req(SITE, [cwNew], V)]).findings, []);
  const failed = span({ status: { code: 2 }, attributes: A({ 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'x', 'gen_ai.request.model': 'm' }) });
  assert.deepEqual(rules(lint([req(SITE, [failed], V)])), ['genai/error-without-type']);
  const typed = span({ status: { code: 'STATUS_CODE_ERROR' }, attributes: A({ 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'x', 'gen_ai.request.model': 'm', 'error.type': 'timeout' }) });
  assert.deepEqual(lint([req(SITE, [typed], V)]).findings, []);
  const embed = span({ attributes: A({ 'gen_ai.operation.name': 'embeddings', 'gen_ai.provider.name': 'x' }) });
  assert.deepEqual(lint([req(SITE, [embed], V)]).findings, [], 'model and usage are only asked of inference operations');
  const engine = span({ kind: 'SPAN_KIND_SERVER', name: 'llm_request', attributes: A({ 'gen_ai.request.model': 'm', 'gen_ai.usage.prompt_tokens': 1 }) });
  const er = lint([req(SITE, [engine], V)]);
  assert.deepEqual(rules(er), ['genai/deprecated-attribute']);
  assert.equal(er.genaiSpans, 1);
  assert.equal(lint([req(SITE, [span({ name: 'GET /health' })], V)]).genaiSpans, 0);
});

test('privacy: content capture (attributes, indexed and nested keys, events), PII, secrets, user ids; allow_content, pii and secrets off, ignore_keys', () => {
  const sp = span({ name: 'chat m', attributes: [
    ...A({ 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'x', 'gen_ai.request.model': 'm', 'gen_ai.usage.input_tokens': 1, 'user.id': 'u1', 'gen_ai.prompt.0.content': 'hi', 'gen_ai.output.messages': 'reply to bob@example.org' }),
    { key: 'llm.input_messages', value: { arrayValue: { values: [s('a'), s('b')] } } },
    { key: 'meta', value: { kvlistValue: { values: A({ auth: 'Bearer ' + 'z'.repeat(30) }) } } },
    { key: 'blob', value: { bytesValue: 'AAAA' } },
  ], events: [{ name: 'gen_ai.user.message', attributes: A({ content: 'my ssn is 123-45-6789' }) }, { name: 'exception', attributes: A({ 'exception.message': 'boom' }) }] });
  const r = lint([req(Object.assign({ 'enduser.id': 'e1' }, SITE), [sp], V)]);
  const by = rule => r.findings.filter(f => f.rule === rule);
  assert.deepEqual(by('privacy/content-captured').map(f => f.attribute).sort(), ['event gen_ai.user.message', 'gen_ai.output.messages', 'gen_ai.prompt.*', 'llm.input_messages']);
  assert.deepEqual(by('privacy/pii').map(f => `${f.attribute}:${f.what}`).sort(), ['event gen_ai.user.message: content:US social security number', 'gen_ai.output.messages:email address']);
  assert.deepEqual(by('privacy/secret').map(f => f.attribute), ['meta.auth']);
  assert.deepEqual(by('privacy/user-id').map(f => f.attribute).sort(), ['enduser.id', 'user.id']);
  assert.doesNotMatch(JSON.stringify(r), /bob@example|123-45-6789|zzzzzzzz/);
  const off = lint([req(SITE, [sp], V)], { allow_content: true, pii: false, secrets: false, ignore_keys: ['user.id'] });
  assert.deepEqual(rules(off), []);
});

test('spans: missing times, negative durations, duplicates, orphans; clocks across machines; schema versions', () => {
  const p = span({ spanId: 'p', kind: 'SPAN_KIND_CLIENT', startTimeUnixNano: '1000', endTimeUnixNano: '5000' });
  const c = span({ spanId: 'c', parentSpanId: 'p', kind: 'SPAN_KIND_SERVER', startTimeUnixNano: '900', endTimeUnixNano: '6000' });
  const a = req({ 'service.name': 'a', site: 'x', 'host.name': 'h1' }, [p, span({ spanId: 'n', startTimeUnixNano: '0' }), span({ spanId: 'neg', startTimeUnixNano: '9', endTimeUnixNano: '1' }), span({ spanId: 'bad', startTimeUnixNano: 'zz' })], V);
  const b = req({ 'service.name': 'b', site: 'y', 'host.name': 'h2' }, [c, span({ spanId: 'o', parentSpanId: 'gone' }), span({ spanId: 'p' }), Object.assign({}, c)], 'https://opentelemetry.io/schemas/1.30.0');
  const r = lint([a, b, req({ 'service.name': 'c', site: 'z' }, [span({ traceId: 't9', spanId: 'q' })])]);
  assert.deepEqual(rules(r), ['clock/causality', 'schema/missing', 'schema/mixed', 'span/duplicate-id', 'span/missing-time', 'span/negative-duration', 'span/orphan']);
  const f = rule => r.findings.find(x => x.rule === rule);
  assert.equal(f('span/missing-time').count, 2);
  assert.equal(f('clock/causality').count, 2, 'the child starts early and ends late');
  assert.match(f('clock/causality').message, /1 servers end after their client/);
  assert.equal(f('span/orphan').count, 1);
  assert.deepEqual(r.schemaVersions, ['1.30.0', '1.37.0']);
  assert.equal(r.clock.checked, 1);
  // a resource-level schemaUrl counts; a scope without one does not mix
  const rs = { resourceSpans: [{ schemaUrl: V, resource: { attributes: A(SITE) }, scopeSpans: [{ spans: [] }] }] };
  assert.deepEqual(lint([rs]).findings, []);
  // the old instrumentationLibrarySpans field is read
  const legacy = { resourceSpans: [{ resource: { attributes: A(SITE) }, instrumentationLibrarySpans: [{ spans: [span({ startTimeUnixNano: '5', endTimeUnixNano: '1' })] }] }] };
  assert.ok(rules(lint([legacy])).includes('span/negative-duration'));
  assert.equal(lintText(JSON.stringify(legacy)).spans, 1);
});

test('CLI: text and JSON, --fail and --strict, --rules and --allow-content, help and errors', () => {
  const t = run('--input', EX);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /Trace lint: 5 spans \(4 GenAI\)/);
  assert.match(t.stdout, /Flagged values are masked/);
  assert.doesNotMatch(t.stdout, /jane\.doe|4111 1111|example0not0a0real/);
  const j = JSON.parse(run('--input', EX, '--json').stdout);
  assert.equal(j.kind, 'aiinfra.hybrid.lint');
  assert.deepEqual(j.counts, { error: 8, warning: 9, note: 2 });
  assert.equal(run('--input', EX, '--fail').status, 3);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lint-'));
  const clean = path.join(dir, 'clean.json');
  fs.writeFileSync(clean, JSON.stringify(req({ 'service.name': 'x', site: 'a' }, [span({ name: 'chat m', attributes: A({ 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': 'p', 'gen_ai.request.model': 'm' }) })])));
  const c = run('--input', clean, '--fail');
  assert.equal(c.status, 0, 'notes only');
  assert.match(c.stdout, /no cross-machine parent\/child pairs/);
  const warn = path.join(dir, 'warn.json');
  fs.writeFileSync(warn, JSON.stringify(req({ 'service.name': 'x' }, [])));
  assert.equal(run('--input', warn, '--fail').status, 0);
  assert.equal(run('--input', warn, '--fail', '--strict').status, 3);
  const rulesFile = path.join(dir, 'rules.json');
  fs.writeFileSync(rulesFile, JSON.stringify({ site_keys: ['host.name', 'cloud.region'], pii: false }));
  const rj = JSON.parse(run('--input', EX, '--rules', rulesFile, '--allow-content', '--json').stdout);
  assert.ok(!rj.findings.some(f => f.rule === 'privacy/pii' || f.rule === 'privacy/content-captured' || f.rule === 'resource/no-site'));
  assert.match(run('--help').stdout, /docs\/LINT\.md/);
  const e = run();
  assert.equal(e.status, 1);
  assert.match(e.stderr, /^hybrid lint: --input is required/);
  fs.writeFileSync(path.join(dir, 'empty.json'), '');
  assert.match(run('--input', path.join(dir, 'empty.json')).stdout, /no services/);
});
