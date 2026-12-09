// The browser page: dist is built from the current sources, its bundled analysis gives the same answers as the
// modules the CLI runs, and it renders in a real headless Chrome when one is installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { diagnoseEvidence, litellmReport, looksLikeOtlpExport } from '../src/path-report.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = new URL('../dist/index.html', import.meta.url);
const html = () => fs.readFileSync(dist, 'utf8');
const example = name => JSON.parse(fs.readFileSync(new URL(`../examples/${name}`, import.meta.url), 'utf8'));
const inline = id => html().match(new RegExp(`<script id="${id}">\\n([\\s\\S]*?)\\n</script>`))[1];

test('dist/index.html is built from the current sources', () => {
  const r = spawnSync(process.execPath, ['build.mjs', '--check'], { cwd: root, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('the page blocks network access and has no markers left', () => {
  const page = html();
  assert.match(page, /Content-Security-Policy" content="default-src 'none'/);
  assert.doesNotMatch(page, /\/\*(ENGINE|EXAMPLES|UI)\*\//);
  assert.doesNotMatch(page, /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon/);
});

test('the bundled analysis matches the CLI\'s modules, without node:util', () => {
  const window = {};
  vm.runInNewContext(inline('pd-engine') + '\n' + inline('pd-examples'), { window, BigInt, structuredClone });
  const PD = window.PathDoctor, EX = window.PathDoctorExamples;
  const same = (a, b) => assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)));
  same(PD.diagnoseEvidence(example('path-evidence.json')), diagnoseEvidence(example('path-evidence.json')));
  const trace = example('litellm-v2-trace.json'), sites = example('litellm-sites.json');
  same(PD.litellmReport(trace, { sites }), litellmReport(trace, { sites }));
  // the deep-equality shim: an identical retransmission is deduplicated, a conflicting one makes the trace ambiguous
  const spans = trace.resourceSpans[0].scopeSpans[0].spans;
  const changed = structuredClone(trace); changed.resourceSpans[0].scopeSpans[0].spans[1].name = 'different';
  for (const batch of [[trace, structuredClone(trace)], [trace, changed]]) same(PD.litellmReport(batch, { sites }), litellmReport(batch, { sites }));
  assert.equal(PD.litellmReport([trace, changed], { sites }).preflight.checks.ambiguousTraces, 1);
  assert.equal(PD.looksLikeOtlpExport(trace), looksLikeOtlpExport(trace));
  assert.ok(spans.length === 3 && EX.sites && EX.litellm);
  // the page's sample withholds the KV call at the default 100-pair floor instead of presenting one pair as a verdict
  const kv = PD.diagnoseEvidence(EX.incident).kv;
  assert.equal(kv.minPairs, 100); assert.equal(kv.cohorts[0].recommendation, null);
});

const CHROME = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].find(c => { try { execFileSync('bash', ['-lc', `command -v ${c}`], { stdio: 'ignore' }); return true; } catch { return false; } });
test('no mocks: headless Chrome opens #sample and renders the synthetic incident', { skip: !CHROME && 'no Chrome on this host', timeout: 120000 }, () => {
  const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--virtual-time-budget=3000', '--dump-dom', fileURLToPath(dist).replace(/^/, 'file://') + '#sample'],
    { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] });
  assert.match(dom, /Synthetic example, not field evidence/);
  assert.match(dom, /violation/); assert.match(dom, /over_limit/); assert.match(dom, /withheld/);
  assert.doesNotMatch(dom, />null</);
});

test('no mocks: headless Chrome opens #sample-network and renders the network legs and model loads', { skip: !CHROME && 'no Chrome on this host', timeout: 120000 }, () => {
  const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--virtual-time-budget=3000', '--dump-dom', fileURLToPath(dist).replace(/^/, 'file://') + '#sample-network'],
    { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] });
  assert.match(dom, /Synthetic example, not field evidence/);
  assert.match(dom, /Network legs/); assert.match(dom, /handshake/); assert.match(dom, /failing/);
  assert.match(dom, /Model loads across sites/); assert.match(dom, /remote-and-slow/); assert.match(dom, /\$25\.38/); assert.match(dom, /req-cold-1/);
  assert.doesNotMatch(dom, />null</);
});
