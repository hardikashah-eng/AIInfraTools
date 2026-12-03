#!/usr/bin/env node
// The hybrid lab: each `aiinfra inference` planning command makes a prediction, and a small hybrid deployment on one
// machine checks it. Sites are stand-in engines (backend.mjs: OpenAI-compatible, vLLM-like limits and errors, no GPU),
// the gateway is a real LiteLLM proxy, an object store is a throttled weights server, and an outage is a killed site.
//
//   node validation/hybrid-lab/lab.mjs [--only spill,residency,survive,drift,coldstart] [--litellm PATH] [--out report.json]
//                                      [--markdown summary.md]
//
// Scenarios:
//   spill      the LiteLLM group `spill` writes, under more load than on-prem's capacity: the share that spills
//              matches the predicted share
//   residency  a fallback the audit flags: with the EU site down, EU traffic really reaches the US site; with the
//              fallback removed, the audit is clean and none does
//   survive    with a site down, what the gateway still serves matches `survive`'s capacity left
//   drift      the settings `drift` flags from a manifest, a command line and a /metrics scrape are the ones where the
//              sites really answer differently (an auto tool call, a long prompt)
//   coldstart  a replica's time from start to healthy, downloading weights from a throttled store, matches the cold
//              start `coldstart` predicts
// A scenario whose command is not installed is skipped. Exit 1 when a prediction misses.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(HERE, '..', '..');
const AIINFRA = path.join(ROOT, 'bin', 'aiinfra.mjs');
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const ONLY = arg('only') ? arg('only').split(',') : null;
const LITELLM = arg('litellm', process.env.LITELLM || 'litellm');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-lab-'));
const procs = new Set();
// the gateway refuses to start without a master key: a fresh one per run, used only on 127.0.0.1
const KEY = 'sk-lab-' + crypto.randomBytes(16).toString('hex');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const say = s => process.stdout.write(s + '\n');

// ---- plumbing ------------------------------------------------------------------------------------------------------
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const installed = cmd => fs.existsSync(path.join(ROOT, 'inference-ops', 'src', 'commands', cmd + '.mjs'));

function aiinfra(args) {
  const r = spawnSync(process.execPath, [AIINFRA, 'inference', ...args, '--json'], { encoding: 'utf8', cwd: WORK, maxBuffer: 1 << 26 });
  if (r.status !== 0) throw new Error(`aiinfra inference ${args.join(' ')} exited ${r.status}: ${(r.stderr || r.stdout).slice(0, 500)}`);
  return JSON.parse(r.stdout);
}

function launch(cmd, args, name, env = {}) {
  const out = fs.openSync(path.join(WORK, name + '.out'), 'a');
  const p = spawn(cmd, args, { stdio: ['ignore', out, out], env: Object.assign({}, process.env, env), cwd: WORK });
  procs.add(p); p.on('exit', () => procs.delete(p));
  return p;
}
const stop = p => new Promise(r => { if (!p || p.exitCode !== null) return r(); p.once('exit', r); p.kill('SIGTERM'); setTimeout(() => p.kill('SIGKILL'), 3000); });

async function waitFor(url, { timeoutMs = 60000, ok = s => s === 200, proc = null } = {}) {
  const t0 = Date.now();
  for (;;) {
    if (proc && proc.exitCode !== null) throw new Error(`${proc.spawnargs.slice(0, 2).join(' ')} exited (${proc.exitCode}) before ${url} was ready; see ${WORK}`);
    try { const r = await fetch(url); if (ok(r.status)) return Date.now() - t0; } catch { /* not up yet */ }
    if (Date.now() - t0 > timeoutMs) throw new Error(`${url} not ready after ${timeoutMs / 1000} s`);
    await sleep(100);
  }
}

