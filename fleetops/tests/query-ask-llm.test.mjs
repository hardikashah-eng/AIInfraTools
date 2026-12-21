// The model fallback for Ask (src/query/llm.mjs): against a local mock of an OpenAI-compatible endpoint, never the
// network. What reaches the model is only the question and the catalog; its query is checked and run on the same
// engine; an invalid one gets one retry; the key never leaves the environment variable; scoped tokens stay scoped;
// with nothing configured, Ask is exactly what it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DataStore } from '../src/store.mjs';
import { loadExample } from '../src/query/example.mjs';
import { scopedStore } from '../src/query/scoped-store.mjs';
import { ask } from '../src/query/ask.mjs';
import { resultSentences } from '../src/query/answer.mjs';
import { llmConfig, capability, askWithModel, modelCatalog, messagesFor, replyObject, treeOf, chat, LlmError, LIMITS } from '../src/query/llm.mjs';
import { uiServer } from '../src/query/api.mjs';
import { answer } from '../src/query/handle.mjs';
import * as G from '../src/ingest.mjs';
import * as Sec from '../src/security.mjs';
import { QUERY_HTML } from '../src/query/page.mjs';
import { runArgv } from '../../mcp/catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools/fleetops.mjs');
const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const store = new DataStore(tmp('fq-llm-'));
loadExample(store);
const KEY = 'sk-test-SECRET-0123456789';
const ENV = { FQ_LLM_KEY: KEY };
const CHAT = { owners: ['team-chat'] };
const NOT_UNDERSTOOD = 'how many log records does each node have';
const GOOD = 'FROM log | SINCE 30d | SUMMARIZE n = count() BY node | SORT n DESC';
// values from the example fleet's records: none may appear in what is sent to the model
const RECORD_VALUES = ['sd-gpu-01', 'neo-gpu-01', 'chat-a', 'chat-neo', 'team-chat', 'GPU-neo01-0', 'XID 79', 'chat-70b'];

// a mock chat-completions server: each request takes the next scripted reply ({ status, body | content, delay, headers })
async function mock(script) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const parts = [];
    req.on('data', d => parts.push(d));
    req.on('end', () => {
      const body = Buffer.concat(parts).toString('utf8');
      seen.push({ url: req.url, method: req.method, auth: req.headers.authorization, body, json: JSON.parse(body) });
      const s = script.length > 1 ? script.shift() : script[0];
      const go = () => {
        if (res.destroyed) return;
        const text = s.body !== undefined ? s.body : JSON.stringify({ choices: [{ message: { role: 'assistant', content: s.content } }] });
        res.writeHead(s.status || 200, Object.assign({ 'content-type': 'application/json' }, s.headers || {}));
        res.end(text);
      };
      if (s.delay) setTimeout(go, s.delay); else go();
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}/v1`;
  return { base, seen, close: () => new Promise(r => { srv.closeAllConnections(); srv.close(r); }) };
}
const cfgFor = (base, extra = {}, o = {}) => Object.assign({}, llmConfig(Object.assign({ 'llm-endpoint': base, 'llm-model': 'test-model', 'llm-key-env': 'FQ_LLM_KEY' }, o)), extra);
const reply = q => ({ content: JSON.stringify({ query: q }) });

test('config: off unless asked; https or http on this machine; the key is a variable name', () => {
  assert.equal(llmConfig({}), null);
  assert.equal(llmConfig({}, { env: { FLEETOPS_LLM_ENDPOINT: 'https://x/v1', FLEETOPS_LLM_MODEL: 'm' } }), null, 'query ask never reads the environment');
  const c = llmConfig({}, { env: { FLEETOPS_LLM_ENDPOINT: 'https://llm.example.com/v1/', FLEETOPS_LLM_MODEL: 'gpt', FLEETOPS_LLM_KEY_ENV: 'K', FLEETOPS_LLM_MODE: 'always' }, useEnv: true });
  assert.deepEqual({ chatUrl: c.chatUrl, model: c.model, keyEnv: c.keyEnv, mode: c.mode }, { chatUrl: 'https://llm.example.com/v1/chat/completions', model: 'gpt', keyEnv: 'K', mode: 'always' });
  assert.equal(llmConfig({ 'llm-endpoint': 'https://gw/v1/chat/completions', 'llm-model': 'm' }).chatUrl, 'https://gw/v1/chat/completions');
  assert.equal(llmConfig({ 'llm-endpoint': 'http://localhost:8000/v1', 'llm-model': 'm' }).mode, 'fallback');
  for (const h of ['127.0.0.1', '[::1]']) assert.ok(llmConfig({ 'llm-endpoint': `http://${h}:8000/v1`, 'llm-model': 'm' }));
  const bad = [[{ 'llm-endpoint': 'http://llm.example.com/v1', 'llm-model': 'm' }, /https, or http on this machine/],
    [{ 'llm-endpoint': 'https://u:p@x/v1', 'llm-model': 'm' }, /must not carry credentials/],
    [{ 'llm-endpoint': 'https://x/v1?k=1', 'llm-model': 'm' }, /without a query/],
    [{ 'llm-endpoint': 'ftp://x', 'llm-model': 'm' }, /https/], [{ 'llm-endpoint': 'not a url', 'llm-model': 'm' }, /not a URL/],
    [{ 'llm-model': 'm' }, /needs --llm-endpoint/], [{ 'llm-endpoint': 'https://x' }, /needs --llm-model/],
    [{ 'llm-endpoint': 'https://x', 'llm-model': 'm', llm: 'sometimes' }, /fallback or always/], [{ llm: true }, /--llm takes/],
    [{ 'llm-endpoint': true }, /needs a value/],
    [{ 'llm-endpoint': 'https://x', 'llm-model': 'm', 'llm-key-env': 'sk-abc.def' }, /NAME of an environment variable/]];
  for (const [o, re] of bad) assert.throws(() => llmConfig(o), e => e instanceof LlmError && re.test(e.message), JSON.stringify(o));
  assert.deepEqual(capability(c), { enabled: true, mode: 'always' });
  assert.deepEqual(capability(null), { enabled: false });
  assert.equal(JSON.stringify(capability(c)).includes('llm.example.com'), false);
});

