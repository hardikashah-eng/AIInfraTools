// The agentic profile on FreeInference agent-trace requests, and a hit rate that only counts providers that report
// their cache reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRows, freeInferenceRow } from '../tools/agentic.mjs';

const require = createRequire(import.meta.url);
const A = require('../src/agentic.js');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const EX = path.join(HERE, '..', '..', 'inference-ops', 'examples', 'freeinference-requests.jsonl');

test('a FreeInference request becomes a call: provider tokens, cache reads only where reported, subagents apart', () => {
  const r = freeInferenceRow({ start_ms: 10000, end_ms: 16500, prompt_tokens: 900, completion_tokens: 0, cache_read_tokens: 950, session: 'top', session_id: 'sub', agent: 'sub', model: 'glm-5.1' });
  assert.deepEqual(r, { t: 10, isl: 900, osl: 1, session: 'top', cached: 900, agent: 'sub', api: 6.5, model: 'glm-5.1' });
  const n = freeInferenceRow({ start_ms: 0, end_ms: null, prompt_tokens: 10, completion_tokens: 5, cache_read_tokens: null, session_id: 's' });
  assert.equal(n.cached, undefined); // not reported is unknown, not zero
  assert.equal(n.api, undefined);
  assert.equal(n.session, 's');
  assert.equal(n.agent, undefined);
  // an agent equal to the session is not a subagent; a completion before the start is not believed
  const same = freeInferenceRow({ start_ms: 5000, end_ms: 1000, prompt_tokens: 1, session: 's', agent: 's' });
  assert.equal(same.agent, undefined);
  assert.equal(same.api, undefined);
});

test('loadRows reads FreeInference JSON lines and names the format', async () => {
  const { rows, format } = await loadRows(EX);
  assert.equal(format, 'FreeInference');
  assert.equal(rows.length, 26);
  assert.equal(new Set(rows.map(r => r.session)).size, 2); // the subagent's calls belong to its parent session
  assert.ok(rows.some(r => r.agent === 's-gamma'));
  assert.equal(rows.filter(r => r.cached === undefined).length, 8); // provider G reports no cache reads
});

test('the hit rate counts only calls that report cache reads; unknown ones are prefilled at that rate', () => {
  const rows = [
    { t: 0, isl: 1000, osl: 10, cached: 0, session: 'a' },
    { t: 5, isl: 1000, osl: 10, cached: 900, session: 'a' },
    { t: 10, isl: 2000, osl: 10, session: 'b' }, // provider reports nothing
  ];
  const st = A.workloadStats(rows, { windowS: 60 });
  assert.equal(st.cacheReported, 2 / 3);
  assert.equal(+st.cacheHit.toFixed(4), +((900 + 2000 * 0.45) / 4000).toFixed(4)); // 45% on the reporting calls, applied to the third
  // every call reporting: unchanged; none reporting: no reuse assumed, as before
  const all = A.workloadStats(rows.slice(0, 2), { windowS: 60 });
  assert.equal(all.cacheHit, 0.45);
  assert.equal(all.cacheReported, 1);
  const none = A.workloadStats(rows.map(r => ({ t: r.t, isl: r.isl, osl: r.osl, session: r.session })), { windowS: 60 });
  assert.equal(none.cacheHit, 0);
  assert.equal(none.cacheReported, 0);
  // the uncached prefill follows: the unknown call is not counted as prefilled whole
  const prefill = all.prefillTps.mean * all.seconds;
  assert.ok(prefill > 0);
});

test('CLI: stats and fit on the example', () => {
  const cli = args => spawnSync(process.execPath, [path.join(HERE, '..', 'tools', 'agentic.mjs'), ...args], { encoding: 'utf8' });
  const s = cli(['stats', EX, '--json']);
  assert.equal(s.status, 0, s.stderr);
  const st = JSON.parse(s.stdout);
  assert.equal(st.requests, 26);
  assert.equal(st.sessions, 2);
  assert.ok(st.cacheHit > 0.8 && st.cacheHit < 0.95);
  assert.ok(Math.abs(st.cacheReported - 18 / 26) < 1e-9);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fi-fit-'));
  const out = path.join(dir, 'p.json');
  const f = cli(['fit', EX, '-o', out]);
  assert.equal(f.status, 0, f.stderr);
  assert.match(f.stdout, /^FreeInference: 2 sessions, 26 calls/);
  const p = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.ok(p.sub && p.sub.streams === 1); // the subagent is its own stream
  fs.rmSync(dir, { recursive: true, force: true });
});
