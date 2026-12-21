import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeDemand, apiCostPerRequest, onDemandCount, simulate, strategies, plan, litellmConfig } from '../src/spill.mjs';
import { parseYaml } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'spill', ...args], { encoding: 'utf8', cwd: ROOT });
const api = { name: 'api', inPerMtok: 1, outPerMtok: 2 };
const gpu = { name: 'cloud', rpsPerReplica: 10, gpusPerReplica: 4, pricePerGpuHour: 2, reservedPricePerGpuHour: 1.5, startupMin: 0, minHours: 1 };

test('demand series: ISO times, hours, a bad series', () => {
  assert.deepEqual(normalizeDemand([{ time: '2026-01-01T01:00:00Z', rps: 2 }, { time: '2026-01-01T00:00:00Z', rps: 1 }, { time: '2026-01-01T02:00:00Z', rps: 'x' }]), { dt: 1, rps: [1, 2] });
  assert.deepEqual(normalizeDemand([{ hour: 0, rps: 1 }, { hour: 0.25, rps: 3 }]), { dt: 0.25, rps: [1, 3] });
  assert.throws(() => normalizeDemand([{ rps: 1 }]), /at least two/);
  assert.throws(() => normalizeDemand([{ t: 5, rps: 1 }, { t: 5, rps: 2 }]), /duplicate/);
});

test('on-demand counts: whole replicas when cheaper than the API, and the remainder when worth it', () => {
  // a replica-hour costs 8; the API costs 1 per request-hour of load (so a replica's full load of 10 costs 10)
  assert.equal(onDemandCount(25, 10, 8, 1), 2, '5 req/s left over costs 5 at the API, less than a replica');
  assert.equal(onDemandCount(29, 10, 8, 1), 3);
  assert.equal(onDemandCount(25, 10, 20, 1), 0, 'replicas dearer than the API at full load');
  assert.equal(onDemandCount(0, 10, 8, 1), 0);
});

test('the simulation: on-prem first, reserved, on-demand with startups and minimum runs, the API last', () => {
  const isl = 1e6, osl = 0; // 1 per request at the API
  assert.equal(apiCostPerRequest(api, isl, osl), 1);
  const only = simulate({ demand: [5, 15, 5], dt: 1, onpremRps: 10, api, isl, osl });
  assert.equal(only.apiReq, 5 * 3600); assert.equal(only.total, 5 * 3600); assert.equal(only.overflowHours, 1);
  const od = simulate({ demand: [5, 30, 5], dt: 1, onpremRps: 10, gpu, api, isl, osl });
  assert.equal(od.peakOnDemand, 2); assert.equal(od.apiReq, 0); assert.equal(od.onDemandCost, 2 * 8);
  // an 8 h minimum run keeps paying after the spike
  const min = simulate({ demand: [30, 5, 5], dt: 1, onpremRps: 10, gpu: Object.assign({}, gpu, { minHours: 8 }), api, isl, osl });
  assert.equal(min.onDemandCost, 3 * 2 * 8);
  // a 30 min startup leaves half the first hour to the API
  const st = simulate({ demand: [30], dt: 1, onpremRps: 10, gpu: Object.assign({}, gpu, { startupMin: 30 }), api, isl, osl });
  assert.equal(st.apiReq, 10 * 3600); assert.equal(st.replicaStarts, 2);
  const res = simulate({ demand: [30, 30], dt: 1, onpremRps: 10, gpu, reserved: 2, api, isl, osl });
  assert.equal(res.reservedCost, 2 * 2 * 1.5 * 4); assert.equal(res.onDemandCost, 0);
  assert.equal(simulate({ demand: [100], dt: 1, onpremRps: 0, gpu: Object.assign({}, gpu, { maxReplicas: 1 }), api, isl, osl }).peakOnDemand, 1);
  assert.equal(simulate({ demand: [10], dt: 1, onpremRps: 10, headroom: 0.5, api, isl, osl }).apiReq, 5 * 3600);
});

test('an on-demand replica past its minimum run keeps running while it is still needed, without a second startup', () => {
  const isl = 1e6, osl = 0, slow = Object.assign({}, gpu, { startupMin: 30, minHours: 1 });
  // 20 req/s over on-prem for four hours: two replicas start once; only their first half hour goes to the API
  const s = simulate({ demand: [30, 30, 30, 30], dt: 1, onpremRps: 10, gpu: slow, api, isl, osl });
  assert.equal(s.replicaStarts, 2);
  assert.equal(s.apiReq, 10 * 3600);
  assert.equal(s.onDemandReq, (10 + 3 * 20) * 3600);
  assert.equal(s.onDemandCost, 4 * 2 * 8);
  // the same at 15-minute points with a 7.5-minute startup: no restart every hour
  const q = simulate({ demand: Array(16).fill(30), dt: 0.25, onpremRps: 10, gpu: Object.assign({}, slow, { startupMin: 7.5 }), api, isl, osl });
  assert.equal(q.replicaStarts, 2);
  assert.equal(q.apiReq, 20 * 0.5 * 0.25 * 3600);
  // not needed after its minimum run: stopped, and started again (with its startup) when the load comes back
  const dip = simulate({ demand: [30, 30, 5, 30], dt: 1, onpremRps: 10, gpu: slow, api, isl, osl });
  assert.equal(dip.replicaStarts, 4);
  assert.equal(dip.onDemandCost, 3 * 2 * 8);
  assert.equal(dip.apiReq, 2 * 10 * 3600);
});

