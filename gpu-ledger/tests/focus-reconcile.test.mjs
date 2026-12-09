// focus-reconcile: the cloud bill's FOCUS export against the AI gateway's (LiteLLM). The examples are synthetic files
// in the shapes FOCUS 1.3 (ServiceProviderName, HostProviderName), Google's FOCUS export (ProviderName, PublisherName)
// and LiteLLM's experimental FOCUS export document.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as F from '../src/focus-reconcile.mjs';
import { parseCsv } from '../src/adapters.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), EX = path.join(here, '..', 'examples', 'focus'), CLI = path.join(here, '..', 'tools', 'ledger.mjs');
const load = (f, side) => F.normalize(F.parseRows(fs.readFileSync(path.join(EX, f), 'utf8'), f), { file: f, side });
const example = () => ({ B: [load('aws-bill.csv', 'bill'), load('gcp-bill.json', 'bill')], G: [load('litellm-focus.csv', 'gateway')] });
const kinds = R => R.findings.map(f => f.kind);
const day = (d, o = {}) => Object.assign({ ChargePeriodStart: `2026-12-0${d}T00:00:00Z`, BillingCurrency: 'USD' }, o);
const bill = (rows, file = 'bill.csv') => F.normalize(rows, { file, side: 'bill' });
const gw = (rows, file = 'gw.csv') => F.normalize(rows, { file, side: 'gateway' });
const bedrock = (d, cost, o = {}) => day(d, Object.assign({ ServiceProviderName: 'AWS', ServiceName: 'Amazon Bedrock', BilledCost: cost }, o));
const lite = (d, cost, o = {}) => day(d, Object.assign({ ServiceProviderName: 'bedrock', HostProviderName: 'bedrock', BilledCost: cost, PrincipalId: 'alice', CredentialId: 'k1', SkuId: 'bedrock/claude' }, o));

test('the example: double count, unattributed, gateway excess, drift, unmatched, not compared, other AI services', () => {
  const { B, G } = example(), R = F.reconcile(B, G);
  const aws = R.providers.find(p => p.provider === 'AWS'), gcp = R.providers.find(p => p.provider === 'Google Cloud');
  assert.deepEqual(aws.gatewayProviders, ['bedrock']);
  assert.deepEqual(gcp.gatewayProviders, ['vertex_ai']);
  // AWS: bill 120/100/90 on Dec 1-3, gateway 80/110/90, and 40 on Dec 4 that the bill has not reached
  assert.deepEqual(aws.compared, { buckets: 3, bill: 310, gateway: 280, overlap: 270, unattributed: 40, excess: 10, excessOverTolerance: 10, overBuckets: 1 });
  assert.deepEqual(aws.notCompared, { billOnly: [], gatewayOnly: ['2026-12-04'], bill: 0, gateway: 40 });
  assert.equal(aws.bill.otherServices, 412.8, 'EC2 is out of scope');
  assert.equal(aws.bill.otherAIServices, 18.25, 'Rekognition is AI but not something a gateway routes');
  // Google Cloud: Vertex AI 60/50 against 30/51; 51 is 2% over 50, inside the 5% tolerance
  assert.deepEqual(gcp.compared, { buckets: 2, bill: 110, gateway: 81, overlap: 80, unattributed: 30, excess: 1, excessOverTolerance: 0, overBuckets: 0 });
  assert.equal(R.buckets.find(b => b.provider === 'Google Cloud' && b.period === '2026-12-02').withinTolerance, true);
  assert.deepEqual(R.unmatched, [{ gatewayProvider: 'openai', billProvider: 'openai', cost: 25, rows: 1, currencies: ['USD'] }]);
  assert.deepEqual(R.totals, { currencies: ['USD'], billAI: 420, gateway: 426, naiveSum: 846, doubleCounted: 350, gatewayAboveBill: 11, gatewayOnly: 65, deduplicated: 485, unattributed: 70, gatewayExcess: 10 });
  assert.equal(R.totals.naiveSum - R.totals.doubleCounted - R.totals.gatewayAboveBill, R.totals.deduplicated, 'the union minus what is counted twice and the overpricing is the bill plus gateway-only spend');
  assert.deepEqual(kinds(R), ['double-count', 'provider-column-drift', 'unattributed', 'gateway-excess', 'unattributed', 'not-compared', 'unmatched-provider', 'other-ai-services']);
  assert.equal(R.findings[0].amount, 350);
  assert.match(R.findings[0].action, /--emit/);
  const drift = R.findings.find(f => f.kind === 'provider-column-drift');
  assert.equal(drift.amount, 1167.05, 'a query grouped on ProviderName drops the AWS bill and every gateway row');
  assert.match(drift.message, /gcp-bill\.json only in ProviderName/);
  assert.deepEqual(R.findings.filter(f => f.kind === 'unattributed').map(f => [f.provider, f.severity]), [['Google Cloud', 'warning'], ['AWS', 'note']], 'over 20% of the compared bill is a warning');
  // files: which provider columns each one fills
  assert.deepEqual(R.files.map(f => [f.file, Object.keys(f.columns).filter(k => f.columns[k])]), [
    ['aws-bill.csv', ['ServiceProviderName', 'HostProviderName']], ['gcp-bill.json', ['ProviderName', 'PublisherName']], ['litellm-focus.csv', ['ServiceProviderName', 'HostProviderName']]]);
  const text = F.reconcileText(R);
  assert.match(text, /a plain union: \$846; \$350 of it counted twice and \$11\.00 of gateway pricing above the bill → \$485/);
  assert.match(text, /\[error\] Summing the bill and the gateway export counts \$350 twice/);
});

