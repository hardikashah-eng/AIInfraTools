import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemStore } from '../src/memstore.mjs';
import { scopedStore } from '../src/query/scoped-store.mjs';
import { answer } from '../src/query/handle.mjs';
import { loadRecords } from '../src/query/load.mjs';
import { fleet, T0 } from '../examples/query/generate.mjs';
import { bundle } from '../build-infrascry.mjs';
import vm from 'node:vm';

const make = () => { const m = new MemStore(); loadRecords(m, fleet()); return m; };
const post = (store, route, body) => { const r = answer(store, 'POST', '/api/fleet-query' + route, JSON.stringify(body)); return { status: r.status, body: JSON.parse(r.body) }; };
const scope = { from: T0+3600, to: T0+7200, servingRegion: 'eu-west', serviceType: 'chat', pool: 'chat-eu' };
const text = 'FROM serving | SINCE 1d | SUMMARIZE n = count() BY pool';
test('selected dates and all dimensions constrain root rows before aggregation; exclusive end', () => {
  const m = make(), r = post(m, '', { query: text, scope });
  assert.equal(r.status, 200);
  const expected = [...m.scan('serving', { from: scope.from-1, to: scope.to })].filter(x=>x.t>=scope.from && x.t<scope.to && x.region==='eu-west' && x.serviceType==='chat' && x.pool==='chat-eu').length;
  assert.deepEqual(r.body.rows,[{pool:'chat-eu',n:expected}]);
  assert.deepEqual(r.body.scope, scope);
  assert.equal(r.body.coverage.from, scope.from);
  assert.equal(r.body.coverage.to, scope.to);
  assert.equal(r.body.clock.from, 'selected range');
  const plan=post(m,'',{query:text,scope,explain:true});
  assert.equal(plan.status,200);assert.deepEqual(plan.body.scope,scope);assert.equal(plan.body.window.to,scope.to);
});
test('Ask, saved queries and bundled browser engine use the same scoped records and timestamps', () => {
  const m=make(), ask=post(m,'/ask',{question:'What is the TTFT?',scope});
  assert.equal(ask.status,200);
  assert.ok(ask.body.interpretation.some(x=>x.includes('selected range')));
  for (const r of ask.body.runs) {
    assert.ok(r.result, r.error);
    const manual=post(m,'',{query:r.tree,scope});
    assert.deepEqual(r.result.rows,manual.body.rows);
    assert.equal(r.result.coverage.from,scope.from);
    assert.equal(r.result.coverage.to,scope.to);
  }
  const saved=post(m,'/saved',{name:'pools_over_ttft',params:{target_s:0.1},scope});
  assert.equal(saved.status,200);assert.ok(saved.body.rows.every(x=>x.pool==='chat-eu'));
  const win={};vm.runInNewContext(bundle(),{window:win,URL,structuredClone,Date,Math,JSON,Object,Array,Number,String,Set,Map});
  const r=win.InfrascryEngine.call('POST','/api/fleet-query',JSON.stringify({query:text,scope}));
  assert.equal(r.status,200);
  assert.deepEqual(JSON.parse(r.body).rows,post(m,'',{query:text,scope}).body.rows);
});
test('infrastructure region uses event-time inventory; unknown labels are not counted as matches', () => {
  const m=make();
  const result=post(m,'',{query:'FROM log | SELECT node, code',scope:{from:T0,to:T0+7200,region:'eu-west'}});
  assert.equal(result.status,200);
  assert.ok(result.body.rows.length>0);assert.ok(result.body.rows.every(x=>x.node==='neo-gpu-01'));
  assert.ok(result.body.warnings.some(x=>x.includes('unknown, not zero')));
  const unknown=post(m,'',{query:'FROM gateway | SUMMARIZE n = count()',scope:{servingRegion:'eu-west'}});
  assert.equal(unknown.status,400);assert.match(unknown.body.error,/cannot answer/);
});
test('historical holder scope honors migration; unknown or inferred owners are not selected', () => {
  const m=make(), res=post(m,'',{query:'FROM log | SELECT t,node,code',scope:{from:T0,to:T0+7200,serviceType:'batch'}});
  assert.equal(res.status,200);assert.ok(res.body.rows.length>0);
  assert.ok(res.body.rows.every(x=>x.node==='sd-gpu-01'&&x.t>=T0+3600));
  assert.ok(res.body.warnings.some(x=>x.includes('missing or unverified')));
});
test('ambiguous historical serving regions are excluded instead of assigning requests arbitrarily', () => {
  const m=new MemStore();
  m.append('serving',[{t:T0+10,pool:'shared',region:'us-west'},{t:T0+20,pool:'shared',region:'eu-west'}]);
  m.append('request',[{t:T0+30,pool:'shared',isl:30,osl:40}]);
  const r=post(m,'',{query:'FROM request | SUMMARIZE n = count()',scope:{servingRegion:'eu-west'}});
  assert.equal(r.status,400);assert.match(r.body.error,/verified label/);
});
test('selector metadata and scoped queries respect the token-visible store', () => {
  const m=make(), view=scopedStore(m,{pools:['chat-eu']});
  const choices=post(view,'/scope',{scope:{from:T0,to:T0+10801}});
  assert.equal(choices.status,200);assert.deepEqual(choices.body.values.pool,['chat-eu']);
  assert.deepEqual(choices.body.values.servingRegion,['eu-west']);
  assert.deepEqual(choices.body.values.region,[]);
  const r=post(view,'',{query:text,scope:{pool:'docs-us'}});
  assert.equal(r.status,200);assert.deepEqual(r.body.rows,[]);
});
test('invalid dates and dimensions fail closed', () => {
  const m=make();
  for(const s of [{from:T0,to:T0},{from:'2026-12-01T00:00',to:'2026-12-02T00:00Z'},{from:T0},{region:[]},{unknown:'x'}]) {
    assert.equal(post(m,'',{query:text,scope:s}).status,400);
    assert.equal(post(m,'/scope',{scope:s}).status,400);
  }
});

test('historical Prometheus pull does not merge the same pool across serving regions', async () => {
  const { pullPrometheus } = await import('../src/pull.mjs');
  const m = new MemStore();
  const fetcher = async url => {
    const q = new URL(url).searchParams.get('query');
    assert.match(q,/serving_region/);
    return { status:'success', data:{result:['eu-west','us-west'].map(region=>({metric:{pool:'chat',model_name:'model',serving_region:region,service_type:'chat'},values:[[T0,'1']]}))} };
  };
  const r = await pullPrometheus(m,'http://localhost:9090',{from:T0,to:T0+600,fetcher,device:false,nccl:false});
  assert.equal(r.serving,2);
  assert.deepEqual(m.query('serving').map(x=>x.region).sort(),['eu-west','us-west']);
});
