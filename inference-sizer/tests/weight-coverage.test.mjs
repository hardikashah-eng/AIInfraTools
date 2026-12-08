import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const C = createRequire(import.meta.url)('../src/catalog.js');
const cfg = { _name_or_path:'fixture/partial', vision_config:{}, text_config: {num_hidden_layers:4, hidden_size:2048,
  num_attention_heads:16, num_key_value_heads:4, vocab_size:32000, ngram_vocab_size_base:10000, num_nextn_predict_layers:1} };
const expected = ['n-gram embedding tables', 'vision encoder and projection weights', 'multi-token prediction weights'];

test('known omitted weights survive config import and catalog export', () => {
  const one = C.parseSheet(cfg);
  assert.equal(one.ok, true, one.errors.join(';'));
  const m = one.models[0];
  const same = C.parseSheet(C.makeSheet([], [m])).models[0];
  assert.deepEqual(C.weightCoverage(same), {status:'partial', omissions:expected, verifiedFit:false});
  assert.equal(C.validateModel({ ...m, weightOmissions: 'no' }).ok, false);
  assert.equal(C.weightCoverage({}).status,'estimated');
});

test('actual CLI has partial coverage and never describes the estimate as verified', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'catalog-coverage-'));
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}));
  const input = path.join(dir,'config.json');
  fs.writeFileSync(input,JSON.stringify(cfg));
  const cli = fileURLToPath(new URL('../tools/size.mjs',import.meta.url));
  const run = args => spawnSync(process.execPath,[cli,'--catalog',input,'--model','partial','--gpu','H100',...args],{encoding:'utf8'});
  const json = run(['--json']);
  assert.ok([0,1].includes(json.status),json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).weightCoverage,{status:'partial',omissions:expected,verifiedFit:false});
  assert.match(run([]).stdout,/This is not a verified fit/);
});
