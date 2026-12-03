// The lab's stand-ins behave like the engines and stores they replace, so a scenario that passes says something
// about the plan, not about the stand-in. No gateway needed.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-test-'));
const procs = [];
after(() => procs.forEach(p => p.kill()));
const port = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function up(script, args) {
  const p = await port();
  procs.push(spawn(process.execPath, [path.join(HERE, script), '--port', String(p), ...args], { stdio: 'ignore' }));
  return p;
}
async function healthy(p, ms = 20000) {
  const t0 = Date.now();
  for (;;) { try { const r = await fetch(`http://127.0.0.1:${p}/health`); if (r.status === 200) return Date.now() - t0; } catch { /* starting */ } if (Date.now() - t0 > ms) throw new Error('not healthy'); await sleep(50); }
}
const chat = (p, extra = {}) => fetch(`http://127.0.0.1:${p}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify(Object.assign({ model: 'm', messages: [{ role: 'user', content: 'hi there' }] }, extra)) }).then(async r => ({ status: r.status, body: await r.json() }));

test('a replica at capacity answers 429 past its rate, and logs every request', async () => {
  const log = path.join(dir, 'cap.jsonl'), p = await up('backend.mjs', ['--site', 's', '--model', 'm', '--rps', '5', '--log', log]);
  await healthy(p);
  const r = await Promise.all(Array.from({ length: 12 }, () => chat(p)));
  const ok = r.filter(x => x.status === 200).length;
  assert.ok(ok >= 5 && ok <= 6, `${ok} served at once from a bucket of 5`);
  assert.ok(r.filter(x => x.status === 429).length >= 6);
  assert.match(r.find(x => x.status === 200).body.choices[0].message.content, /ok from s/);
  await sleep(100);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 12);
});

test('context length, auto tool choice and the tool-call parser, as vLLM enforces them', async () => {
  const plain = await up('backend.mjs', ['--model', 'm', '--max-model-len', '10']);
  const tools = await up('backend.mjs', ['--model', 'm', '--enable-auto-tool-choice', '--tool-call-parser', 'hermes']);
  const autoNoParser = await up('backend.mjs', ['--model', 'm', '--enable-auto-tool-choice']);
  await Promise.all([plain, tools, autoNoParser].map(p => healthy(p)));
  assert.equal((await chat(plain, { messages: [{ role: 'user', content: 'w '.repeat(11) }] })).status, 400);
  assert.equal((await chat(plain, { messages: [{ role: 'user', content: 'w '.repeat(10) }] })).status, 200);
  const tool = { tools: [{ type: 'function', function: { name: 'f', parameters: {} } }], tool_choice: 'auto' };
  assert.equal((await chat(plain, tool)).status, 400, 'auto tool choice needs the flag');
  assert.equal((await chat(autoNoParser, tool)).status, 400, 'and a parser');
  const t = await chat(tools, tool);
  assert.equal(t.body.choices[0].message.tool_calls[0].function.name, 'f');
  const named = await chat(plain, { tools: tool.tools, tool_choice: { type: 'function', function: { name: 'f' } } });
  assert.equal(named.status, 200); assert.match(named.body.choices[0].message.content, /"name":"f"/, 'without a parser, the call comes back as text');
  const m = await (await fetch(`http://127.0.0.1:${plain}/metrics`)).text();
  assert.match(m, /vllm:cache_config_info\{[^}]*model_name="m"/);
});

test('a cold start: health is 503 until the weights are down and the engine has started', async () => {
  const w = await up('weights-server.mjs', ['--bytes', String(20e6), '--rate', String(20e6)]);
  await sleep(200);
  const t0 = Date.now();
  const p = await up('backend.mjs', ['--model', 'm', '--weights-url', `http://127.0.0.1:${w}/`, '--init-s', '0.5']);
  await sleep(300);
  assert.equal((await fetch(`http://127.0.0.1:${p}/health`)).status, 503);
  assert.equal((await chat(p)).status, 503);
  await healthy(p);
  const s = (Date.now() - t0) / 1000;
  assert.ok(s > 1.3 && s < 3, `1 s of weights + 0.5 s of start: ${s.toFixed(2)} s`);
});
