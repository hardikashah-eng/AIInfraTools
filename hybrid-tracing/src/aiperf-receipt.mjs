import { createHash } from 'node:crypto';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const nonnegative = value => Number.isFinite(value) && value >= 0;
const validRunId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{16,128}$/.test(value);

function provenance(schedule, manifestBytes, sha256) {
  if (manifestBytes == null) return 'unverified';
  let manifest;
  try { manifest = JSON.parse(String(manifestBytes)); } catch { throw new Error('invalid run manifest JSON'); }
  if (manifest?.schemaVersion !== 1 || manifest.phase !== 'profiling' || !validRunId(manifest.runId)) {
    throw new Error('expected a version 1 profiling run manifest');
  }
  if (schedule.schemaVersion !== 2 || manifest.runId !== schedule.runId || schedule.phase !== manifest.phase) {
    throw new Error('run manifest does not match the arrival ledger run and phase');
  }
  if (manifest.arrivalsSha256 !== sha256.arrivals || manifest.profileSha256 !== sha256.profile) {
    throw new Error('run manifest does not match the supplied arrival ledger and profile bytes');
  }
  return 'capture-bound';
}

function key(row) {
  if (![row?.session_num, row?.turn_index].every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  return `${row.session_num}:${row.turn_index}`;
}

// Count scheduled turns, not just turns that made it to the profile export.
export function aiperfReceipt(scheduleBytes, profileBytes, sloMs, manifestBytes) {
  if (!nonnegative(sloMs) || sloMs === 0) throw new Error('--slo-ms must be positive');
  const schedule = JSON.parse(String(scheduleBytes));
  if (![1, 2].includes(schedule?.schemaVersion) || !Array.isArray(schedule.arrivals) || !schedule.arrivals.length) {
    throw new Error('expected a non-empty version 1 or 2 arrivals ledger');
  }
  if (schedule.schemaVersion === 2 && (!validRunId(schedule.runId) || schedule.phase !== 'profiling')) {
    throw new Error('expected a run ID and profiling phase in the version 2 arrival ledger');
  }
  const sha256 = { arrivals: digest(scheduleBytes), profile: digest(profileBytes) };
  const runProvenance = provenance(schedule, manifestBytes, sha256);
  const arrivals = new Set();
  for (const row of schedule.arrivals) {
    const id = key(row);
    if (!id || !nonnegative(row.scheduledMs) || arrivals.has(id)) throw new Error('invalid or duplicate scheduled arrival');
    arrivals.add(id);
  }
  const outcomes = new Map();
  let warmup = 0, unmatched = 0;
  String(profileBytes).split(/\r?\n/).forEach((line, index) => {
    if (!line.trim()) return;
    let row;
    try { row = JSON.parse(line); } catch { throw new Error(`invalid profile JSONL at line ${index + 1}`); }
    const metadata = row?.metadata;
    if (metadata?.benchmark_phase === 'warmup') { warmup++; return; }
    const id = key(metadata);
    if (metadata?.benchmark_phase !== 'profiling' || !arrivals.has(id)) { unmatched++; return; }
    if (outcomes.has(id)) { outcomes.set(id, 'ambiguous'); return; }
    const ttft = row.metrics?.time_to_first_token;
    outcomes.set(id, row.error != null || metadata.was_cancelled === true ? 'error'
      : ttft?.unit !== 'ms' || !nonnegative(ttft.value) ? 'unknown'
        : ttft.value <= sloMs ? 'qualifying' : 'overTarget');
  });
  const counts = { qualifying: 0, overTarget: 0, error: 0, unknown: 0, ambiguous: 0, absent: arrivals.size - outcomes.size };
  for (const outcome of outcomes.values()) counts[outcome]++;
  const rowCoverage = counts.absent || counts.ambiguous || counts.unknown || unmatched ? 'incomplete' : 'complete';
  const bound = runProvenance === 'capture-bound';
  const coverage = bound ? rowCoverage : 'unverified';
  return {
    schemaVersion: 2,
    evidenceClass: 'aiperf-profile',
    sha256: { ...sha256, ...(bound ? { runManifest: digest(manifestBytes) } : {}) },
    provenance: runProvenance,
    metric: 'client TTFT from dispatch (not scheduled arrival)',
    sloMs,
    offered: arrivals.size,
    counts,
    warmup,
    unmatched,
    coverage,
    confirmedAttainment: bound ? counts.qualifying / arrivals.size : null,
    placement: {
      status: 'withheld',
      reason: !bound ? 'files are not bound to one run by a capture manifest'
        : coverage === 'incomplete' ? 'incomplete or ambiguous evidence' : 'single-run receipt; compare matched routes before recommending placement',
    },
  };
}
