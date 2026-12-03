#!/usr/bin/env node
// A stand-in for one site's inference engine: an OpenAI-compatible server that behaves like vLLM where the hybrid lab
// needs it to, with no GPU. It answers chat completions after a short delay, and:
//   - serves at most --rps requests a second (a token bucket; over it, 429), as a replica at its SLO capacity would;
//   - refuses prompts longer than --max-model-len tokens (one token per word, as a rough tokenizer), as vLLM does;
//   - refuses tool_choice "auto" unless --enable-auto-tool-choice, and returns tool calls as tool_calls only with a
//     --tool-call-parser (otherwise as text in the content), as vLLM does;
//   - before serving, downloads --weights-url (throttled by the weights server) and waits --init-s, with /health 503
//     until then, as a cold start does;
//   - reports vllm:cache_config_info, vllm:num_requests_running and request counters on /metrics;
//   - appends one JSON line per request to --log: { t, site, model, status }.
import fs from 'node:fs';
import http from 'node:http';

const a = {};
for (let i = 2; i < process.argv.length; i++) {
  const k = process.argv[i].replace(/^--/, ''), v = process.argv[i + 1];
  if (v === undefined || v.startsWith('--')) a[k] = true; else { a[k] = v; i++; }
}
const port = +a.port, site = a.site || 'site', model = a.model || 'model', rps = a.rps ? +a.rps : Infinity, maxLen = a['max-model-len'] ? +a['max-model-len'] : Infinity;
const parser = a['tool-call-parser'] || null, autoTool = !!a['enable-auto-tool-choice'], delayMs = a['delay-ms'] ? +a['delay-ms'] : 20;
const log = a.log ? fs.openSync(a.log, 'a') : null;
let ready = !a['weights-url'] && !a['init-s'], running = 0, served = 0, refused = 0, tokens = Number.isFinite(rps) ? rps : 0, last = Date.now();

const note = (status, extra = {}) => { if (log) fs.writeSync(log, JSON.stringify(Object.assign({ t: Date.now() / 1000, site, model, status }, extra)) + '\n'); };
const send = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const err = (res, code, message) => { refused++; note(code); send(res, code, { error: { message, type: code === 429 ? 'rate_limit_error' : 'BadRequestError', code } }); };
const take = () => {
  if (!Number.isFinite(rps)) return true;
  const now = Date.now(); tokens = Math.min(rps, tokens + (now - last) / 1000 * rps); last = now;
  if (tokens >= 1) { tokens -= 1; return true; }
  return false;
};

async function start() {
  if (a['weights-url']) {
    const r = await fetch(a['weights-url']);
    const reader = r.body.getReader();
    for (;;) { const { done } = await reader.read(); if (done) break; }
  }
  if (a['init-s']) await new Promise(r => setTimeout(r, +a['init-s'] * 1000));
  ready = true;
}

const metrics = () => [
  '# TYPE vllm:cache_config_info gauge',
  `vllm:cache_config_info{block_size="16",cache_dtype="${a['kv-cache-dtype'] || 'auto'}",enable_prefix_caching="${a['no-enable-prefix-caching'] ? 'False' : 'True'}",engine="0",gpu_memory_utilization="${a['gpu-memory-utilization'] || '0.9'}",model_name="${model}",num_gpu_blocks="20000"} 1.0`,
  '# TYPE vllm:num_requests_running gauge', `vllm:num_requests_running{engine="0",model_name="${model}"} ${running}`,
  '# TYPE vllm:request_success_total counter', `vllm:request_success_total{engine="0",finished_reason="stop",model_name="${model}"} ${served}`,
  '# TYPE lab_requests_refused_total counter', `lab_requests_refused_total{site="${site}"} ${refused}`,
  '',
].join('\n');

http.createServer((req, res) => {
  let body = '';
  req.on('data', d => { body += d; });
  req.on('end', async () => {
    if (req.url === '/health') return send(res, ready ? 200 : 503, {});
    if (req.url === '/metrics') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(metrics()); }
    if (req.url === '/v1/models') return send(res, 200, { object: 'list', data: [{ id: model, object: 'model', max_model_len: Number.isFinite(maxLen) ? maxLen : null }] });
    if (req.url !== '/v1/chat/completions' || req.method !== 'POST') return send(res, 404, { error: { message: 'not found' } });
    if (!ready) return err(res, 503, 'engine is starting');
    let q;
    try { q = JSON.parse(body || '{}'); } catch { return err(res, 400, 'bad JSON'); }
    const words = (q.messages || []).map(m => String(m.content || '')).join(' ').split(/\s+/).filter(Boolean).length;
    if (words > maxLen) return err(res, 400, `This model's maximum context length is ${maxLen} tokens. However, you requested ${words} tokens.`);
    const wantsTool = Array.isArray(q.tools) && q.tools.length && q.tool_choice !== 'none';
    if (wantsTool && (q.tool_choice === 'auto' || q.tool_choice === undefined) && !(autoTool && parser)) return err(res, 400, '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set');
    if (!take()) return err(res, 429, 'over capacity');
    running++;
    await new Promise(r => setTimeout(r, delayMs));
    running--; served++; note(200);
    const call = wantsTool ? { id: 'call_1', type: 'function', function: { name: q.tools[0].function.name, arguments: '{}' } } : null;
    const message = call && parser ? { role: 'assistant', content: null, tool_calls: [call] }
      : { role: 'assistant', content: call ? JSON.stringify({ name: call.function.name, arguments: {} }) : `ok from ${site}` };
    send(res, 200, { id: 'chatcmpl-' + served, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, message, finish_reason: call && parser ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: words, completion_tokens: 3, total_tokens: words + 3 } });
  });
}).listen(port, '127.0.0.1', () => { start().catch(e => { console.error(e.message); process.exit(1); }); });
