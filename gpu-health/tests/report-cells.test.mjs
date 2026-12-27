import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.mjs';
import { analyze } from '../src/analyze.mjs';
import { markdown } from '../src/report.mjs';
import { demoSamples, demoJobs, demoSteps, demoProbes, demoCluster, demoResults, DEMO_NOW } from '../src/synth.mjs';

const cfg = loadConfig({ pricePerGpuHour: { B200: 6, H200: 4.5 } });
const demo = () => analyze({ samples: demoSamples(), jobs: demoJobs(), steps: demoSteps(), probes: demoProbes(), results: demoResults(), cluster: demoCluster(), cfg, now: DEMO_NOW });

// GFM splits a row on every pipe that isn't escaped; `\\` is an escaped backslash, so the pipe after it still splits.
const cellCount = line => { let n = 0; for (let i = 0; i < line.length; i++) { if (line[i] === '\\') i++; else if (line[i] === '|') n++; } return n - 1; };

// Every row of every table has as many cells as its header.
function tables(md) {
  const lines = md.split('\n'), out = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].startsWith('|') || !/^\|(---\|)+$/.test(lines[i + 1])) continue;
    const t = { head: lines[i], rows: [] };
    for (let j = i + 2; j < lines.length && lines[j] !== ''; j++) t.rows.push(lines[j]);
    out.push(t);
  }
  return out;
}

test('markdown report: | and line breaks in values stay inside their cell', () => {
  const a = demo();
  // Diag detail, job names and GPU keys come from the user's own files (README: --results detail? is free text).
  a.recommendations[0].job = 'train|llm';
  a.jobUsage[0].job = 'eval|nightly';
  const g = Object.values(a.health.gpus).find(x => x.state !== 'serving');
  g.why = 'diag failed: Memory | Fail\nPCIe | Pass';
  g.key = 'n4/5|x';
  a.risk[0].score = 0.9; a.risk[0].why = ['dcgmi: EDPp | Fail', 'path C:\\|tmp'];
  const actions = [{ id: 'run-diag:n4/5', mode: 'approve', status: 'proposed', reason: 'diag\nnow | please' }];
  const md = markdown(a, actions);
  const ts = tables(md);
  assert.ok(ts.length >= 5, 'found the report tables');
  for (const t of ts) for (const r of t.rows) assert.equal(cellCount(r), cellCount(t.head), `row keeps ${cellCount(t.head)} cells: ${r}`);
  assert.match(md, /\| train\\\|llm \|/);
  assert.match(md, /\| eval\\\|nightly \|/);
  assert.match(md, /\| n4\/5\\\|x \| .* \| diag failed: Memory \\\| Fail PCIe \\\| Pass \|/);
  assert.match(md, /dcgmi: EDPp \\\| Fail, path C:\\\\\\\|tmp \|/);
  assert.match(md, /\| diag now \\\| please \|/);
});
