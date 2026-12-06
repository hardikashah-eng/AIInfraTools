import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importLiteLLM } from '../src/path-litellm.mjs';

const attr = (key, value) => ({key,value:typeof value==='string'?{stringValue:value}:{intValue:String(value)}});
const span = (spanId, parentSpanId, start, end, extra={}) => ({traceId:'t', spanId,parentSpanId,
  startTimeUnixNano:String(start*1e6),endTimeUnixNano:String(end*1e6),...extra});
const gateway = span('gateway','client',2,90,{kind:'SPAN_KIND_SERVER',name:'POST /v1/chat/completions'});
const call = (id,start,end,host,status={}) => span(id,'gateway',start,end,{name:'chat test-model',status,
  attributes:[attr('server.address',host),attr('server.port',443),attr('gen_ai.prompt','DO_NOT_SURFACE')]});
const success = call('ok',55,85,'cloud.example',{code:'STATUS_CODE_OK'});
const failure = call('failed',4,50,'onprem.example',{code:2});
const envelope = (spans,service='litellm') => ({resourceSpans:[{resource:{attributes:[attr('service.name',service)]},scopeSpans:[{spans}]}]});
const sites = {'onprem.example:443':'on-prem','cloud.example':'cloud'};

test('native OTLP keeps retries and fallback separate without fabricating timings',()=>{
  const nested = {...call('nested',8,40,'wrong.example'),parentSpanId:'failed'};
  const {requests,checks,next}=importLiteLLM([envelope([success,nested,failure,gateway])],{sites});
  assert.deepEqual(requests[0].attempts.map(a=>[a.site,a.outcome,a.elapsedMs]),
    [['on-prem','failed',46],['cloud','succeeded',30]]);
  assert.equal(checks.orderedFallbacks,1);
  assert.equal(checks.engineFirstContent,0);
  assert.equal(requests[0].clientFirstContentMs,null);
  assert.ok(next.some(n=>n.includes('independently')));
  assert.doesNotMatch(JSON.stringify(requests),/DO_NOT_SURFACE|example/);
});
test('only accept successful attempt evidence, detect overlap, no retroactive attribution',()=>{
  const unknown = call('unknown',24,60,'unmapped.example');
  const result=importLiteLLM([envelope([gateway,failure,unknown])],{sites});
  assert.equal(result.requests[0].ordered,false);
  assert.equal(result.requests[0].attempts[1].outcome,'unknown');
  assert.equal(result.checks.unmappedAttempts,1);
  assert.equal(result.checks.orderedFallbacks,0);
  assert.match(result.next.join(' '),/finish reasons/);
  assert.equal(importLiteLLM([envelope([{...gateway,spanId:'other'},gateway])]).checks.ambiguousTraces,1);
  assert.equal(importLiteLLM([envelope([gateway])]).checks.gatewayRequests,1);
  assert.throws(()=>importLiteLLM([], {sites:{x:1}}),/map/);
});
test('cross-batch duplicate span IDs are idempotent or ambiguous, independent of batch order',()=>{
  const base = envelope([gateway,success,failure]);
  const duplicate = importLiteLLM([base,structuredClone(base)],{sites});
  assert.deepEqual(duplicate,importLiteLLM([base],{sites}));
  const unrelated = envelope([{...gateway,traceId:'unrelated'}]);
  for (const conflict of [
    envelope([gateway],'another'),
    envelope([{...success,parentSpanId:'different'}]),
    envelope([{...success,status:{code:2}}]),
  ]) for (const batches of [[base,conflict],[conflict,base]]) {
    const out = importLiteLLM([...batches,unrelated],{sites});
    assert.deepEqual(out.requests.map(r=>r.id),['unrelated']);
    assert.equal(out.checks.ambiguousTraces,1);
    assert.equal(out.checks.ignoredTraces,0);
    assert.match(out.next.join(' '),/conflicting records/);
  }
});
test('explicit streaming observations preserve measured partial timings',()=>{
  const observed = name => [{name:'aiinfra.first_content',timeUnixNano:'62000000'}];
  const client = span('client','',1,90,{events:observed(),attributes:[attr('aiinfra.path.role','request')]});
  const engine = span('engine','ok',60,90,{events:observed(),attributes:[attr('aiinfra.path.role','engine'),attr('aiinfra.path.queue_ms',0)]});
  const last={...success,status:undefined,attributes:[...success.attributes,attr('aiinfra.path.delivery_ms',3),
    {key:'gen_ai.response.finish_reasons',value:{arrayValue:{values:[{stringValue:'tool_calls'}]}}}]};
  const {requests,checks}=importLiteLLM([envelope([gateway,failure,last]),envelope([client,engine],'stream-probe')],{sites});
  assert.equal(checks.deliveryTiming,1);
  assert.equal(requests[0].clientFirstContentMs,61);
  assert.equal(requests[0].attempts[1].engineFirstContentMs,2);
  assert.equal(requests[0].attempts[1].queueMs,0);
  assert.equal(requests[0].attempts[1].outcome,'succeeded');
});
test('doctor and preset work via installed entry point shape',()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'native-otel-'));
  try {
    const input=path.join(tmp,'otlp.json'), map=path.join(tmp,'sites.json');
    fs.writeFileSync(input,JSON.stringify(envelope([gateway,success,failure])));
    fs.writeFileSync(map,JSON.stringify(sites));
    const command=(args)=>spawnSync(process.execPath,['bin/aiinfra.mjs','hybrid',...args,'--input',input,'--sites',map],
      {cwd:new URL('../..',import.meta.url),encoding:'utf8'});
    const doctor=command(['doctor']);
    assert.equal(doctor.status,0,doctor.stderr);
    assert.match(doctor.stdout,/on-prem \[failed\] → cloud \[succeeded\]; diagnosis: unknown/);
    const out=command(['diagnose','--preset','litellm-v2']);
    assert.equal(out.status,0,out.stderr);
    assert.equal(JSON.parse(out.stdout).preflight.checks.orderedFallbacks,1);
  } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
});