test('what the model gets: the question and the catalog, never a record value', () => {
  const m = messagesFor(store, NOT_UNDERSTOOD), sent = JSON.stringify(m);
  assert.equal(m.length, 2);
  const u = JSON.parse(m[1].content);
  assert.deepEqual(Object.keys(u), ['question', 'catalog']);
  assert.equal(u.question, NOT_UNDERSTOOD);
  for (const v of RECORD_VALUES) assert.equal(sent.includes(v), false, v);
  const log = u.catalog.datasets.find(d => d.name === 'log');
  assert.equal(log.records, 8); assert.ok(log.fields.some(f => f.name === 'node' && f.key));
  assert.ok(u.catalog.absent.length >= 0); assert.ok(u.catalog.relations.some(r => r.name === 'holder'));
  // a scoped caller's catalog counts only its own records
  const chat = modelCatalog(scopedStore(store, CHAT));
  assert.equal(chat.datasets.find(d => d.name === 'placement').records, 3);
  assert.equal(chat.datasets.find(d => d.name === 'log'), undefined, 'infra records are not in a team\'s catalog');
});

test('replies: bare, fenced, a tree, cannot; anything else is an error', () => {
  assert.equal(treeOf(replyObject(JSON.stringify({ query: GOOD }))).tree.from, 'log');
  assert.equal(treeOf(replyObject('Sure!\n```json\n{"query": "FROM device | SINCE 1h | LIMIT 5"}\n```')).tree.from, 'device');
  assert.equal(treeOf(replyObject('{"tree": {"from": "device", "stages": [{"since": "1h"}]}}')).tree.from, 'device');
  assert.equal(treeOf(replyObject('{"from": "device", "stages": [{"limit": 3}]}')).tree.from, 'device');
  assert.equal(treeOf(replyObject('{"query": {"from": "log", "stages": []}}')).tree.from, 'log');
  assert.deepEqual(treeOf({ cannot: 'no such data' }), { cannot: 'no such data' });
  for (const [t, re] of [['no json here', /not a JSON object/], ['{"query": }', /not valid JSON/], ['[1]', /not a JSON object/], ['{"answer": 3}', /no "query"/],
    ['{"tree": {"from": "log", "stages": [{"bogus": 1}]}}', /./]])
    assert.throws(() => treeOf(replyObject(t)), re, t);
});

