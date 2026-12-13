// The Pages site: every page and image is there, the landing page links only to things that exist, and the two
// tools open in a real headless Chrome when one is installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { build, PAGES, TOOL_PAGES, withMenu } from '../scripts/build-site.mjs';

test('the site holds every page, and the landing page\'s relative links resolve', () => {
  const out = build(fs.mkdtempSync(path.join(os.tmpdir(), 'site-')));
  for (const p of Object.keys(PAGES)) assert.ok(fs.statSync(path.join(out, p)).size > 1000, p);
  const html = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  const rel = [...html.matchAll(/(?:href|src)="([^"#:]+)(?:#[^"]*)?"/g)].map(m => m[1]).filter(u => !u.startsWith('//'));
  assert.ok(rel.length >= 6);
  for (const u of rel) assert.ok(fs.existsSync(path.join(out, u.endsWith('/') ? u + 'index.html' : u)), `${u} exists in the site`);
  // repository links point at files that exist in this checkout
  const repo = [...html.matchAll(/github\.com\/hardikashah-eng\/AIInfraTools\/(?:blob|tree)\/main\/([^"#]+)/g)].map(m => m[1]);
  for (const f of repo) if (!f.startsWith('docs/RESULTS.md')) assert.ok(fs.existsSync(path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname)), f)), f);
});

test('every tool page carries the side menu once, and its links resolve in the site', () => {
  const out = build(fs.mkdtempSync(path.join(os.tmpdir(), 'site-')));
  const menu = fs.readFileSync(path.join(path.dirname(path.dirname(new URL(import.meta.url).pathname)), 'site/tools-menu.js'), 'utf8');
  const targets = [...menu.matchAll(/href: '([^'#]+)(?:#[^']*)?'/g)].map(m => m[1]);
  assert.deepEqual(targets, ['studio/', 'studio/decide/', 'sizer/', 'sizer/', 'fleetscope/', 'pathdoctor/', 'infrascry/', 'deploy/']);
  for (const t of targets) assert.ok(fs.existsSync(path.join(out, t, 'index.html')), `${t} exists in the site`);
  for (const [page, id] of Object.entries(TOOL_PAGES)) {
    const html = fs.readFileSync(path.join(out, page), 'utf8');
    assert.equal(html.split('aiinfra-tools-menu').length - 1, 1, `${page}: one menu`);
    const up = '\\.\\./'.repeat(page.split('/').length - 1);
    assert.match(html, new RegExp(`<script data-root="${up}" data-current="${id}">`), page);
    assert.ok(html.indexOf('aiinfra-tools-menu') < html.lastIndexOf('</body>'), `${page}: menu inside body`);
  }
  assert.doesNotMatch(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), /aiinfra-tools-menu/, 'the landing page has its own navigation');
  assert.throws(() => withMenu('<html>no body</html>', 'x'), /no <\/body>/);
});

const CHROME = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].find(c => { try { execFileSync('bash', ['-lc', `command -v ${c}`], { stdio: 'ignore' }); return true; } catch { return false; } });
test('no mocks: the landing page and every tool render in headless Chrome', { skip: !CHROME && 'no Chrome on this host', timeout: 120000 }, () => {
  const out = build(fs.mkdtempSync(path.join(os.tmpdir(), 'site-')));
  const dom = p => execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--virtual-time-budget=4000', '--dump-dom', 'file://' + path.join(out, p)], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] });
  assert.match(dom('index.html'), /Open tools for running GPU fleets/);
  assert.match(dom('sizer/index.html'), /id="fitview"/);
  assert.match(dom('fleetscope/index.html'), /FleetScope/);
  assert.match(dom('pathdoctor/index.html#sample'), /Synthetic example, not field evidence/);
  // Infrascry runs a saved query on the demo fleet in the page itself
  const iq = dom('infrascry/index.html#saved=xid_timeline');
  assert.match(iq, /Sample data · synthetic historical fleet/);
  assert.match(iq, /badge observed/);
  assert.match(iq, /chat-a/);
  // Intelligence Studio computes Home and the Fleet map from the bundled engine on the sample fleet, labelled as such
  const studio = dom('studio/index.html');
  assert.match(studio, /id="srcbadge" class="badge sample">Sample data</);
  assert.match(studio, /data-tile="attention"/);
  assert.match(studio, /hard faults on sd-gpu-01\/0/);
  assert.match(dom('studio/index.html#fleet'), /data-node="lost-node"/);
  // the deploy wizard writes its commands in the page: a single-machine hub from a clone, a GKE site with its token step
  const vm = dom('deploy/index.html#target=vm');
  assert.match(vm, /git clone https:\/\/github\.com\/hardikashah-eng\/AIInfraTools &amp;&amp; cd AIInfraTools &amp;&amp; deploy\/cloud\/up\.sh vm/);
  assert.match(vm, /npx aiinfra-tools doctor</);
  assert.match(vm, /data-ok="true"/);
  const site = dom('deploy/index.html#target=gcp&mode=site');
  assert.match(site, /--hub: a site sends to a hub/, 'a site without a hub URL says what is missing');
  assert.match(site, /data-ok="false"/);
});

test('Infrascry is on the landing page, in the side menu, and is the page fleetops builds', () => {
  const root = path.dirname(path.dirname(new URL(import.meta.url).pathname));
  const out = build(fs.mkdtempSync(path.join(os.tmpdir(), 'site-')));
  const html = fs.readFileSync(path.join(out, 'infrascry/index.html'), 'utf8');
  assert.ok(html.startsWith(fs.readFileSync(path.join(root, 'fleetops/dist/infrascry/index.html'), 'utf8').slice(0, 2000)));
  assert.match(html, /data-mode="hosted"/);
  assert.match(html, /<script data-root="\.\.\/" data-current="infrascry">/);
  const landing = fs.readFileSync(path.join(out, 'index.html'), 'utf8');
  assert.match(landing, /href="infrascry\/">Open Infrascry</);
  assert.match(landing, /<img src="img\/infrascry.png"/);
});

test('the deploy wizard is on the landing page and in the side menu, with its catalog inlined', () => {
  const out = build(fs.mkdtempSync(path.join(os.tmpdir(), 'site-')));
  const html = fs.readFileSync(path.join(out, 'deploy/index.html'), 'utf8');
  assert.match(html, /<script data-root="\.\.\/" data-current="deploy">/);
  assert.match(html, /const FLAGS = \[/);
  assert.doesNotMatch(html, /data-inline=/);
  assert.match(fs.readFileSync(path.join(out, 'index.html'), 'utf8'), /href="deploy\/">Deploy it</);
});