// one stand-in engine; flags are vLLM's own names where vLLM has them
async function backend(name, flags = [], { wait = true } = {}) {
  const port = await freePort(), log = path.join(WORK, name + '.jsonl');
  const p = launch(process.execPath, [path.join(HERE, 'backend.mjs'), '--port', String(port), '--site', name, '--log', log, ...flags], name);
  if (wait) await waitFor(`http://127.0.0.1:${port}/health`, { proc: p });
  return { name, port, log, p, base: `http://127.0.0.1:${port}/v1` };
}
const served = (b, from = 0, to = Infinity) => (fs.existsSync(b.log) ? fs.readFileSync(b.log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []).filter(e => e.status === 200 && e.t >= from && e.t < to);

async function litellm(config, env = {}) {
  const port = await freePort(), file = path.join(WORK, `litellm-${port}.yaml`);
  fs.writeFileSync(file, config);
  const p = launch(LITELLM, ['--config', file, '--port', String(port), '--host', '127.0.0.1', '--num_workers', '1'], `litellm-${port}`, Object.assign({ LITELLM_LOG: 'ERROR', LITELLM_MASTER_KEY: KEY }, env));
  await waitFor(`http://127.0.0.1:${port}/health/liveliness`, { timeoutMs: 120000, proc: p });
  return { port, p, url: `http://127.0.0.1:${port}/v1/chat/completions` };
}

const chat = (url, model, extra = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
  body: JSON.stringify(Object.assign({ model, messages: [{ role: 'user', content: 'hello' }], max_tokens: 4 }, extra)) })
  .then(async r => ({ status: r.status, body: await r.json().catch(() => null) }), e => ({ status: 0, error: e.message }));

// open-loop load: `rps` requests a second for `seconds`, not waiting for answers to send the next
async function load(url, model, rps, seconds) {
  const t0 = Date.now(), all = [];
  for (let i = 0; i < rps * seconds; i++) {
    const due = t0 + (i / rps) * 1000;
    if (due > Date.now()) await sleep(due - Date.now());
    all.push(chat(url, model));
  }
  const res = await Promise.all(all);
  return { from: t0 / 1000, to: Date.now() / 1000, statuses: res.map(r => r.status) };
}

const close = (a, b, rel, abs = 0) => Math.abs(a - b) <= Math.max(abs, rel * Math.abs(b));
const pct = x => (100 * x).toFixed(1) + '%';