test('fallback: the patterns first, the model only for what they do not understand', async () => {
  const m = await mock([reply(GOOD)]);
  try {
    const cfg = cfgFor(m.base);
    const rules = await askWithModel(store, 'What is the TTFT in EU?', {}, cfg, { env: ENV });
    assert.equal(m.seen.length, 0, 'understood: no model call');
    assert.equal(rules.generatedBy, 'rules'); assert.equal(rules.intent, 'value');
    const a = await askWithModel(store, NOT_UNDERSTOOD, {}, cfg, { env: ENV });
    assert.equal(m.seen.length, 1);
    const sent = m.seen[0];
    assert.equal(sent.url, '/v1/chat/completions'); assert.equal(sent.method, 'POST'); assert.equal(sent.auth, `Bearer ${KEY}`);
    assert.equal(sent.json.model, 'test-model'); assert.deepEqual(sent.json.response_format, { type: 'json_object' });
    for (const v of RECORD_VALUES) assert.equal(sent.body.includes(v), false, v);
    assert.equal(a.generatedBy, 'llm'); assert.deepEqual(a.model, { name: 'test-model' });
    assert.equal(a.runs.length, 1); assert.equal(a.runs[0].purpose, 'model');
    assert.equal(a.query, 'FROM log\n| SINCE 30d\n| SUMMARIZE n = count() BY node\n| SORT n DESC');
    assert.deepEqual(a.runs[0].result.rows.map(r => r.node).slice(0, 2).length, 2);
    assert.match(a.interpretation.join(' '), /no records were sent/); assert.match(a.interpretation.join(' '), /check it/);
    assert.match(a.notes[0], /built-in patterns did not understand/);
    assert.deepEqual(a.answer, resultSentences(a.runs[0].result));
    assert.match(a.answer[0], /The query returned \d+ rows \(one row per node\) from 8 log record\(s\)/);
    assert.equal(JSON.stringify(a).includes(KEY), false);
  } finally { await m.close(); }
});

test('always: the model writes every query; fenced replies are fine', async () => {
  const m = await mock([{ content: 'Here it is:\n```json\n{"query": "FROM serving | SINCE 1d | SUMMARIZE worst = max(ttftP99) BY pool"}\n```' }]);
  try {
    const a = await askWithModel(store, 'What is the TTFT in EU?', {}, cfgFor(m.base, {}, { llm: 'always' }), { env: ENV });
    assert.equal(m.seen.length, 1); assert.equal(a.generatedBy, 'llm'); assert.deepEqual(a.notes, []);
    assert.match(a.answer[1], /worst \d/);
    await assert.rejects(askWithModel(store, '  ', {}, cfgFor(m.base, {}, { llm: 'always' }), { env: ENV }), /needs a question/);
    await assert.rejects(askWithModel(store, 'x'.repeat(LIMITS.maxQuestion + 1), {}, cfgFor(m.base, {}, { llm: 'always' }), { env: ENV }), /at most 500/);
    assert.equal(m.seen.length, 1);
  } finally { await m.close(); }
});

test('an invalid query gets one retry with the error; twice invalid is not answered and nothing runs', async () => {
  const m = await mock([reply('FROM nowhere | SINCE 1h'), reply(GOOD)]);
  try {
    const a = await askWithModel(store, NOT_UNDERSTOOD, {}, cfgFor(m.base), { env: ENV });
    assert.equal(m.seen.length, 2); assert.equal(a.generatedBy, 'llm');
    const retry = m.seen[1].json.messages;
    assert.equal(retry.length, 4); assert.equal(retry[2].role, 'assistant'); assert.match(retry[3].content, /That query is not valid: .*nowhere/);
  } finally { await m.close(); }
  const twice = await mock([reply('FROM nowhere'), reply('FROM log | SINCE 1h | SUMMARIZE x = p99(nope(1))')]);
  try {
    const a = await askWithModel(store, NOT_UNDERSTOOD, {}, cfgFor(twice.base), { env: ENV });
    assert.equal(twice.seen.length, 2);
    assert.equal(a.generatedBy, 'rules', 'fallback: back to what the patterns said');
    assert.equal(a.intent, 'none'); assert.ok(a.suggestions);
    assert.match(a.notes.at(-1), /The model fallback could not answer: its query was not valid twice/);
    assert.match(a.model.error, /not valid twice/);
    const al = await askWithModel(store, NOT_UNDERSTOOD, {}, cfgFor(twice.base, {}, { llm: 'always' }), { env: ENV });
    assert.equal(al.unsupported, true); assert.deepEqual(al.runs, []); assert.equal(al.query, null);
    assert.match(al.answer[0], /could not answer/);
  } finally { await twice.close(); }
  // a query that parses but the engine refuses (a percentile of a percentile) is invalid too
  const refused = await mock([reply('FROM serving | SINCE 1d | SUMMARIZE x = p99(ttftP99)'), reply(GOOD)]);
  try {
    const a = await askWithModel(store, NOT_UNDERSTOOD, {}, cfgFor(refused.base), { env: ENV });
    assert.equal(refused.seen.length, 2); assert.equal(a.generatedBy, 'llm');
    assert.match(refused.seen[1].json.messages[3].content, /percentile/);
  } finally { await refused.close(); }
});

