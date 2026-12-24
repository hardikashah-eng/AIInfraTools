// fleetops CLI: calibrate (see ../fleetops.mjs for the entry point and dispatch)
import fs from 'node:fs';
import * as Calib from '../../src/calibrate.mjs';
import { J, OUT, say, read, time, pc, errs, usageError } from './common.mjs';
import { HELP } from './help.mjs';

// --every SECONDS for `calibrate serving`. Node.js runs an interval whose delay is NaN, below 1 ms or above
// 2,147,483,647 ms (2^31 - 1) every 1 ms instead (nodejs.org/api/timers.html, setTimeout: "When delay is larger than
// 2147483647 or less than 1 or NaN, the delay will be set to 1"), so `--every 0`, `--every abc` or `--every 3000000`
// re-fitted and appended calibration records about a thousand times a second until the disk filled. The window is
// taken in whole seconds (Math.floor(Date.now() / 1000)), so a re-fit sooner than 1 s fits the same window again:
// 1 s is the floor. The ceiling is 2,147,483 s (about 24.8 days), the longest whole-second delay Node.js keeps.
export const EVERY_MIN_S = 1;
export const EVERY_MAX_S = Math.floor((2 ** 31 - 1) / 1000);
export function everySeconds(v) {
  const s = v === true ? NaN : Number(v);
  if (Number.isFinite(s) && s >= EVERY_MIN_S && s <= EVERY_MAX_S) return { seconds: s };
  return { error: `--every takes the seconds between re-fits, from ${EVERY_MIN_S} to ${EVERY_MAX_S} (about 24.8 days), such as 3600 for hourly; got ${v === true ? 'no value' : JSON.stringify(String(v))}` };
}

// --now and --isl for every calibrate command, checked before anything is fitted, written or appended. Each went
// through `+v` unchecked with exit 0: a bare `--now` was `+true`, 1, so the profile's generatedAt and every calibration
// and drift record's t was 1970-01-01T00:00:01Z (filed under calibration/1970-01-01.jsonl); `--now 2026-12-01` was
// NaN, written as generatedAt null, and the store refused each record (t not a number) without a word, so the profile
// file was written and nothing was recorded. A bare `--isl` assumed a mean input of 1 token; `--isl abc` sized every
// benchmark at "mean input NaN tokens" and "Infinity" GPUs. --now takes epoch seconds, as `fleetops power --now` does.
const NUM = /^\d+(?:\.\d+)?$/, got = v => (v === true ? 'no value' : `got ${JSON.stringify(String(v))}`);
const CALIBRATE_FLAGS = [
  ['now', v => NUM.test(v), 'epoch seconds, such as 1795154400'],
  ['isl', v => NUM.test(v) && +v > 0, 'the mean input length in tokens, above 0, such as 300'],
];
export function calibrateFlagError(o) {
  for (const [k, ok, want] of CALIBRATE_FLAGS) if (o[k] !== undefined && (o[k] === true || !ok(String(o[k])))) return `--${k} takes ${want} (${got(o[k])})`;
  return null;
}