// ---- scenarios -----------------------------------------------------------------------------------------------------
const SCENARIOS = {
  async spill() {
    const onprem = await backend('onprem', ['--model', 'chat']), api = await backend('api', ['--model', 'chat']);
    const capacity = 2, demand = 5;
    fs.writeFileSync(path.join(WORK, 'demand.csv'), `hour,rps\n0,${demand}\n1,${demand}\n`);
    fs.writeFileSync(path.join(WORK, 'spill.yaml'), [
      'group: chat', 'isl: 100', 'osl: 20', 'headroom: 0', 'onprem:', `  rps: ${capacity}`, '  sites:',
      `    - { name: dc1, model: hosted_vllm/chat, api_base: "${onprem.base}" }`, 'apis:',
      `  - { name: api, in_per_mtok: 1, out_per_mtok: 1, model: openai/chat, api_base: "${api.base}" }`, ''].join('\n'));
    const out = path.join(WORK, 'spill-litellm.yaml');
    const plan = aiinfra(['spill', '--demand', 'demand.csv', '--options', 'spill.yaml', '--litellm-out', out]);
    const gw = await litellm(fs.readFileSync(out, 'utf8'), { API_API_KEY: 'sk-lab' });
    // past the first minute boundary, so whole minutes of rpm accounting are measured
    const r = await load(gw.url, 'chat', demand, 130);
    // whole calendar minutes inside the run
    const m0 = Math.ceil(r.from / 60) * 60, m1 = Math.floor(r.to / 60) * 60;
    const on = served(onprem, m0, m1).length, off = served(api, m0, m1).length;
    const measured = off / Math.max(1, on + off), predicted = plan.spilledShare;
    await stop(gw.p);
    return { predicted: `${pct(predicted)} spills to the API`, measured: `${pct(measured)} (${off} of ${on + off} requests in ${(m1 - m0) / 60} whole minute(s); ${r.statuses.filter(s => s !== 200).length} failed)`,
      pass: m1 > m0 && close(measured, predicted, 0.1, 0.03) && r.statuses.every(s => s === 200) };
  },

  async residency() {
    const eu = await backend('eu', ['--model', 'support']), us = await backend('us', ['--model', 'chat']);
    const policy = ['classes:', '  eu-personal:', '    allowed: [eu-*]', '    groups: [support-agent]', '  public:', '    allowed: ["*"]', '    groups: [chat-global]', ''].join('\n');
    fs.writeFileSync(path.join(WORK, 'policy.yaml'), policy);
    const cfg = withFallback => ['model_list:',
      `  - { model_name: support-agent, litellm_params: { model: hosted_vllm/support, api_base: "${eu.base}" }, model_info: { region: eu-central-1 } }`,
      `  - { model_name: chat-global, litellm_params: { model: hosted_vllm/chat, api_base: "${us.base}" }, model_info: { region: us-east-1 } }`,
      'router_settings:', '  num_retries: 0', ...(withFallback ? ['  fallbacks: [{"support-agent": ["chat-global"]}]'] : []), ''].join('\n');
    const results = {};
    for (const withFallback of [true, false]) {
      fs.writeFileSync(path.join(WORK, 'res-litellm.yaml'), cfg(withFallback));
      const audit = aiinfra(['residency', '--config', 'res-litellm.yaml', '--policy', 'policy.yaml']);
      const gw = await litellm(cfg(withFallback));
      const before = Date.now() / 1000;
      for (let i = 0; i < 10; i++) await chat(gw.url, 'support-agent');
      const upEU = served(eu, before).length;
      if (withFallback) await stop(eu.p); // the EU site goes down
      const t = Date.now() / 1000;
      for (let i = 0; i < 10; i++) await chat(gw.url, 'support-agent');
      results[withFallback] = { predictedLeak: audit.counts.violation > 0, leaked: served(us, t).length, upEU };
      await stop(gw.p);
    }
    const a = results.true, b = results.false;
    return { predicted: `with the fallback: ${a.predictedLeak ? 'a leak' : 'no leak'}; without it: ${b.predictedLeak ? 'a leak' : 'no leak'}`,
      measured: `EU site up: ${a.upEU}/10 served in the EU. EU down, with the fallback: ${a.leaked}/10 reached us-east-1; without it: ${b.leaked}/10`,
      pass: a.predictedLeak && a.leaked === 10 && a.upEU === 10 && !b.predictedLeak && b.leaked === 0 };
  },

  async survive() {
    const caps = { a: 5, b: 4 }, demand = 8;
    const A = await backend('site-a', ['--model', 'chat', '--rps', String(caps.a)]), B = await backend('site-b', ['--model', 'chat', '--rps', String(caps.b)]);
    fs.writeFileSync(path.join(WORK, 'fleet.yaml'), ['models:', '  chat:', `    demand_rps: ${demand}`, '    deployments:',
      `      - { name: a, site: site-a, replicas: 1, rps: ${caps.a}, cost_per_hour: 5 }`, `      - { name: b, site: site-b, replicas: 1, rps: ${caps.b}, cost_per_hour: 5 }`, ''].join('\n'));
    const s = aiinfra(['survive', '--fleet', 'fleet.yaml']);
    const left = n => s.rows.find(x => x.scenario === n).capacity;
    const gw = await litellm(['model_list:',
      `  - { model_name: chat, litellm_params: { model: hosted_vllm/chat, api_base: "${A.base}" } }`,
      `  - { model_name: chat, litellm_params: { model: hosted_vllm/chat, api_base: "${B.base}" } }`,
      'router_settings:', '  num_retries: 3', '  disable_cooldowns: true', '  routing_strategy: simple-shuffle', ''].join('\n'));
    const rate = async () => { const r = await load(gw.url, 'chat', demand, 20); const lo = r.from + 3, hi = r.to - 1; return (served(A, lo, hi).length + served(B, lo, hi).length) / (hi - lo); };
    const up = await rate();
    await stop(A.p); // site a goes down
    const down = await rate();
    await stop(gw.p);
    const pUp = Math.min(demand, left('all up')), pDown = Math.min(demand, left('site site-a down'));
    return { predicted: `all up ${pUp.toFixed(1)} req/s; site-a down ${pDown.toFixed(1)} req/s (short ${s.worst[0].shortfall.toFixed(1)})`,
      measured: `all up ${up.toFixed(1)} req/s; site-a down ${down.toFixed(1)} req/s`, pass: close(up, pUp, 0.15) && close(down, pDown, 0.15) };
  },

  async drift() {
    const sites = {
      dc1: ['--max-model-len', '131072', '--enable-auto-tool-choice', '--tool-call-parser', 'llama3_json', '--gpu-memory-utilization', '0.92'],
      neocloud: ['--max-model-len', '32768', '--kv-cache-dtype', 'fp8', '--gpu-memory-utilization', '0.95'],
      cloud: ['--max-model-len', '131072', '--enable-auto-tool-choice', '--tool-call-parser', 'pythonic'],
    };
    const b = {};
    for (const [n, f] of Object.entries(sites)) b[n] = await backend(n, ['--model', 'llama-3.3-70b', ...f]);
    // what each site's operator has: a manifest (dc1), a command line (neocloud), a command line and a scrape (cloud)
    const serve = f => ['vllm', 'serve', 'meta-llama/Llama-3.3-70B-Instruct', '--served-model-name', 'llama-3.3-70b', ...f];
    fs.writeFileSync(path.join(WORK, 'dc1.yaml'), ['apiVersion: apps/v1', 'kind: Deployment', 'spec:', '  template:', '    spec:', '      containers:', '        - name: vllm',
      '          image: vllm/vllm-openai:v0.11.2', `          command: ${JSON.stringify(serve([]))}`, `          args: ${JSON.stringify(sites.dc1)}`, ''].join('\n'));
    fs.writeFileSync(path.join(WORK, 'neocloud.args'), serve(sites.neocloud).join(' '));
    fs.writeFileSync(path.join(WORK, 'cloud.args'), serve(sites.cloud).join(' '));
    fs.writeFileSync(path.join(WORK, 'cloud.prom'), await (await fetch(`http://127.0.0.1:${b.cloud.port}/metrics`)).text());
    const d = aiinfra(['drift', '--site', 'dc1=dc1.yaml', '--site', 'neocloud=neocloud.args', '--site', 'cloud=cloud.args,cloud.prom']);
    const flagged = new Set(d.models[0].diffs.filter(x => x.class === 'behavior').map(x => x.key));
    // probe each site directly: an auto tool call, and a 40k-token prompt
    const tool = { tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }], tool_choice: 'auto' };
    const long = { messages: [{ role: 'user', content: 'w '.repeat(40000) }] };
    const probe = {};
    for (const [n, x] of Object.entries(b)) {
      const t = await chat(x.base + '/chat/completions', 'llama-3.3-70b', tool), l = await chat(x.base + '/chat/completions', 'llama-3.3-70b', long);
      probe[n] = { tool: t.status !== 200 ? 'refused' : t.body.choices[0].message.tool_calls ? 'tool_calls' : 'text', long: l.status === 200 ? 'ok' : 'refused' };
    }
    const differs = k => new Set(Object.values(probe).map(p => p[k])).size > 1;
    const toolFlag = flagged.has('enable_auto_tool_choice') || flagged.has('tool_call_parser'), lenFlag = flagged.has('max_model_len');
    return { predicted: `behavior drift in ${[...flagged].sort().join(', ')}`,
      measured: Object.entries(probe).map(([n, p]) => `${n}: tool call ${p.tool}, 40k prompt ${p.long}`).join('; '),
      pass: toolFlag === differs('tool') && lenFlag === differs('long') && toolFlag && lenFlag };
  },

  async coldstart() {
    const bytes = 200e6, rate = 40e6, init = 3;
    const wport = await freePort();
    launch(process.execPath, [path.join(HERE, 'weights-server.mjs'), '--port', String(wport), '--bytes', String(bytes), '--rate', String(rate)], 'weights');
    await sleep(300);
    fs.writeFileSync(path.join(WORK, 'sites.yaml'), ['sites:', `  - { name: lab, kind: onprem, gpus: 1, object_store_gbps: ${rate / 1e9}, streaming: true, init_s: ${init} }`, ''].join('\n'));
    const c = aiinfra(['coldstart', '--sites', 'sites.yaml', '--weights-gb', String(bytes / 1e9), '--ready-within', '600']);
    const predicted = c.sites[0].rows.find(x => x.option === 'cold').readyS;
    const t0 = Date.now();
    const x = await backend('replica', ['--model', 'chat', '--weights-url', `http://127.0.0.1:${wport}/`, '--init-s', String(init)], { wait: false });
    await waitFor(`http://127.0.0.1:${x.port}/health`, { timeoutMs: 120000, proc: x.p });
    const measured = (Date.now() - t0) / 1000;
    return { predicted: `cold start in ${predicted.toFixed(1)} s`, measured: `healthy after ${measured.toFixed(1)} s`, pass: close(measured, predicted, 0.15, 1) };
  },
};

