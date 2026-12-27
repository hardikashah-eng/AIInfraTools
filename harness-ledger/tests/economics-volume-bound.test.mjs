// economics: "not cheaper anywhere up to N× today's volume" names the volume the crossover sweep actually checked.
// breakEvenVolume sweeps x (× today's volume, which --tasks-per-day and --token-scale already set) from 1/64
// to 256; the note used to divide 256 by that scale, so a scaled run said "up to 4×" after checking up to 256×.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'harness-ledger.mjs');
// a GPU-hour price no workload beats the API at, so the sweep never finds a crossover and the note is printed
const BASE = ['economics', '--demo', '--self-host-model', 'llama33-70b', '--gpu', 'H200', '--gpu-rate', '1000'];
const run = a => spawnSync(process.execPath, [CLI, ...BASE, ...a], { encoding: 'utf8' });
const swept = v => Math.round(v.curve.at(-1).x);

for (const [name, extra] of [['as measured', []], ['--tasks-per-day 400', ['--tasks-per-day', '400']], ['--token-scale 8', ['--token-scale', '8']]]) {
  test(`economics ${name}: the "never cheaper" note names the volume the sweep reached`, () => {
    const j = JSON.parse(run([...extra, '--json']).stdout), S = j.selfHost;
    for (const v of [S.volume, S.volumeTypical].filter(Boolean)) {
      assert.equal(v.from, null, 'no crossover at $1000 a GPU-hour');
      assert.equal(swept(v), 256, 'the sweep runs to 256× today\'s volume');
      assert.equal(v.note, `not cheaper anywhere up to ${swept(v)}× today's volume`);
    }
    const t = run(extra); assert.equal(t.status, 0, t.stderr);
    assert.match(t.stdout, /never with this workload's own bursts, up to 256× today's volume/);
  });
}
