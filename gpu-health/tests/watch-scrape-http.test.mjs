// `gpu-health watch` says why a scrape failed. Before, the scrape read the body of any answer: a wrong path or port
// answered 404 with a text page, which parsed as zero samples, so a first run stopped with "error: no samples" and a
// running watch logged "0 samples" every interval with no word about the 404. A refused connection said only "fetch
// failed", and a URL with user:password@ in it was refused by fetch() and printed whole, password and query included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scrapeExporter, urlLabel, badScrapeUrls, ScrapeError } from '../src/scrape.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'tools', 'gpu-health.mjs');
// a real dcgm-exporter scrape shipped with the collectors example
const DCGM = fs.readFileSync(path.join(here, '..', 'examples', 'collectors', 'dcgm-exporter-dc1.prom'), 'utf8');

function serve(handler) {
  return new Promise(resolve => {
    const seen = [];
    const srv = http.createServer((q, s) => { seen.push({ url: q.url, auth: q.headers.authorization }); handler(q, s); });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, seen, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}
const close = srv => new Promise(r => srv.close(r));
const freePort = () => new Promise(resolve => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });

// Run watch; stop it once it prints its first status line (or when it exits by itself).
function watch(scrape) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-watch-'));
  return new Promise(resolve => {
    const p = spawn(process.execPath, [CLI, 'watch', '--scrape', scrape, '--state', state, '--interval', '3600'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => p.kill(), 15000);
    p.stdout.on('data', d => { out += d; if (out.includes('\n')) p.kill(); });
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => { clearTimeout(timer); fs.rmSync(state, { recursive: true, force: true }); resolve({ code, out, err }); });
  });
}

test('a 404 is reported by status and URL, not as "no samples" alone', async () => {
  const { srv, base } = await serve((q, s) => { s.writeHead(404, { 'content-type': 'text/plain' }); s.end('404 page not found\n'); });
  try {
    const r = await watch(`${base}/metric`);
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`scrape ${base}/metric: HTTP 404 Not Found: check the path`));
    assert.match(r.err, /no samples: 1 of 1 scrapes failed/);
  } finally { await close(srv); }
});

test('the user, password and query of a scrape URL never reach the log; the credentials go as Basic auth', async () => {
  const { srv, seen, base } = await serve((q, s) => { s.writeHead(401); s.end('unauthorized'); });
  try {
    const u = new URL(`${base}/metrics?token=t0ken-xyz#frag`); u.username = 'scraper'; u.password = 's3cret pw';
    const r = await watch(u.href);
    assert.match(r.err, new RegExp(`scrape ${base}/metrics: HTTP 401 Unauthorized`));
    for (const secret of ['s3cret', 'scraper', 't0ken-xyz', 'frag']) assert.ok(!r.err.includes(secret) && !r.out.includes(secret), `${secret} leaked: ${r.err}`);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, '/metrics?token=t0ken-xyz');
    assert.equal(seen[0].auth, 'Basic ' + Buffer.from('scraper:s3cret pw').toString('base64'));
  } finally { await close(srv); }
});

test('nothing listening on the port: "connection refused", not "fetch failed"', async () => {
  const port = await freePort();
  const r = await watch(`http://127.0.0.1:${port}/metrics`);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`scrape http://127.0.0.1:${port}/metrics: connection refused`));
  assert.doesNotMatch(r.err, /fetch failed/);
});

test('one exporter down, one up: the status line counts the failed scrape and the samples still flow', async () => {
  const good = await serve((q, s) => { s.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }); s.end(DCGM); });
  const bad = await serve((q, s) => { s.writeHead(503); s.end('down'); });
  try {
    const r = await watch(`${good.base}/metrics,${bad.base}/metrics`);
    assert.match(r.err, new RegExp(`scrape ${bad.base}/metrics: HTTP 503 Service Unavailable`));
    assert.match(r.out, /\s[1-9]\d* samples \(1 of 2 scrapes failed\) · /);
  } finally { await close(good.srv); await close(bad.srv); }
});

test('an answer with no GPU metrics in it is called out', async () => {
  const { srv, base } = await serve((q, s) => { s.writeHead(200, { 'content-type': 'text/plain' }); s.end('# TYPE up gauge\nup 1\n'); });
  try {
    const r = await watch(`${base}/metrics`);
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`scrape ${base}/metrics: answered, but with no GPU metrics`));
    assert.match(r.err, /no samples: the exporters answered with no GPU metrics/);
  } finally { await close(srv); }
});

test('an entry that is not an http(s) URL stops watch before the first scrape, without echoing it', async () => {
  const r = await watch('http://127.0.0.1:1/metrics,file:///etc/passwd,not a url');
  assert.equal(r.code, 2);
  assert.match(r.err, /--scrape takes http\(s\) URLs; entry 2, 3 of 3 is not one/);
  assert.ok(!r.err.includes('passwd'));
});

test('urlLabel and badScrapeUrls', () => {
  assert.equal(urlLabel('https://u:p@h.example:9400/metrics?x=1#y'), 'https://h.example:9400/metrics');
  assert.equal(urlLabel('::'), '(not a URL)');
  assert.deepEqual(badScrapeUrls(['http://a/metrics', 'ftp://b/', 'https://c:1/m', 'nope']), [2, 4]);
});

test('scrapeExporter: a timeout says how long it waited', async () => {
  const slow = () => new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timed out'), { name: 'TimeoutError' })), 5));
  await assert.rejects(scrapeExporter('http://h:1/metrics', { fetchImpl: slow, timeoutMs: 2500 }), e => e instanceof ScrapeError && /scrape http:\/\/h:1\/metrics: no answer in 2.5 s/.test(e.message));
});

test('scrapeExporter: each way a scrape fails has its own words', async () => {
  const fails = cause => () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause }));
  const msg = async (u, fetchImpl) => { try { await scrapeExporter(u, { fetchImpl }); return null; } catch (e) { assert.ok(e instanceof ScrapeError); return e.message; } };
  assert.equal(await msg('http://gpu-n1:9400/metrics', fails({ code: 'ENOTFOUND' })), 'scrape http://gpu-n1:9400/metrics: host not found');
  assert.equal(await msg('http://gpu-n1:9400/metrics', fails({ code: 'EPROTO' })), 'scrape http://gpu-n1:9400/metrics: unreachable (EPROTO)');
  assert.equal(await msg('http://gpu-n1:9400/metrics', fails({ message: 'other side closed' })), 'scrape http://gpu-n1:9400/metrics: unreachable (other side closed)');
  const answer = (status, statusText) => () => Promise.resolve({ ok: false, status, statusText, body: null });
  assert.match(await msg('http://n:1/metrics', answer(403, 'Forbidden')), /: HTTP 403 Forbidden: the exporter wants credentials/);
  assert.equal(await msg('http://n:1/metrics', answer(500, '')), 'scrape http://n:1/metrics: HTTP 500');
  const broken = () => Promise.resolve({ ok: true, status: 200, text: () => Promise.reject(Object.assign(new Error('terminated'), { cause: { code: 'ECONNRESET' } })) });
  assert.equal(await msg('http://n:1/metrics', broken), 'scrape http://n:1/metrics: the answer broke off (the connection was reset)');
  assert.match(await msg('http://us%zz:pw@n:1/metrics', broken), /^scrape http:\/\/n:1\/metrics: cannot read the URL/);
  const ok = (u, init) => Promise.resolve({ ok: true, status: 200, text: async () => `${u} ${init.headers.authorization || 'none'}` });
  assert.equal(await scrapeExporter('http://n:1/metrics', { fetchImpl: ok }), 'http://n:1/metrics none');
});