// ---- run ----------------------------------------------------------------------------------------------------------
async function main() {
  const v = spawnSync(LITELLM, ['--version'], { encoding: 'utf8' });
  if (v.error) throw new Error(`LiteLLM not found (${LITELLM}): pip install 'litellm[proxy]', or pass --litellm PATH`);
  const report = [];
  for (const [name, fn] of Object.entries(SCENARIOS)) {
    if (ONLY && !ONLY.includes(name)) continue;
    if (!installed(name)) { report.push({ scenario: name, skipped: `aiinfra inference ${name} is not installed` }); say(`- ${name}: skipped (command not installed)`); continue; }
    const t0 = Date.now();
    try {
      const r = await fn();
      report.push(Object.assign({ scenario: name, seconds: Math.round((Date.now() - t0) / 1000) }, r));
      say(`${r.pass ? '✓' : '✗'} ${name}\n    predicted: ${r.predicted}\n    measured:  ${r.measured}`);
    } catch (e) {
      report.push({ scenario: name, pass: false, error: e.message });
      say(`✗ ${name}: ${e.message}`);
    } finally {
      await Promise.all([...procs].map(stop));
    }
  }
  const vt = (v.stdout || v.stderr || '').trim(), version = (vt.match(/\d+\.\d+\.\d+\S*/) || [vt.split('\n').pop()])[0];
  if (arg('out')) fs.writeFileSync(arg('out'), JSON.stringify({ litellm: version, report }, null, 1) + '\n');
  if (arg('markdown')) {
    const cell = x => String(x ?? '').replace(/\|/g, '\\|');
    fs.appendFileSync(arg('markdown'), ['## Hybrid lab', '', `Gateway: LiteLLM ${cell(version)}`, '', '| | Scenario | Predicted | Measured |', '| --- | --- | --- | --- |',
      ...report.map(r => `| ${r.skipped ? '–' : r.pass ? '✓' : '✗'} | ${r.scenario} | ${cell(r.predicted || r.skipped || '')} | ${cell(r.measured || r.error || '')} |`), ''].join('\n') + '\n');
  }
  const failed = report.filter(r => r.pass === false);
  say(`\n${report.filter(r => r.pass).length} passed, ${failed.length} failed, ${report.filter(r => r.skipped).length} skipped (work dir ${WORK})`);
  return failed.length ? 1 : 0;
}

process.on('SIGINT', () => { for (const p of procs) p.kill('SIGKILL'); process.exit(130); });
main().then(code => { process.exitCode = code; }, async e => { say('error: ' + e.message); await Promise.all([...procs].map(stop)); process.exitCode = 1; });