test('the allocation keeps the bill as the cash and adds up to it exactly', () => {
  const { B, G } = example(), R = F.reconcile(B, G), rows = F.allocation(B, G, R);
  const sum = rs => Math.round(rs.reduce((a, r) => a + Number(r.BilledCost), 0) * 100) / 100;
  assert.equal(sum(rows), R.totals.billAI, 'every model row of the bill, nothing of the gateway');
  // per bill row, to the micro-unit
  const by = new Map();
  for (const r of rows) { const k = [r.x_BillFile, r.ChargePeriodStart, r.SkuId].join('|'); by.set(k, (by.get(k) || 0) + Math.round(Number(r.BilledCost) * 1e6)); }
  for (const f of B) for (const r of f.rows.filter(x => x.ai)) assert.equal(by.get([r.file, r.raw.ChargePeriodStart, r.sku].join('|')), Math.round(r.cost * 1e6), `${r.file} ${r.day} ${r.sku}`);
  // Dec 1 on AWS: bill 120, gateway 80 (alice 50, bob 30) → alice 50, bob 30, unattributed 40, over both SKU rows
  const d1 = rows.filter(r => r.ServiceProviderName === 'AWS' && r.ChargePeriodStart.startsWith('2026-12-01'));
  const who = s => Math.round(d1.filter(r => (r.x_PrincipalId || r.x_AllocationSource) === s).reduce((a, r) => a + Number(r.BilledCost), 0) * 1e4) / 1e4;
  assert.deepEqual([who('alice@example.com'), who('bob@example.com'), who('unattributed')], [50, 30, 40]);
  assert.equal(Math.round(d1.reduce((a, r) => a + Number(r.EffectiveCost), 0) * 100) / 100, 114, 'EffectiveCost is split the same way');
  assert.ok(d1.every(r => r.x_AllocationSource !== 'gateway' || r.x_Model === 'anthropic.claude-sonnet-4-5'), 'the model comes from SkuPriceDetails.ModelId');
  // Dec 2 on AWS: the gateway priced 110 against a bill of 100: the bill is split 70:40, no unattributed
  const d2 = rows.filter(r => r.ServiceProviderName === 'AWS' && r.ChargePeriodStart.startsWith('2026-12-02'));
  assert.deepEqual(d2.map(r => [r.x_PrincipalId, Number(r.BilledCost)]), [['alice@example.com', 63.636364], ['bob@example.com', 36.363636]]);
  // Google Cloud's rows keep the provider they had (ProviderName), now under ServiceProviderName
  assert.ok(rows.some(r => r.ServiceProviderName === 'Google Cloud' && r.HostProviderName === 'Google' && r.x_GatewayProvider === 'vertex_ai'));
  // the CSV round-trips through the parser
  const csv = parseCsv(rows.length ? F.EMIT_COLUMNS.join(',') + '\n' + rows.map(r => F.EMIT_COLUMNS.map(c => r[c] ?? '').join(',')).join('\n') : '');
  assert.equal(csv.length, rows.length);
});

