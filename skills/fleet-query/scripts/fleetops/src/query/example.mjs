// The synthetic fleet in examples/query/fleet.json, loaded into a store (fleetops query demo, and the tests).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS } from '../schema.mjs';

export const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../examples/query/fleet.json');
export const EXAMPLE_T0 = Date.parse('2026-12-01T00:00:00Z') / 1000;

export function loadExample(store, file = EXAMPLE) {
  const { records } = JSON.parse(fs.readFileSync(file, 'utf8'));
  const out = {};
  for (const [kind, recs] of Object.entries(records)) if (Object.hasOwn(KINDS, kind)) out[kind] = store.append(kind, recs, { dedupe: true }).written;
  if (typeof store.flush === 'function') store.flush();
  return out;
}
