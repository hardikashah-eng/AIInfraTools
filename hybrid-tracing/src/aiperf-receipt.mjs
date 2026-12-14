import { createHash } from 'node:crypto';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const nonnegative = value => Number.isFinite(value) && value >= 0;

function key(row) {
  if (![row?.session_num, row?.turn_index].every(value => Number.isSafeInteger(value) && value >= 0)) return null;
  return `${row.session_num}:${row.turn_index}`;
}

// Count scheduled turns, not just turns that made it to the profile export.
export function aiperfReceipt(scheduleBytes, profileBytes, sloMs) {
  if (!nonnegative(sloMs) || sloMs === 0) throw new Error('--slo-ms must be positive');
  const schedule = JSON.parse(String(scheduleBytes));
  if (schedule?.schemaVersion !== 1 || !Array.isArray(schedule.arrivals) || !schedule.arrivals.length) {
    throw new Error('expected a non-empty version 1 arrivals ledger');
  }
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
  const coverage = counts.absent || counts.ambiguous || counts.unknown || unmatched ? 'incomplete' : 'complete';
  return {
    schemaVersion: 1,
    evidenceClass: 'aiperf-profile',
    sha256: { arrivals: digest(scheduleBytes), profile: digest(profileBytes) },
    metric: 'client TTFT from dispatch (not scheduled arrival)',
    sloMs,
    offered: arrivals.size,
    counts,
    warmup,
    unmatched,
    coverage,
    confirmedAttainment: counts.qualifying / arrivals.size,
    placement: {
      status: 'withheld',
      reason: coverage === 'incomplete' ? 'incomplete or ambiguous evidence' : 'single-run receipt; compare matched routes before recommending placement',
    },
  };
}