test('the model says it cannot; endpoint errors, redirects, timeouts and huge replies give up cleanly, without the key', async () => {
  const cases = [
    [[{ content: '{"cannot": "no cost data in this catalog"}' }], /cannot answer it \(no cost data/],
    [[{ status: 500, body: `{"error": "boom ${KEY}"}` }], /answered HTTP 500/],
    [[{ status: 302, body: '', headers: { location: 'https://evil.example/' } }], /redirected \(HTTP 302\)/],
    [[{ body: 'not json' }], /did not answer with JSON/],
    [[{ body: '{"choices": []}' }], /without a message/],
    [[{ body: 'x'.repeat(LIMITS.maxResponseBytes + 10) }], /larger than/],
    [[{ delay: 400, content: JSON.stringify({ query: GOOD }) }], /did not answer within/],
  ];
  for (const [script, re] of cases) {
    const m = await mock(script);
    try {
      const a = await askWithModel(store, NOT_UNDERSTOOD, {}, cfgFor(m.base, { timeoutMs: 150 }, { llm: 'always' }), { env: ENV });
      assert.equal(a.unsupported, true, String(re)); assert.match(a.model.error, re);
      assert.equal(JSON.stringify(a).includes(KEY), false, String(re));
    } finally { await m.close(); }
  }
  // unreachable, and no key in the environment
  const gone = await askWithModel(store, NOT_UNDERSTOOD, {}, cfgFor('http://127.0.0.1:9/v1', {}, { llm: 'always' }), { env: ENV });
  assert.match(gone.model.error, /could not reach the model endpoint/);
  const nokey = await askWithModel(store, NOT_UNDERSTOOD, {}, cfgFor('http://127.0.0.1:9/v1', {}, { llm: 'always' }), { env: {} });
  assert.match(nokey.model.error, /FQ_LLM_KEY \(the model key\) is not set/);
  // no key variable: no Authorization header (a local vLLM without --api-key)
  const m = await mock([reply(GOOD)]);
  try {
    const c = Object.assign({}, llmConfig({ 'llm-endpoint': m.base, 'llm-model': 'local' }));
    const a = await askWithModel(store, NOT_UNDERSTOOD, {}, c, { env: ENV });
    assert.equal(a.generatedBy, 'llm'); assert.equal(m.seen[0].auth, undefined);
  } finally { await m.close(); }
  // a non-LlmError from fetch itself propagates as a code, never a message with the URL's secrets
  await assert.rejects(chat(cfgFor('http://127.0.0.1:9/v1'), [], { env: ENV, fetchImpl: () => { throw Object.assign(new Error('x'), { code: 'EBOOM' }); } }), /could not reach the model endpoint \(EBOOM\)/);
});

test('a server without JSON mode: the same request without response_format, not counted as the retry', async () => {
  const m = await mock([{ status: 400, body: '{"error": "response_format is not supported"}' }, reply('FROM nowhere'), reply(GOOD)]);
  try {
    const a = await askWithModel(store, NOT_UNDERSTOOD, {}, cfgFor(m.base), { env: ENV });
    assert.equal(a.generatedBy, 'llm'); assert.equal(m.seen.length, 3);
    assert.ok(m.seen[0].json.response_format); assert.equal(m.seen[1].json.response_format, undefined); assert.equal(m.seen[2].json.response_format, undefined);
  } finally { await m.close(); }
});

test('scoped views: a team\'s model-written query sees only the team\'s records', async () => {
  const m = await mock([reply('FROM placement | SINCE 30d | SUMMARIZE n = count() BY owner')]);
  try {
    const a = await askWithModel(scopedStore(store, CHAT), 'which owners run the most placements', {}, cfgFor(m.base), { env: ENV });
    assert.deepEqual(a.runs[0].result.rows, [{ owner: 'team-chat', n: 3 }]);
    const sent = JSON.parse(m.seen[0].json.messages[1].content).catalog;
    assert.equal(sent.datasets.find(d => d.name === 'placement').records, 3, 'the team\'s own coverage, not the fleet\'s');
  } finally { await m.close(); }
});

test('nothing configured: the route, the CLI and the page are what they were', () => {
  const g = answer(store, 'GET', '/api/fleet-query/ask', '');
  assert.equal(JSON.parse(g.body).model, undefined);
  const p = answer(store, 'POST', '/api/fleet-query/ask', JSON.stringify({ question: NOT_UNDERSTOOD }));
  const a = JSON.parse(p.body);
  assert.deepEqual(a, JSON.parse(JSON.stringify(ask(store, NOT_UNDERSTOOD))));
  assert.equal(a.generatedBy, undefined);
  assert.match(QUERY_HTML, /id="ask-model" class="hint" hidden/);
  assert.match(QUERY_HTML, /Model-written query/);
});

async function withServer(make, fn) {
  const srv = make();
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try { await fn(`http://127.0.0.1:${srv.address().port}`); } finally { await new Promise(r => { srv.closeAllConnections(); srv.close(r); }); }
}

test('over HTTP: the capability flag, model-written answers, scoped tokens, roles; the key never reaches the page', async () => {
  const f = path.join(tmp('fq-llm-tok-'), 'tokens.jsonl');
  const all = Sec.addToken(f, { name: 'all', roles: ['read'], tenant: '*' }).token, chatT = Sec.addToken(f, { name: 'chat', roles: ['read'], tenant: CHAT }).token;
  const ing = Sec.addToken(f, { name: 'ing', roles: ['ingest'], tenant: '*' }).token;
  const tokens = Sec.loadTokens(f), audited = [];
  const m = await mock([reply(GOOD), reply('FROM placement | SINCE 30d | SUMMARIZE n = count() BY owner')]);
  process.env.FQ_LLM_KEY = KEY;
  try {
    const llm = cfgFor(m.base);
    const hdr = t => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
    for (const make of [() => uiServer(store, { tokens, llm, audit: e => audited.push(e) }), () => G.server(new G.Pipeline(store, { batch: 1e6 }), { tokens, llm })]) {
      await withServer(make, async base => {
        const cap = await (await fetch(base + '/api/fleet-query/ask', { headers: hdr(all) })).json();
        assert.deepEqual(cap.model, { enabled: true, mode: 'fallback' }); assert.ok(cap.examples.length);
        const capText = JSON.stringify(cap);
        assert.equal(capText.includes('127.0.0.1') || capText.includes('test-model') || capText.includes(KEY), false);
        assert.equal((await fetch(base + '/api/fleet-query/ask', { headers: hdr(ing) })).status, 403);
        assert.equal((await fetch(base + '/api/fleet-query/ask', { method: 'PUT', headers: hdr(all) })).status, 405);
        assert.equal((await fetch(base + '/api/fleet-query/ask', { method: 'POST', headers: hdr(all), body: '{bad' })).status, 400);
        assert.equal((await fetch(base + '/api/fleet-query/ask', { method: 'POST', headers: hdr(all), body: '[]' })).status, 400);
        assert.equal((await fetch(base + '/api/fleet-query/ask', { method: 'POST', headers: hdr(all), body: '{}' })).status, 400);
        assert.equal((await fetch(base + '/api/fleet-query/ask', { method: 'POST', headers: hdr(all), body: JSON.stringify({ question: NOT_UNDERSTOOD, scope: { bogus: 1 } }) })).status, 400);
        const rules = await (await fetch(base + '/api/fleet-query/ask', { method: 'POST', headers: hdr(all), body: JSON.stringify({ question: 'What is the TTFT in EU?' }) })).json();
        assert.equal(rules.generatedBy, 'rules');
        const res = await fetch(base + '/api/fleet-query/ask', { method: 'POST', headers: hdr(all), body: JSON.stringify({ question: NOT_UNDERSTOOD }) });
        const text = await res.text(), a = JSON.parse(text);
        assert.equal(res.status, 200); assert.equal(a.generatedBy, 'llm'); assert.equal(text.includes(KEY), false);
        const team = await (await fetch(base + '/api/fleet-query/ask', { method: 'POST', headers: hdr(chatT), body: JSON.stringify({ question: 'which owners run the most placements' }) })).json();
        assert.deepEqual(team.runs[0].result.rows, [{ owner: 'team-chat', n: 3 }]);
        // other query routes are unchanged
        assert.equal((await fetch(base + '/api/fleet-query', { method: 'POST', headers: hdr(all), body: JSON.stringify({ query: GOOD }) })).status, 200);
      });
      m.seen.length = 0; m.seen.splice(0);
    }
    assert.ok(audited.some(e => e.path === '/api/fleet-query/ask' && e.status === 200 && e.records > 0));
    assert.equal(JSON.stringify(audited).includes(KEY), false);
  } finally { delete process.env.FQ_LLM_KEY; await m.close(); }
});

test('the CLI: flags only; text and --json; MCP\'s run_command refuses --llm flags', async () => {
  const m = await mock([reply(GOOD)]);
  try {
    const out = await new Promise(resolve => {
      const p = spawn(process.execPath, [CLI, 'query', 'ask', NOT_UNDERSTOOD, '--store', store.dir, '--llm-endpoint', m.base, '--llm-model', 'test-model', '--llm-key-env', 'FQ_LLM_KEY'],
        { env: Object.assign({}, process.env, ENV) });
      let s = '', e = ''; p.stdout.on('data', d => { s += d; }); p.stderr.on('data', d => { e += d; }); p.on('close', code => resolve({ code, s, e }));
    });
    assert.equal(out.code, 0, out.e);
    assert.match(out.s, /model-written query, by test-model: check it/); assert.match(out.s, /The query returned/);
    assert.equal(out.s.includes(KEY) || out.e.includes(KEY), false);
    const j = await new Promise(resolve => {
      const p = spawn(process.execPath, [CLI, 'query', 'ask', NOT_UNDERSTOOD, '--store', store.dir, '--json'], { env: Object.assign({}, process.env, { FLEETOPS_LLM_ENDPOINT: m.base, FLEETOPS_LLM_MODEL: 'x' }) });
      let s = ''; p.stdout.on('data', d => { s += d; }); p.on('close', () => resolve(JSON.parse(s)));
    });
    assert.equal(j.ask.generatedBy, undefined, 'the environment does not turn it on for query ask');
    assert.equal(m.seen.length, 1);
    const bad = await new Promise(resolve => {
      const p = spawn(process.execPath, [CLI, 'query', 'ask', 'x', '--store', store.dir, '--llm-endpoint', 'http://example.com/v1', '--llm-model', 'm']);
      let e = ''; p.stderr.on('data', d => { e += d; }); p.on('close', code => resolve({ code, e }));
    });
    assert.notEqual(bad.code, 0); assert.match(bad.e, /https, or http on this machine/);
  } finally { await m.close(); }
  for (const f of ['--llm-endpoint=https://x', '--llm', '--llm-model', '--llm-key-env=K']) assert.throws(() => runArgv('fleetops query saved', [f]), /refused/, f);
});

test('the egress allowlist covers the model: --on-prem or FLEETOPS_EGRESS_ALLOW refuses an outside endpoint', async () => {
  const o = h => ({ 'llm-endpoint': h, 'llm-model': 'm' });
  const refused = e => e instanceof LlmError && /not on the egress allowlist/.test(e.message);
  assert.throws(() => llmConfig(o('https://api.openai.com/v1'), { env: { FLEETOPS_EGRESS_ALLOW: '' } }), refused, '--on-prem: nothing but this machine');
  assert.throws(() => llmConfig(o('https://api.openai.com/v1'), { env: { FLEETOPS_EGRESS_ALLOW: '*.svc.cluster.local' } }), refused, 'the chart\'s default');
  assert.ok(llmConfig(o('https://vllm.models.svc.cluster.local/v1'), { env: { FLEETOPS_EGRESS_ALLOW: '*.svc.cluster.local' } }), 'a model inside the list');
  for (const h of ['http://localhost:8000/v1', 'http://127.0.0.1:8000/v1', 'http://[::1]:8000/v1']) assert.ok(llmConfig(o(h), { env: { FLEETOPS_EGRESS_ALLOW: '' } }), h);
  assert.ok(llmConfig(o('https://api.openai.com/v1'), { env: {} }), 'no allowlist set: as before');
  // the CLI's --on-prem reaches the check before anything is sent (the refusal comes before any connection)
  const out = await new Promise(resolve => {
    const p = spawn(process.execPath, [CLI, 'query', 'ask', NOT_UNDERSTOOD, '--store', store.dir, '--llm-endpoint', 'https://llm.example.com/v1', '--llm-model', 'm', '--on-prem'],
      { env: Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FLEETOPS_EGRESS_ALLOW')) });
    let e = ''; p.stderr.on('data', d => { e += d; }); p.on('close', code => resolve({ code, e }));
  });
  assert.notEqual(out.code, 0); assert.match(out.e, /llm\.example\.com is not on the egress allowlist/);
});
