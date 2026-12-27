// CSV importers read RFC 4180 (https://www.rfc-editor.org/rfc/rfc4180, section 2): a field in double quotes may hold
// commas, doubled quotes and line breaks, and any field may be quoted. Files like that come from spreadsheets, CMDB
// exports, pandas/DuckDB when a value needs quoting, and PowerShell's Export-Csv, which quotes every field. A UTF-8
// byte order mark comes from Excel's "CSV UTF-8" and from Export-Csv -Encoding UTF8 in Windows PowerShell.
// The rows are synthetic, with the columns of each source's real files (the fixtures next to this file).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Pub from '../src/adapters/public.mjs';
import * as R from '../src/adapters/rcaeval.mjs';
import * as Philly from '../src/adapters/philly.mjs';
import * as Topo from '../src/adapters/topology.mjs';
import { csvRecords, csvRows } from '../src/adapters/openrca.mjs';

const quoteAll = rows => rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n') + '\r\n';
const ACME_HEAD = ['job_id', 'user', 'node_num', 'gpu_num', 'cpu_num', 'mem_per_pod_GB', 'shared_mem_per_pod', 'type', 'state', 'submit_time', 'start_time', 'end_time', 'fail_time', 'stop_time', 'duration', 'queue', 'gpu_time'];
const ACME_ROW = ['j1', 'u1', '8', '64', '960', '1000', '100.0', 'Pretrain', 'NODE_FAIL', '2023-05-17 11:00:58+00:00', '2023-05-17 11:01:08+00:00', '2023-05-17 12:01:16+00:00', '', '', '3608', '10.0', '230912.0'];

test('csvRecords: quoted commas, doubled quotes, line breaks; blank lines skipped; one record across chunks', () => {
  assert.deepEqual([...csvRecords(['a,b,c\r\n"x, y","say ""hi""","two\nlines"\n   \n\n1,,3'])],
    [['a', 'b', 'c'], ['x, y', 'say "hi"', 'two\nlines'], ['1', '', '3']]);
  assert.deepEqual([...csvRecords(['h\n"a', ',b""', '"', ',c\n'])], [['h'], ['a,b"', 'c']], 'a quote split across chunks');
  assert.deepEqual([...csvRows(['\uFEFF"node" ,"rack"\n"n1","r1"\n'])], [{ node: 'n1', rack: 'r1' }], 'the header is trimmed, byte order mark included');
});

test('acme: a quoted comma does not shift the columns, every field may be quoted, a byte order mark keeps job_id', () => {
  const plain = Pub.acme([ACME_HEAD.join(','), ACME_ROW.join(',')].join('\n'));
  assert.equal(plain.length, 1);
  const comma = Pub.acme([ACME_HEAD.join(','), ['j1', '"u1, team a"', ...ACME_ROW.slice(2)].join(',')].join('\n'));
  assert.deepEqual(comma, [{ ...plain[0], user: 'u1, team a' }]);
  assert.deepEqual(Pub.acme(quoteAll([ACME_HEAD, ACME_ROW])), plain);
  const bom = Pub.acme('\uFEFF' + [ACME_HEAD.join(','), ACME_ROW.join(','), ['j2', ...ACME_ROW.slice(1)].join(',')].join('\n'));
  assert.deepEqual(bom.map(j => j.job), ['acme:j1', 'acme:j2'], 'not acme:undefined for every job');
});

test('azureLlm: a quoted header and quoted fields are read; a missing column is still an error', () => {
  const rows = Pub.azureLlm(quoteAll([['TIMESTAMP', 'ContextTokens', 'GeneratedTokens'], ['2023-11-16 18:15:46.6805900', '374', '44']]), { pool: 'code' });
  assert.deepEqual(rows, [{ t: Date.parse('2023-11-16T18:15:46.680Z') / 1000, pool: 'code', isl: 374, osl: 44, source: 'azure-llm' }]);
  assert.throws(() => Pub.azureLlm('TIMESTAMP,ContextTokens\n2023-11-16 18:15:46,1\n'), /GeneratedTokens/);
  assert.throws(() => Pub.azureLlm(''), /TIMESTAMP/);
});

test('gentd26: a quoted field in the app trace keeps the checkpoint column', () => {
  const head = 'gmt_create,predict_type,predict_status,exec_time_seconds,groupId,prompt_length,negative_prompt_length,num_images_per_prompt,num_inference_steps,checkpoint_model_version_id,num_lora';
  const trace = `${head}\n2025-01-01 00:10:00,"txt2img, hires",SUCCEED,4.5,g1,10,0,1,20,ckpt-7,1\n`;
  const x = Pub.gentd26(n => (n === 'lora_request_trace.csv' ? trace : null));
  const app = x.gateway.filter(r => r.gateway === 'gentd26-app' && r.model !== 'all');
  assert.deepEqual(app.map(r => [r.model, r.requests, r.latencyP50]), [['ckpt-7', 1, 4.5]]);
  assert.deepEqual(x.statuses, { SUCCEED: 1 });
});

test('rcaeval metricsWide: quoted header and values (DuckDB FORCE_QUOTE, PowerShell) are read', () => {
  const recs = R.metricsWide(quoteAll([['time', 'cart_cpu', 'cart_mem'], ['1700000000', '0.5', '10']]));
  assert.deepEqual(recs.map(r => [r.component, r.metric, r.value, r.t]), [['cart', 'cpu', 0.5, 1700000000], ['cart', 'mem', 10, 1700000000]]);
});

test('philly machines: quoted fields are read', () => {
  const inv = Philly.machines(quoteAll([['machineId', 'number of GPUs', 'single GPU mem'], ['m1', '8', ' 24GB']]));
  assert.deepEqual(inv.map(m => [m.node, m.devices, m.deviceMemGB]), [['m1', 8, 24]]);
});

test('racks: a site with a comma stays one value; a quoted header still has its node column', () => {
  const e = Topo.racks('node,rack,site\nn1,r1,"San Jose, CA"\n', { t: 1 });
  assert.deepEqual(e.map(x => x.to), ['rack:r1', 'site:San Jose, CA']);
  assert.deepEqual(Topo.racks(quoteAll([['Node', 'Rack'], ['n1', 'r1']]), { t: 1 }).map(x => [x.from, x.to]), [['n1', 'rack:r1']]);
  assert.throws(() => Topo.racks('', { t: 1 }), /node/);
});
