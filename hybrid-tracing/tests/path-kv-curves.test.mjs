import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { analyzeKvCurves } from '../src/path-kv-curves.mjs';
const opts={sloMs:100,minPairs:1};
const splits=['discovery','heldout'];
const rowSet=(bytes,split,winner='move',route='sd-east')=>['move','recompute','colocate'].map(strategy=>({
  route,bytes,split,cohort:'same',pairId:`${route}-${bytes}-${split}`,strategy,outcome:'success',
  ttftMs:strategy===winner?50:75,costUsd:strategy===winner?1:2,
}));
const bins=(bytes,winner)=>splits.flatMap(s=>rowSet(bytes,s,winner));
test('brackets only adjacent observed payloads confirmed on a disjoint holdout',()=>{
  const report=analyzeKvCurves([...bins(200,'recompute'),...bins(100,'move')],opts).curves[0];
  assert.equal(report.verdict,'confirmed_observed_bracket');
  assert.deepEqual(report.bracket,{lowerBytes:100,upperBytes:200,lowerWinner:'move',upperWinner:'recompute'});
  assert.equal(report.points[0].heldout.strategies.move.p99SuccessfulTtftMs,50);
  assert.equal(report.points[0].heldout.strategies.move.costPerSloRequestUsd,1);
});
test('withholds when incomplete, unpaired or contradicted by heldout',()=>{
  const point = rows=>analyzeKvCurves(rows,opts).curves[0];
  assert.match(point(bins(100).slice(0,3)).verdict,/withheld/);
  assert.match(point(bins(100).slice(0,-1)).verdict,/withheld/);
  assert.equal(point([...rowSet(100,'discovery'),...rowSet(100,'heldout','recompute')]).points[0].note,'heldout_disagrees');
  assert.equal(point([...bins(100),...bins(200,'recompute'),...bins(300)]).verdict,'withheld_nonmonotone_or_reversed');
  assert.equal(point(bins(100)).verdict,'no_observed_crossover');
  assert.equal(point(bins(100,'colocate')).points[0].heldout.gaps[0],'equal_cost_and_latency');
  assert.ok(point(bins(100).map(r=>({...r,ttftMs:101}))).points[0].heldout.gaps.includes('neither_strategy_meets_slo'));
  assert.equal(analyzeKvCurves([...bins(100),...rowSet(200,'heldout','move','other')],opts).curves.length,2);
});
test('rejects ambiguous grouping instead of blending unlike runs',()=>{
  assert.throws(()=>analyzeKvCurves(null,opts),/array/);
  assert.throws(()=>analyzeKvCurves([{bytes:1}],opts),/route/);
  const rows=bins(100);
  assert.throws(()=>analyzeKvCurves([...rows,{...rows[0],split:'heldout'}],opts),/reused/);
  assert.throws(()=>analyzeKvCurves([...rows,{...rows[0],pairId:'new',cohort:'other'}],opts),/multiple/);
});
test('public CLI emits curves while leaving existing kv report fields alone',()=>{
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'kv-curve-'));
  try {
    const file=path.join(temp,'sample.json');
    fs.writeFileSync(file,JSON.stringify({kvCurve:{samples:[...bins(100),...bins(200,'recompute')],options:opts}}));
    const run=spawnSync(process.execPath,['bin/aiinfra.mjs','hybrid','diagnose','--input',file],
      {cwd:new URL('../..',import.meta.url),encoding:'utf8'});
    assert.equal(run.status,0,run.stderr);
    const out=JSON.parse(run.stdout);
    assert.equal(out.kv,null);
    assert.equal(out.kvCurve.curves[0].bracket.upperBytes,200);
  } finally {fs.rmSync(temp,{recursive:true,force:true});}
});
