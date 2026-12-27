// Datadog payloads are measured in the bytes that are posted (UTF-8), not in JS string length (UTF-16 code units).
// Datadog's POST /api/v2/series takes at most 500 KB (512000 bytes) a payload,
// https://docs.datadoghq.com/api/latest/metrics/submit-metrics/. ddTag keeps letters of any script (\p{L}), so a
// CJK entity id reaches the tags at 3 UTF-8 bytes a character; before this fix such payloads came out near 1 MB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toDatadog, DD_MAX_BYTES } from '../src/findings-metrics.mjs';

const T = 1797811200; // 2026-12-21T00:00:00Z
const bytes = p => Buffer.byteLength(JSON.stringify(p), 'utf8');
const rows = (n, id) => Array.from({ length: n }, (_, i) => ({ command: 'fleetops qos', severity: 'high', entityType: 'node', entityId: `${id}-${i}`, value: 1 }));

test('payloads with non-ASCII tags stay under 512000 UTF-8 bytes', () => {
  // 4,000 nodes named in Japanese (東京 = Tokyo, 計算ノード = compute node): about 190 bytes of tag each.
  const ps = toDatadog({ rows: rows(4000, '東京-計算ノード-ラック' + 'あ'.repeat(30)), runs: [] }, { at: T });
  assert.ok(ps.length > 1, 'split into several payloads');
  for (const p of ps) assert.ok(bytes(p) <= DD_MAX_BYTES, `payload of ${bytes(p)} bytes is over ${DD_MAX_BYTES}`);
  assert.equal(ps.reduce((n, p) => n + p.series.length, 0), 4000, 'every series is kept');
});

test('the byte count is exact: a batch is closed only when one more series would cross the limit', () => {
  const ps = toDatadog({ rows: rows(4000, 'ノード' + 'い'.repeat(40)), runs: [] }, { at: T });
  for (let i = 0; i < ps.length - 1; i++) {
    const next = ps[i + 1].series[0];
    assert.ok(bytes(ps[i]) + Buffer.byteLength(JSON.stringify(next), 'utf8') + 1 > DD_MAX_BYTES, `payload ${i} closed early`);
  }
});

test('ASCII-only payloads split exactly as before (bytes equal string length)', () => {
  const ps = toDatadog({ rows: rows(6000, 'node-' + 'a'.repeat(120)), runs: [] }, { at: T });
  for (const p of ps) { const s = JSON.stringify(p); assert.equal(Buffer.byteLength(s, 'utf8'), s.length); assert.ok(s.length <= DD_MAX_BYTES); }
  assert.ok(ps.length > 1);
});