test('a bill period with no gateway data stays whole; a non-positive bucket goes unattributed', () => {
  const B = [bill([bedrock(1, 10), bedrock(2, 7), bedrock(3, -2)])], G = [gw([lite(1, 5), lite(3, 4)])];
  const R = F.reconcile(B, G), rows = F.allocation(B, G, R);
  assert.deepEqual(rows.filter(r => r.ChargePeriodStart.startsWith('2026-12-02')).map(r => [r.x_AllocationSource, r.BilledCost, r.x_AllocationShare]), [['no-gateway-data', '7', 1]]);
  assert.deepEqual(rows.filter(r => r.ChargePeriodStart.startsWith('2026-12-03')).map(r => [r.x_AllocationSource, r.BilledCost]), [['unattributed', '-2']], 'a credit larger than the usage is not given to a caller');
  assert.deepEqual(R.providers[0].notCompared, { billOnly: ['2026-12-02'], gatewayOnly: [], bill: 7, gateway: 0 });
  assert.ok(kinds(R).includes('not-compared'));
});

test('days on one side only are not compared and never counted as zero; --period month compares them', () => {
  const B = [bill([bedrock(1, 100)])], G = [gw([lite(2, 100)])];
  const D = F.reconcile(B, G);
  assert.equal(D.buckets.length, 0);
  assert.ok(!kinds(D).includes('double-count') && !kinds(D).includes('unattributed'), 'no comparison, no finding about it');
  assert.equal(D.totals.deduplicated, 200, 'the gateway day the bill has not reached is spend only the gateway saw');
  const M = F.reconcile(B, G, { period: 'month' });
  assert.deepEqual(M.buckets.map(b => [b.period, b.bill, b.gateway, b.overlap]), [['2026-12', 100, 100, 100]]);
  assert.equal(M.totals.doubleCounted, 100);
  assert.throws(() => F.reconcile(B, G, { period: 'week' }), /day or month/);
  assert.throws(() => F.reconcile(B, G, { tolerance: -1 }), /tolerance/);
});

test('gateway above the bill: inside the tolerance is quiet, over it is a finding', () => {
  const B = [bill([bedrock(1, 100)])];
  assert.ok(!kinds(F.reconcile(B, [gw([lite(1, 104)])])).includes('gateway-excess'));
  const R = F.reconcile(B, [gw([lite(1, 106)])]);
  const f = R.findings.find(x => x.kind === 'gateway-excess');
  assert.equal(f.amount, 6);
  assert.match(f.action, /price card for bedrock/);
  assert.ok(!kinds(F.reconcile(B, [gw([lite(1, 106)])], { tolerance: 0.1 })).includes('gateway-excess'), '--tolerance');
});

test('different currencies for one provider: an error for it, no conversion, nothing allocated', () => {
  const B = [bill([bedrock(1, 100, { BillingCurrency: 'EUR' }), day(1, { ServiceProviderName: 'Microsoft', ServiceName: 'Azure OpenAI', BilledCost: 50 })])];
  const G = [gw([lite(1, 100), lite(1, 40, { ServiceProviderName: 'azure', HostProviderName: 'azure', SkuId: 'azure/gpt-5' })])];
  const R = F.reconcile(B, G), aws = R.providers.find(p => p.provider === 'AWS');
  assert.match(aws.error, /bill EUR, gateway USD/);
  assert.equal(aws.compared, undefined);
  assert.equal(R.findings[0].kind, 'currency-mismatch');
  assert.equal(R.totals.billAI, 50, 'the errored provider is left out of the totals');
  assert.equal(R.providers.find(p => p.provider === 'Microsoft').compared.overlap, 40, 'azure → Microsoft (Azure OpenAI)');
  const rows = F.allocation(B, G, R);
  assert.ok(rows.every(r => r.ServiceProviderName === 'Microsoft'));
  assert.deepEqual(R.totals.currencies, ['EUR', 'USD']);
  assert.match(F.reconcileText(R), /currency mismatch/);
  assert.match(F.reconcileText(R), /add EUR and USD together/);
});