test('strategies: steady overflow favours reserved replicas, rare spikes favour the API', () => {
  const isl = 1e6, osl = 0;
  const steady = strategies({ demand: Array(24).fill(30), dt: 1, onpremRps: 10, gpus: [gpu], api, isl, osl, headroom: 0 });
  assert.equal(steady[0].gpu, 'cloud'); assert.equal(steady[0].reserved, 2);
  const cheapApi = { name: 'cheap', inPerMtok: 0.0001, outPerMtok: 0 }; // 0.36 an hour per req/s: below a replica's 8
  const rare = strategies({ demand: [5, 5, 12, 5], dt: 1, onpremRps: 10, gpus: [gpu], api: cheapApi, isl, osl, headroom: 0 });
  assert.equal(rare[0].gpu, null);
});

test('the plan picks the cheapest API, prices a year, and weighs one more on-prem replica', () => {
  const p = plan({ demand: Array(24).fill(30), dt: 1, onpremRps: 10, gpus: [gpu], apis: [api, { name: 'dear', inPerMtok: 9, outPerMtok: 9 }], isl: 1e6, osl: 0, headroom: 0, onpremReplicaHour: 5, onpremRpsPerReplica: 10 });
  assert.equal(p.api, 'api');
  assert.equal(p.best.totalPerYear, p.best.total * 365);
  assert.ok(p.oneMoreOnprem.worthIt, 'a replica at 5/h replaces reserved cloud at 12/h');
  assert.throws(() => plan({ demand: [1, 2], dt: 1, onpremRps: 1, apis: [], isl: 1, osl: 1 }), /at least one API/);
  assert.throws(() => plan({ demand: [1, 2], dt: 1, onpremRps: 1, gpus: [{ name: 'g' }], apis: [api], isl: 1, osl: 1 }), /rpsPerReplica/);
  assert.equal(plan({ demand: [0, 0], dt: 1, onpremRps: 1, apis: [api], isl: 1, osl: 1 }).spilledShare, 0);
});

test('the LiteLLM group: on-prem order 1 with rpm at capacity, cloud order 2, the API last', () => {
  const c = litellmConfig({ group: 'chat', onprem: [{ name: 'a', model: 'hosted_vllm/m', apiBase: 'http://a/v1', share: 3 }, { name: 'b' }], capacityRps: 20, best: { gpu: 'cloud', reserved: 1, peakOnDemand: 2, api: 'api' }, gpus: [gpu], apis: [api] });
  assert.deepEqual(c.model_list.map(d => d.litellm_params.order), [1, 1, 2, 3]);
  assert.deepEqual(c.model_list.slice(0, 2).map(d => d.litellm_params.rpm), [900, 300]);
  assert.equal(c.model_list[2].litellm_params.rpm, 1800);
  assert.equal(c.model_list[3].litellm_params.api_key, 'os.environ/API_API_KEY');
  assert.deepEqual(c.router_settings, { routing_strategy: 'usage-based-routing-v2', enable_pre_call_checks: true }, 'rpm limits only spill under usage-based routing');
  const noGpu = litellmConfig({ group: 'g', onprem: [], capacityRps: 1, best: { gpu: null, api: 'api' }, gpus: [], apis: [Object.assign({ apiBase: 'https://x/v1', apiKey: 'os.environ/K' }, api)] });
  assert.deepEqual(noGpu.model_list.map(d => d.litellm_params.order), [1, 2]);
  assert.equal(noGpu.model_list[1].litellm_params.api_base, 'https://x/v1');
});

test('the CLI on the example: a plan, a LiteLLM file that parses, usage errors', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'spill-')), out = path.join(d, 'l.yaml');
  const r = cli(['--demand', 'examples/spill-demand.csv', '--options', 'examples/spill-options.yaml', '--litellm-out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Cheapest: on-demand neocloud-h100/);
  assert.match(r.stdout, /One more on-prem replica[\s\S]*not worth it/);
  const y = parseYaml(fs.readFileSync(out, 'utf8'));
  assert.equal(y.model_list[0].litellm_params.api_base, 'http://vllm.dc1.internal:8000/v1');
  assert.equal(y.model_list[0].litellm_params.rpm, 864);
  const j = JSON.parse(cli(['--demand', 'examples/spill-demand.csv', '--options', 'examples/spill-options.yaml', '--onprem-rps', '40', '--json']).stdout);
  assert.equal(j.best.overflowHours, 0, 'enough on-prem: nothing spills');
  const opts = path.join(d, 'o.json'); fs.writeFileSync(opts, JSON.stringify({ apis: [{ name: 'a', in_per_mtok: 1, out_per_mtok: 1 }] }));
  assert.equal(cli(['--demand', 'examples/spill-demand.csv', '--options', opts, '--onprem-rps', '10']).status, 0);
  assert.equal(cli(['--demand', 'examples/spill-demand.csv', '--options', opts]).status, 2, 'no on-prem capacity');
  assert.equal(cli(['--demand', 'examples/spill-demand.csv', '--options', opts, '--onprem-rps', '10', '--headroom', '1']).status, 2);
  assert.equal(cli(['--demand', 'examples/spill-demand.csv']).status, 2);
});
