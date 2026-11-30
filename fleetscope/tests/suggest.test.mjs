// "What to try": FleetScope's suggestions from a run's first bottleneck are phrased so the Ask box runs them as is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const A = require('../src/ask.js'), T = require('../src/templates.js'), S = require('../../inference-sizer/src/suggest.js');

test('every what-if the suggestions offer, for every pool of every template, is understood by Ask', () => {
  let n = 0;
  for (const t of T.TEMPLATES) {
    const g = t.build(); if (!g || !g.nodes) continue;
    for (const p of g.nodes.filter(x => x.type === 'pool')) {
      for (const kind of ['kv', 'compute', 'tpot', 'queue']) {
        for (const x of S.forFleet({ bottleneck: { first: { kind, name: p.cfg.name } }, locality: { hits: 1, misses: 4, cachedShare: 0.2 }, tpotP99: 0.05 }).filter(y => y.ask)) {
          const P = A.parse(x.ask, g); n++;
          assert.ok(P.edits.length >= 1 && !P.ignored, `${t.id}: "${x.ask}" → ${JSON.stringify(P.edits)} ignored ${P.ignored}`);
        }
      }
    }
  }
  assert.ok(n > 20);
});

const CHROME = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].find(c => { try { execFileSync('bash', ['-lc', `command -v ${c}`], { stdio: 'ignore' }); return true; } catch { return false; } });
test('no mocks: the built page shows a "What to try" tile with one-click what-ifs after the first run', { skip: !CHROME && 'no Chrome on this host' }, () => {
  execFileSync(process.execPath, ['build.mjs'], { cwd: root });
  const dom = execFileSync(CHROME, ['--headless=new', '--no-sandbox', '--disable-gpu', '--virtual-time-budget=15000', '--dump-dom', 'file://' + path.join(root, 'dist/index.html')], { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'ignore'] });
  const k = dom.slice(dom.indexOf('id="kpis"'));
  assert.match(k, /class="kpi wide try"><div class="k">What to try<\/div><div class="tries"><button type="button" class="tryb" data-ask="[^"]+"/);
});
