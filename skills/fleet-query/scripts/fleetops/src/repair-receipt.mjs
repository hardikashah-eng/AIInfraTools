// Re-import supplied normalized records only. A receipt describes those inputs,
// not completeness of historical telemetry whose original inputs are unavailable.
import fs from 'node:fs';
import { KINDS, validate } from './schema.mjs';

export function repairReceipt(store, kind, files) {
  if (!KINDS[kind]) throw new Error(`unknown kind "${kind}"`);
  if (!files.length) throw new Error('give at least one normalized JSONL input');
  const rows = new Map(), unavailable = [];
  let invalid = 0;
  for (const file of files) {
    if (!fs.existsSync(file)) { unavailable.push(file); continue; }
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(x => x.trim())) {
      try {
        const r = JSON.parse(line);
        if (validate(kind, r).length) { invalid++; continue; }
        rows.set(JSON.stringify(r), r);
      } catch { invalid++; }
    }
  }
  const partitions = new Map();
  for (const [identity, row] of rows) {
    const day = new Date(row.t * 1000).toISOString().slice(0, 10);
    if (!partitions.has(day)) partitions.set(day, new Set());
    partitions.get(day).add(identity);
  }
  const appended = store.append(kind, rows.values(), { dedupe: true });
  const days = [];
  for (const [day, expected] of partitions) {
    const records = store.readDay(kind, day);
    const counts = new Map();
    for (const row of records) {
      const identity = JSON.stringify(row);
      if (expected.has(identity)) counts.set(identity, (counts.get(identity) || 0) + 1);
    }
    days.push({ day, expected: expected.size, verified: counts.size,
      duplicates: [...counts.values()].reduce((n, c) => n + c - 1, 0) });
  }
  const verified = days.reduce((n, d) => n + d.verified, 0);
  const duplicates = days.reduce((n, d) => n + d.duplicates, 0);
  return { kind, written: appended.written, skipped: appended.skipped,
    expected: rows.size, verified, duplicates, invalid: invalid + appended.invalid,
    unavailable, days, suppliedCoverage: unavailable.length || invalid || !rows.size ? 'unknown' :
      verified === rows.size && !duplicates && !appended.invalid ? 'verified' : 'incomplete',
    historicalCompleteness: 'unknown' };
}