export async function calibrate(store, cmd, o) {
  const bad = calibrateFlagError(o); if (bad) throw usageError(`fleetops calibrate${cmd ? ` ${cmd}` : ''}: ${bad}`);
  const now = o.now ? +o.now : Math.floor(Date.now() / 1000);
  const writeProfile = p => { if (o.profile && o.profile !== true) { fs.writeFileSync(o.profile, JSON.stringify(p, null, 1)); say(`profile written to ${o.profile}`); } };
  if (cmd === 'benchmarks') {
    const r = Calib.calibrateBenchmarks(store, { islMean: o.isl ? +o.isl : 300, fleetscope: !o['no-fleetscope'], now });
    store.append('calibration', r.records);
    writeProfile(r.profile);
    if (J) { Object.assign(OUT, r); return; }
    say(`Inference Sizer: GPUs predicted for each benchmark's measured load, before and after calibration (mean input ${r.profile.assumptions.islMean} tokens assumed)`);
    for (const x of r.runs) say(x.sizer.error ? `  ${x.system}: ${x.sizer.error}` : `  ${x.system}: used ${x.sizer.measuredGpus}; spec-sheet model ${x.sizer.before} (${pc(x.sizer.errBefore)}) → calibrated ${x.sizer.after} (${pc(x.sizer.errAfter)})${x.sizer.capped.length ? `; at the ceiling: ${x.sizer.capped.join(', ')}` : ''}`);
    if (!o['no-fleetscope']) {
      say('FleetScope: one pool at the benchmark\'s load');
      for (const x of r.runs) if (x.fleetscope) say(x.fleetscope.error ? `  ${x.system}: ${x.fleetscope.error}` : `  ${x.system}: before ${errs(x.fleetscope.before)}\n    fitted prefill ×${x.fleetscope.calib.prefill}, decode ×${x.fleetscope.calib.decode}: ${x.fleetscope.pass ? 'within the bar' : `not within the bar (${x.fleetscope.diagnosis})`}; after ${errs(x.fleetscope.after)}`);
    }
    if (r.heldOut.length) say('Held out (low-latency runs, checked against the profile fitted on the same system):');
    for (const h of r.heldOut) {
      if (h.sizerCalibrated) say(`  ${h.system} ${h.model}: sizer spec-sheet ${h.sizerSpecSheet.predicted} GPUs (${pc(h.sizerSpecSheet.err)}), calibrated ${h.sizerCalibrated.predicted} (${pc(h.sizerCalibrated.err)}) vs ${h.sizerCalibrated.measuredGpus} used`);
      if (h.fleetscopeCalibrated) say(`    FleetScope spec-sheet ${errs(h.fleetscopeSpecSheet.rows)}\n    FleetScope calibrated ${errs(h.fleetscopeCalibrated.rows)}`);
    }
    return;
  }
  const graphFile = o.graph && o.graph !== true ? o.graph : null;
  if (!graphFile) throw new Error('--graph FILE (a FleetScope graph: "Copy graph JSON" in the editor)');
  const graph = JSON.parse(read(graphFile));
  if (cmd === 'serving') {
    // a usage error (exit 2) before the first fit, so no calibration record is written
    const every = o.every === undefined ? null : everySeconds(o.every);
    if (every && every.error) { if (J) console.log(JSON.stringify({ error: every.error })); else console.error('error: ' + every.error); process.exitCode = 2; return; }
    const run = () => {
      const t = Math.floor(Date.now() / 1000), to = time(o.to) ?? (every ? t : undefined), from = time(o.from) ?? (every ? t - 86400 : undefined);
      const r = Calib.calibrateServing(store, graph, { from, to, holdout: o.holdout ? +o.holdout : 0, now: o.now ? +o.now : t });
      store.append('calibration', r.records);
      writeProfile(r.profile);
      if (o['graph-out'] && o['graph-out'] !== true) fs.writeFileSync(o['graph-out'], JSON.stringify(Calib.applyToGraph(graph, r.profile).graph, null, 1));
      if (J) { Object.assign(OUT, r); return; }
      for (const p of r.pools) say(p.skipped ? `  ${p.name}: ${p.skipped}` : `  ${p.name}: prefill ×${p.calib.prefill}, decode ×${p.calib.decode} — ${p.pass ? 'within the bar' : `not within the bar (${p.diagnosis})`}\n    fit: ${errs(p.after)}${p.heldOut ? `\n    held out: ${errs(p.heldOut.rows)} — ${p.heldOut.pass ? 'pass' : 'fail'}` : ''}`);
    };
    run();
    if (every) { say(`re-fitting every ${every.seconds} s`); setInterval(() => { try { run(); } catch (e) { console.error(e.message); } }, every.seconds * 1000); }
    return;
  }
  if (cmd === 'drift') {
    if (!o.profile || o.profile === true) throw new Error('--profile FILE');
    const d = Calib.driftCheck(store, graph, JSON.parse(read(o.profile)), { from: time(o.from), to: time(o.to), now });
    store.append('drift', d);
    if (J) OUT.drift = d; else for (const x of d) say(`  ${x.pool}: ${x.drifted ? 'DRIFT' : 'ok'} — ${x.why}`);
    if (o['fail-on-drift'] && d.some(x => x.drifted)) process.exitCode = 3;
    return;
  }
  if (cmd === 'apply') {
    if (!o.profile || !o.out) throw new Error('--profile FILE --out FILE');
    const r = Calib.applyToGraph(graph, JSON.parse(read(o.profile)));
    fs.writeFileSync(o.out, JSON.stringify(r.graph, null, 1));
    if (J) OUT.applied = r.applied; else say(`multipliers written for ${r.applied.join(', ') || 'no pools (no profile entries match the graph)'} → ${o.out}`);
    return;
  }
  throw new Error(`unknown: calibrate ${cmd}\n\n${HELP}`);
}
