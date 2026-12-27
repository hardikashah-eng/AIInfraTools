// 150,000 calls or requests (a day of a busy team's agent traffic): Math.min(...a) and push(...a) pass every element as
// an argument, and Node 22 throws "Maximum call stack size exceeded" above about 125,000. In `import`, the throw was
// caught and the whole file reported as "not recognised".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { toMooncake } from '../src/mooncake.mjs';

const N = 150000, here = path.dirname(fileURLToPath(import.meta.url));

test('toMooncake takes 150,000 requests and times them from the first', () => {
  const reqs = Array.from({ length: N }, (_, i) => ({ t: 1000 + i, req: { messages: [{ role: 'user', content: 'hi' }] } }));
  const rows = toMooncake(reqs);
  assert.equal(rows.length, N);
  assert.deepEqual([rows[0].timestamp, rows.at(-1).timestamp], [0, (N - 1) * 1000]);
});

test('import reads a Mooncake trace of 150,000 requests', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-ledger-large-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const f = path.join(dir, 'trace.jsonl'), out = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(f, Array.from({ length: N }, (_, i) => JSON.stringify({ timestamp: i, input_length: 1024, output_length: 16, hash_ids: [i % 50, i] })).join('\n') + '\n');
  execFileSync(process.execPath, [path.join(here, '../tools/harness-ledger.mjs'), 'import', f, '--out', out], { stdio: 'pipe' });
  assert.equal(fs.readFileSync(out, 'utf8').trim().split('\n').length, N);
});
