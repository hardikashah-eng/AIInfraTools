// Bounded, normalized snapshots for investigations without a server.
// This is an explicit local export, not an authenticated API or a redaction tool.
import { KINDS, validate } from '../schema.mjs';

export const SNAPSHOT_MAX_BYTES = 10 * 1024 * 1024;
export const SNAPSHOT_MAX_RECORDS = 50000;
export function snapshotRecords(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (value.version !== undefined && value.version !== 1) ||
      !value.records || typeof value.records !== 'object' || Array.isArray(value.records)) {
    throw new Error('Expected a FleetOps JSON snapshot with a records object (version 1).');
  }
  let count = 0;
  for (const [kind, rows] of Object.entries(value.records)) {
    if (!Object.hasOwn(KINDS, kind) || !Array.isArray(rows)) throw new Error('Unknown dataset or invalid records: ' + kind);
    count += rows.length;
    if (count > SNAPSHOT_MAX_RECORDS) throw new Error('Snapshot exceeds 50,000 records; export a smaller time range.');
    for (let i = 0; i < rows.length; i++) {
      const problems = validate(kind, rows[i]);
      if (problems.length) throw new Error(kind + ' record ' + (i + 1) + ': ' + problems.join('; '));
    }
  }
  if (!count) throw new Error('Snapshot contains no records.');
  return value.records;
}

export function makeSnapshot(store, from, to) {
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) throw new Error('Specify a valid --from and --to (UTC), with from before to.');
  const records = Object.create(null);
  let count = 0, bytes = 0;
  // Count serialized bytes conservatively (UTF-8 upper bound for non-ASCII).
  for (const kind of Object.keys(KINDS)) {
    for (const r of store.scan(kind, { from: from - 1e-6, to })) {
      if (r.t < from || r.t >= to) continue;
      if (++count > SNAPSHOT_MAX_RECORDS) throw new Error('Snapshot exceeds 50,000 records; export a smaller time range.');
      bytes += 3 * JSON.stringify(r).length + 1;
      if (bytes > SNAPSHOT_MAX_BYTES) throw new Error('Snapshot may exceed 10 MiB; export a smaller time range.');
      (records[kind] ||= []).push(r);
    }
  }
  const snapshot = { version: 1, from, to, records };
  snapshotRecords(snapshot);
  return snapshot;
}