test('provider names: aliases, --map, direct API providers, files with no provider column', () => {
  assert.equal(F.billProvider('Amazon Web Services'), 'AWS');
  assert.equal(F.billProvider('google'), 'Google Cloud');
  assert.equal(F.billProvider('Azure'), 'Microsoft');
  assert.equal(F.billProvider(''), null);
  assert.equal(F.gatewayProvider('bedrock_converse'), 'AWS');
  assert.equal(F.gatewayProvider('vertex_ai-anthropic_models'), 'Google Cloud');
  assert.equal(F.gatewayProvider('azure_ai'), 'Microsoft');
  assert.equal(F.gatewayProvider('openai'), 'openai');
  assert.equal(F.gatewayProvider('my_proxy', { MY_PROXY: 'Amazon Web Services' }), 'AWS', '--map, case-insensitive');
  assert.equal(F.gatewayProvider(null), null);
  // an OpenAI bill: every row of a provider without a known AI-service list is model spend; names compare case-insensitively
  const R = F.reconcile([bill([day(1, { ServiceProviderName: 'OpenAI', ServiceName: 'API', BilledCost: 30 })])], [gw([lite(1, 30, { ServiceProviderName: 'openai' })])]);
  assert.equal(R.providers[0].compared.overlap, 30);
  assert.deepEqual(R.unmatched, []);
  // a mapped gateway provider with no bill for it is unmatched, named with the bill provider it maps to
  const U = F.reconcile([bill([bedrock(1, 10)])], [gw([lite(1, 9, { ServiceProviderName: 'vertex_ai' })])]);
  assert.deepEqual(U.unmatched.map(u => [u.gatewayProvider, u.billProvider]), [['vertex_ai', 'Google Cloud']]);
  assert.match(U.findings.find(f => f.kind === 'unmatched-provider').message, /bills as Google Cloud/);
  // a gateway file that names no provider at all
  const N = F.reconcile([bill([bedrock(1, 10)])], [gw([day(1, { BilledCost: 5 })])]);
  assert.ok(kinds(N).includes('no-provider-column'));
  assert.deepEqual(N.unmatched.map(u => u.gatewayProvider), ['(no provider)']);
});

test('ProviderName-only and ServiceProviderName-only files are read alike; an always-empty column does not count', () => {
  const old = bill([day(1, { ProviderName: 'AWS', PublisherName: 'AWS', ServiceName: 'Amazon Bedrock', BilledCost: 10 })], 'old.csv');
  assert.equal(old.rows[0].provider, 'AWS');
  assert.equal(old.rows[0].host, 'AWS');
  const csv = F.normalize(F.parseRows('ChargePeriodStart,BilledCost,ServiceProviderName,ProviderName\n2026-12-01T00:00:00Z,8,bedrock,\n', 'g.csv'), { file: 'g.csv', side: 'gateway' });
  assert.deepEqual(csv.columns, { ServiceProviderName: true, ProviderName: false, HostProviderName: false, PublisherName: false });
  const R = F.reconcile([old], [csv]);
  assert.equal(R.providers[0].compared.overlap, 8);
  assert.ok(kinds(R).includes('provider-column-drift'));
  assert.ok(!kinds(F.reconcile([old], [F.normalize([day(1, { ProviderName: 'bedrock', BilledCost: 8 })], { file: 'g', side: 'gateway' })])).includes('provider-column-drift'), 'same column on both sides');
});

