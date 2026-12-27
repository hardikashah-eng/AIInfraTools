// skew-corrector's /metrics: label values escaped as the Prometheus text format requires, and every GET route
// answering with a query string (a scrape config's `params`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from '../src/service.mjs';
import { generate } from '../src/synth.mjs';

const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
const close = srv => new Promise(r => srv.close(r));

// Host names a sender may set: a Windows-style DOMAIN\host, one ending in a backslash, one with quotes, one with a line feed.
const RENAME = { 'decode-6': 'NEO\\node-6', 'decode-4': 'gpu"4"', 'prefill-1': 'trail\\', 'prefill-2': 'two\nlines' };

function renamedRequest() {
  const req = generate({ requests: 100 }).request;
  for (const rs of req.resourceSpans) for (const a of rs.resource.attributes) {
    if (a.key === 'host.name' && RENAME[a.value.stringValue]) a.value.stringValue = RENAME[a.value.stringValue];
  }
  return req;
}

// A strict reader of one sample line, per https://prometheus.io/docs/instrumenting/exposition_formats/#text-format-details:
// label values are double-quoted, and inside them only \\, \" and \n are escapes.
function parseSample(line) {
  const m = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{(.*)\})? (\S+)$/.exec(line);
  if (!m) throw new Error(`not a sample line: ${JSON.stringify(line)}`);
  const labels = {};
  const body = m[3] || '';
  let i = 0;
  while (i < body.length) {
    const nm = /^([a-zA-Z_][a-zA-Z0-9_]*)="/.exec(body.slice(i));
    if (!nm) throw new Error(`bad label at ${i} in ${JSON.stringify(line)}`);
    i += nm[0].length;
    let v = '';
    for (;;) {
      if (i >= body.length) throw new Error(`unterminated label value in ${JSON.stringify(line)}`);
      const ch = body[i];
      if (ch === '"') { i++; break; }
      if (ch === '\\') {
        const nx = body[i + 1];
        if (nx === '\\') v += '\\'; else if (nx === '"') v += '"'; else if (nx === 'n') v += '\n';
        else throw new Error(`invalid escape \\${nx} in ${JSON.stringify(line)}`);
        i += 2;
        continue;
      }
      v += ch; i++;
    }
    labels[nm[1]] = v;
    if (body[i] === ',') i++;
    else if (i !== body.length) throw new Error(`expected , at ${i} in ${JSON.stringify(line)}`);
  }
  return { name: m[1], labels, value: Number(m[4]) };
}

async function withServer(fn) {
  const { server, corrector } = startServer({ resolveMs: 3_600_000 });
  const port = await listen(server);
  try { await fn({ port, corrector }); } finally { await close(server); }
}

test('/metrics escapes backslash, double quote and line feed in label values, and keeps each value as sent', async () => {
  await withServer(async ({ port, corrector }) => {
    const r = await fetch(`http://127.0.0.1:${port}/v1/traces`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(renamedRequest()) });
    assert.equal(r.status, 200);
    corrector.resolve();
    const text = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    const samples = text.split('\n').filter(l => l && !l.startsWith('#')).map(parseSample);
    const domains = new Set(samples.filter(s => s.name === 'clock_skew_exchanges').map(s => s.labels.domain));
    for (const name of Object.values(RENAME)) assert.ok(domains.has(name), `domain ${JSON.stringify(name)} read back from /metrics`);
    // every domain the corrector knows comes back once per gauge, with the same offset /offsets reports
    const offsets = await (await fetch(`http://127.0.0.1:${port}/offsets`)).json();
    assert.equal(domains.size, offsets.rows.length);
    const off = samples.find(s => s.name === 'clock_skew_offset_seconds' && s.labels.domain === 'NEO\\node-6');
    assert.ok(off, 'offset row for NEO\\node-6');
    assert.equal(off.value, offsets.rows.find(x => x.domain === 'NEO\\node-6').offsetNs / 1e9);
  });
});

test('GET /metrics, /offsets and /healthz answer with a query string', async () => {
  await withServer(async ({ port }) => {
    const m = await fetch(`http://127.0.0.1:${port}/metrics?module=skew&target=a`);
    assert.equal(m.status, 200);
    assert.match(m.headers.get('content-type'), /^text\/plain/);
    assert.match(await m.text(), /^skew_corrector_spans_total 0$/m);
    const o = await fetch(`http://127.0.0.1:${port}/offsets?x=1`);
    assert.equal(o.status, 200);
    assert.ok(Array.isArray((await o.json()).rows));
    const h = await fetch(`http://127.0.0.1:${port}/healthz?probe=1`);
    assert.equal(h.status, 200);
    assert.deepEqual(await h.json(), { ok: true });
    assert.equal((await fetch(`http://127.0.0.1:${port}/metricsx`)).status, 404);
  });
});
