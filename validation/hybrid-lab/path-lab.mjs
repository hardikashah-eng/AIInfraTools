#!/usr/bin/env node
// CPU-only closed-loop synthetic SSE lab. Engines, relay and client run on one
// monotonic clock; relay delay is controlled ground truth, not proof of WAN loss.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const DELAY_MS = 200;
const SCENARIOS = Object.freeze({
  baseline: {},
  'engine-delay': { engineMs: DELAY_MS },
  'relay-delay': { relayMs: DELAY_MS },
  fallback: { failFirst: true },
  missing: { omitEngine: true, relayMs: DELAY_MS },
});
const CONTENT_TYPE = 'text/event-stream; charset=utf-8';
const event = data => (typeof data === 'string' ? data : JSON.stringify(data))
  .split('\n').map(line => `data: ${line}\n`).join('') + '\n';
const delta = value => ({ choices: [{ index: 0, delta: value }] });
const meaningful = data => {
  if (data === '[DONE]') return false;
  const part = JSON.parse(data).choices?.[0]?.delta?.content;
  return typeof part === 'string' && part.length > 0;
};

// SSE frames may span HTTP chunks or share one. Blank lines delimit events;
// do not treat response headers, role-only or usage-only chunks as content.
export async function* sseEvents(chunks) {
  const decode = new TextDecoder();
  let pending = '';
  let data = [];
  for await (const chunk of chunks) {
    pending += decode.decode(chunk, { stream: true });
    for (let i = pending.indexOf('\n'); i !== -1; i = pending.indexOf('\n')) {
      const line = pending.slice(0, i).replace(/\r$/, '');
      pending = pending.slice(i + 1);
      if (line === '') {
        if (data.length) yield data.join('\n');
        data = [];
      } else if (line === 'data' || line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
  }
}

async function server(handler, servers) {
  const listener = createServer((req, res) => {
    Promise.resolve().then(() => handler(req, res)).catch(() => {
      if (res.headersSent) return res.destroy();
      res.writeHead(500).end();
    });
  });
  servers.push(listener);
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  return `http://127.0.0.1:${listener.address().port}`;
}

const streamRequest = (address, id) => fetch(`${address}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-lab-case': id },
  body: JSON.stringify({ model: 'mock', messages: [{ role: 'user', content: 'same synthetic prompt' }], stream: true }),
  signal: AbortSignal.timeout(5000),
});

const scenarioOf = req => {
  req.resume();
  const id = req.headers['x-lab-case'];
  return req.method === 'POST' && req.url === '/v1/chat/completions' &&
    Object.hasOwn(SCENARIOS, id) ? id : null;
};
const duration = (end, start) => Math.round((end - start) * 1000) / 1000;

export async function runPathLab() {
  const servers = [], engineMarks = new Map(), traces = new Map();
  try {
    const engines = [];
    for (const site of ['site-a', 'site-b']) {
      const address = await server(async (req, res) => {
        const id = scenarioOf(req);
        if (!id) return res.writeHead(404).end();
        const cfg = SCENARIOS[id];
        const start = performance.now();
        if (cfg.failFirst && site === 'site-a') {
          await sleep(DELAY_MS);
          return res.writeHead(503).end('synthetic upstream failure');
        }
        res.writeHead(200, { 'content-type': CONTENT_TYPE, 'cache-control': 'no-cache' });
        res.write(event(delta({ role: 'assistant' })));
        if (cfg.engineMs) await sleep(cfg.engineMs);
        if (!cfg.omitEngine) engineMarks.set(`${id}/${site}`, { start, first: performance.now() });
        res.write(event(delta({ content: 'first' })));
        res.end(event(delta({ content: ' second' })) + event({ choices: [], usage: { completion_tokens: 2 } }) + event('[DONE]'));
      }, servers);
      engines.push({ site, address });
    }

    const relay = await server(async (req, res) => {
      const id = scenarioOf(req);
      if (!id) return res.writeHead(404).end();
      const cfg = SCENARIOS[id], attempts = [];
      traces.set(id, attempts);
      for (const { site, address } of engines) {
        const attemptStart = performance.now();
        const attempt = { id: `${id}/${site}`, site, replica: `${site}-mock` };
        attempts.push(attempt);
        const upstream = await streamRequest(address, id);
        if (!upstream.ok) {
          await upstream.text();
          attempt.outcome = 'failed';
          attempt.elapsedMs = duration(performance.now(), attemptStart);
          continue;
        }
        attempt.outcome = 'succeeded';
        res.writeHead(200, { 'content-type': CONTENT_TYPE, 'cache-control': 'no-cache' });
        let first = true;
        for await (const data of sseEvents(upstream.body)) {
          if (first && meaningful(data)) {
            first = false;
            if (cfg.relayMs) await sleep(cfg.relayMs);
            const mark = engineMarks.get(attempt.id);
            if (mark) attempt.engineFirstContentMs = duration(mark.first, mark.start);
          }
          res.write(event(data));
        }
        attempt.elapsedMs = duration(performance.now(), attemptStart);
        return res.end();
      }
      res.writeHead(502).end();
    }, servers);

    const requests = [];
    for (const id of Object.keys(SCENARIOS)) {
      const start = performance.now();
      const res = await streamRequest(relay, id);
      if (!res.ok) throw new Error(`Lab case ${id} returned ${res.status}`);
      let clientFirstContentMs, clientFirstAt, done = false;
      for await (const data of sseEvents(res.body)) {
        if (clientFirstAt == null && meaningful(data)) {
          clientFirstAt = performance.now();
          clientFirstContentMs = duration(clientFirstAt, start);
        }
        if (data === '[DONE]') done = true;
      }
      if (!done || clientFirstContentMs == null) throw new Error(`Incomplete lab stream: ${id}`);
      const attempts = traces.get(id), winner = attempts.find(a => a.outcome === 'succeeded');
      const mark = engineMarks.get(winner?.id);
      // Same-process lab only: in different hosts use comparable monotonic
      // intervals or bound uncertainty from clock alignment, not raw subtraction.
      if (mark) winner.deliveryMs = duration(clientFirstAt, mark.first);
      requests.push({ id, clientFirstContentMs, attempts });
    }
    return { requests };
  } finally {
    await Promise.all(servers.map(s => new Promise(resolve => {
      if (!s.listening) return resolve();
      s.close(resolve);
      s.closeAllConnections();
    })));
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log('Usage: node validation/hybrid-lab/path-lab.mjs [--out file.json]');
  } else if (args.length && (args.length !== 2 || args[0] !== '--out' || args[1].startsWith('-'))) {
    console.error('Expected --out FILE or --help');
    process.exitCode = 2;
  } else {
    const evidence = JSON.stringify(await runPathLab(), null, 2) + '\n';
    if (args.length) writeFileSync(args[1], evidence);
    else process.stdout.write(evidence);
  }
}