test('inputs: CSV, JSON, JSON lines, rows without a cost or a time, dates, models', () => {
  assert.deepEqual(F.parseRows(''), []);
  assert.equal(F.parseRows('[{"BilledCost":1}]').length, 1);
  assert.equal(F.parseRows('{"rows":[{"a":1},{"a":2}]}').length, 2);
  assert.equal(F.parseRows('{"a":1}\n{"a":2}\n').length, 2);
  assert.throws(() => F.parseRows('{"a":1}\n{oops}\n', 'x.jsonl'), /x\.jsonl line 2/);
  assert.throws(() => F.parseRows('[{"a":1}', 'x.json'), /x\.json/);
  assert.equal(F.dayOf('2026-12-01 23:00:00 UTC'), '2026-12-01');
  assert.equal(F.dayOf('2026-12-01T23:30:00-02:00'), '2026-12-02', 'charge periods are cut in UTC');
  assert.equal(F.dayOf('2026-12-01T05:00:00'), '2026-12-01');
  assert.equal(F.dayOf('2026-12-01'), '2026-12-01');
  assert.equal(F.dayOf(1764547200), '2025-12-01');
  assert.equal(F.dayOf('not a date'), null);
  assert.equal(F.dayOf(''), null);
  const n = F.normalize([day(1, { BilledCost: '' }), { BilledCost: 3 }, day(1, { BilledCost: 'x' }), day(1, { BilledCost: 2, SkuId: 'bedrock/claude-x', SkuPriceDetails: '{bad' }), day(1, { BilledCost: 2, SkuId: 'plain' }), day(1, { BilledCost: 2, SkuPriceDetails: { ModelId: 'm1' } })], { file: 'f', side: 'gateway' });
  assert.equal(n.skipped, 3);
  assert.deepEqual(n.rows.map(r => r.model), ['claude-x', 'plain', 'm1']);
  assert.equal(n.billed, 6);
});

test('empty inputs report nothing to compare', () => {
  const R = F.reconcile([bill([])], [gw([])]);
  assert.deepEqual(R.providers, []);
  assert.deepEqual(kinds(R), ['nothing-to-compare']);
  assert.deepEqual(F.allocation([bill([])], [gw([])], R), []);
  assert.match(F.reconcileText(R), /nothing-to-compare|no rows/);
});

test('CLI: text, --json, --emit, --map, and its errors', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focus-')), out = path.join(dir, 'alloc.csv');
  const run = a => spawnSync(process.execPath, [CLI, 'focus-reconcile', ...a], { encoding: 'utf8' });
  const ex = f => path.join(EX, f);
  const t = run(['--bill', `${ex('aws-bill.csv')},${ex('gcp-bill.json')}`, '--gateway', ex('litellm-focus.csv'), '--emit', out]);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /counts \$350 twice/);
  assert.match(t.stdout, /wrote .*alloc\.csv: \d+ row\(s\), 420 billed/);
  const rows = parseCsv(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(Object.keys(rows[0]), F.EMIT_COLUMNS);
  assert.equal(Math.round(rows.reduce((a, r) => a + Number(r.BilledCost), 0) * 100) / 100, 420);
  const j = JSON.parse(run(['--bill', ex('aws-bill.csv'), '--gateway', ex('litellm-focus.csv'), '--json', '--map', 'openai=OpenAI', '--period', 'month', '--tolerance', '0.2']).stdout);
  assert.equal(j.period, 'month');
  assert.equal(j.tolerance, 0.2);
  assert.equal(j.providers[0].compared.overlap, 310, 'by month, AWS: bill 310 against gateway 320');
  assert.deepEqual(j.unmatched.map(u => [u.gatewayProvider, u.billProvider]), [['vertex_ai', 'Google Cloud'], ['openai', 'OpenAI']]);
  assert.equal(j.emit, undefined);
  for (const [a, re] of [[['--bill', ex('aws-bill.csv')], /needs --bill/], [['--bill', ex('aws-bill.csv'), '--gateway', ex('litellm-focus.csv'), '--map', 'oops'], /--map gatewayProvider=BillProvider/],
    [['--bill', ex('aws-bill.csv'), '--gateway', ex('litellm-focus.csv'), '--tolerance', 'x'], /--tolerance/]]) {
    const r = run(a);
    assert.equal(r.status, 1);
    assert.match(r.stderr, re);
  }
  const e = run(['--json']);
  assert.match(JSON.parse(e.stdout).error, /needs --bill/);
  assert.match(spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }).stdout, /gpu-ledger focus-reconcile --bill/);
});
