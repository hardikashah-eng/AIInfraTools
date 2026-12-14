// focus-tokens: what each model's tokens cost per provider, from FOCUS 1.5 AI model properties. The examples are
// synthetic files built from the FOCUS 1.5 column definitions: an AWS bill (ServiceProviderName, SkuPriceDetails as a
// JSON string, a pre-1.5 row, a Tax row, a bad unit, RequesterDetails), a Google Cloud bill as JSON (the deprecated
// ProviderName, SkuPriceDetails as objects, a Credit, unrecognized values) and a LiteLLM gateway export (no
// ChargeCategory, rows the AWS bill already has, OpenAI and Anthropic only the gateway saw).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as T from '../src/focus-tokens.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), EX = path.join(here, '..', 'examples', 'focus'), CLI = path.join(here, '..', 'tools', 'ledger.mjs');
const FILES = [['tokens-aws.csv', 'bill'], ['tokens-gcp.json', 'bill'], ['tokens-litellm.csv', 'gateway']];
const load = (f, side, o = {}) => T.normalize(T.parseRows(fs.readFileSync(path.join(EX, f), 'utf8'), f), Object.assign({ file: f, side }, o));
const example = (o = {}, a = {}) => T.analyze(FILES.map(([f, s]) => load(f, s, o)), Object.assign({ cost: o.cost }, a));
const kinds = R => R.findings.map(f => f.kind);
const find = (R, k) => R.findings.find(f => f.kind === k);
const model = (R, id, p) => R.models.find(m => m.modelId === id && m.provider === p);
const det = (dir, cache, o = {}) => Object.assign({ ModelId: 'm1', ModelFamily: 'Fam', ModelDeveloper: 'Dev' }, dir ? { TokenDirection: dir } : {}, cache ? { TokenCacheAction: cache } : {}, o);
const row = (cost, tokens, d, o = {}) => Object.assign({ ChargePeriodStart: '2026-12-01T00:00:00Z', ChargeCategory: 'Usage', BillingCurrency: 'USD', ServiceProviderName: 'AWS', ServiceName: 'Amazon Bedrock',
  BilledCost: cost, ConsumedQuantity: tokens, ConsumedUnit: 'Tokens', SkuPriceDetails: d === undefined ? det('Input', 'Not Cached') : d }, o);
const bill = (rows, o = {}) => T.normalize(rows, Object.assign({ file: 'bill.csv', side: 'bill' }, o));
const gw = (rows, o = {}) => T.normalize(rows, Object.assign({ file: 'gw.csv', side: 'gateway' }, o));

test('the example: per model and provider, the cross-provider spread, findings, totals', () => {
  const R = example();
  assert.equal(R.costColumn, 'BilledCost');
  // Llama on AWS: 70M uncached input for $50.40, 20M cache reads for $1.44, 14M output for $10.08; the Requests row is spend, not tokens
  const la = model(R, 'llama-3.3-70b-instruct', 'AWS');
  assert.deepEqual(la.tokens, { input: 70e6, cacheRead: 20e6, cacheWrite: 0, output: 14e6, unknown: 0 });
  assert.deepEqual(la.cost, { input: 50.4, cacheRead: 1.44, cacheWrite: 0, output: 10.08, unknown: 0, other: 0.5, total: 62.42 });
  assert.deepEqual(la.perMillion, { input: 0.72, cacheRead: 0.072, cacheWrite: null, output: 0.72 });
  assert.equal(la.cacheReadShare, 0.2222);
  assert.deepEqual(la.cacheSavings, { amount: 12.96, tokens: 20e6, uncachedPerMillion: 0.72, cacheReadPerMillion: 0.072 });
  assert.deepEqual([la.modelDeveloper, la.modelFamily, la.modelVersions], ['Meta', 'Llama', ['3.3']]);
  // Llama on Google Cloud, read from the deprecated ProviderName; "1M Tokens" rows scale; "Read from cache" is a cache read
  const lg = model(R, 'llama-3.3-70b-instruct', 'Google Cloud');
  assert.deepEqual(lg.tokens, { input: 30e6, cacheRead: 10e6, cacheWrite: 0, output: 7e6, unknown: 0 });
  assert.deepEqual(lg.perMillion, { input: 0.9, cacheRead: 0.09, cacheWrite: null, output: 1.2 });
  assert.equal(lg.cacheSavings.amount, 8.1);
  // Mistral on AWS: "1K Tokens" and a lower-case "input"
  const mi = model(R, 'mistral-large-2411', 'AWS');
  assert.deepEqual(mi.tokens, { input: 15e6, cacheRead: 1e6, cacheWrite: 0, output: 2e6, unknown: 0 });
  assert.equal(mi.cacheSavings.amount, 1.8);
  // only the gateway saw OpenAI and Anthropic; Anthropic has cache writes
  const cl = model(R, 'claude-sonnet-4-5', 'anthropic');
  assert.deepEqual(cl.perMillion, { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 });
  assert.equal(cl.cacheReadShare, 0.5714);
  assert.equal(cl.cacheSavings.amount, 10.8);
  assert.deepEqual(model(R, 'gpt-5-mini', 'openai').tokens, { input: 10e6, cacheRead: 6e6, cacheWrite: 0, output: 3e6, unknown: 0 });
  // Gemini: the unrecognized rows are spend with unknown tokens, outside the rates
  const ge = model(R, 'gemini-2.5-pro', 'Google Cloud');
  assert.deepEqual([ge.tokens.unknown, ge.cost.unknown, ge.perMillion.input, ge.perMillion.output], [600000, 5.1, 1.25, 10]);
  assert.deepEqual(ge.cacheSavings, { amount: null, reason: 'no cache reads' });
  assert.equal(R.models.length, 6);
  assert.equal(R.models.find(m => m.modelId === 'llama-3.3-70b-instruct' && m.provider === 'bedrock'), undefined, 'the gateway\'s bedrock is the bill\'s AWS');
  // the same model at two providers
  assert.equal(R.comparisons.length, 1);
  const c = R.comparisons[0];
  assert.deepEqual([c.modelId, c.providers, c.currency], ['llama-3.3-70b-instruct', ['AWS', 'Google Cloud'], 'USD']);
  assert.deepEqual([c.output.cheapest, c.output.low, c.output.high, c.output.ratio], ['AWS', 0.72, 1.2, 1.667]);
  assert.deepEqual([c.input.cheapest, c.input.ratio], ['AWS', 1.25]);
  assert.equal(c.cacheWrite, null);
  assert.equal(c.atCheapest, 8.94, 'Google Cloud\'s tokens at AWS\'s rates: 30M × 0.18 + 10M × 0.018 + 7M × 0.48');
  // findings
  assert.deepEqual(kinds(R), ['unrecognized-token-values', 'no-ai-properties', 'non-token-unit', 'possible-double-count', 'gateway-duplicate', 'non-usage', 'deprecated-provider-column', 'no-charge-category']);
  assert.deepEqual([find(R, 'no-ai-properties').rows, find(R, 'no-ai-properties').amount], [2, 3.9]);
  assert.match(find(R, 'no-ai-properties').message, /tokens-aws\.csv \(\$3\.50\), tokens-litellm\.csv \(\$0\.40\)/);
  assert.deepEqual([find(R, 'non-token-unit').rows, find(R, 'non-token-unit').amount], [1, 0.5]);
  assert.match(find(R, 'non-token-unit').message, /Requests/);
  assert.match(find(R, 'unrecognized-token-values').message, /TokenDirection Reasoning \(1\); TokenCacheAction Refresh \(1\)/);
  assert.deepEqual(R.doubleCount, [{ provider: 'AWS', day: '2026-12-02', modelId: 'mistral-large-2411', cachedTokens: 1e6, cachedCost: 0.2 }]);
  assert.deepEqual([find(R, 'gateway-duplicate').rows, find(R, 'gateway-duplicate').amount], [2, 34.56]);
  assert.match(find(R, 'non-usage').message, /Credit \$-5\.00 \(1\), Tax \$4\.10 \(1\)/);
  assert.equal(find(R, 'deprecated-provider-column').rows, 10);
  assert.equal(find(R, 'no-charge-category').rows, 12);
  assert.deepEqual(R.totals, { modelSpend: 188.12, tokens: { input: 131e6, cacheRead: 41e6, cacheWrite: 1e6, output: 27.5e6, unknown: 600000 }, cost: { input: 120.9, cacheRead: 3.89, cacheWrite: 3.75, output: 53.98, unknown: 5.1, other: 0.5 },
    unattributed: 3.9, nonUsage: -0.9, otherSpend: 98, gatewayDuplicate: 34.56 });
  // every row of the files is accounted for once
  const all = R.files.reduce((a, f) => a + f.cost, 0), parts = R.totals.modelSpend + R.totals.unattributed + R.totals.nonUsage + R.totals.otherSpend + R.totals.gatewayDuplicate;
  assert.equal(Math.round(all * 100), Math.round(parts * 100));
  const text = T.tokensText(R);
  assert.match(text, /llama-3\.3-70b-instruct \(Meta, Llama\) on AWS: \$62\.42; 90M input \(20M cache read\), 14M output/);
  assert.match(text, /\$\/M tokens: input \$0\.72 · cache read \$0\.072 · cache write – · output \$0\.72; cache reads 22% of input/);
  assert.match(text, /output \$0\.72\/M on AWS vs \$1\.20\/M on Google Cloud \(1\.667x\)/);
  assert.match(text, /cheapest: AWS for output, AWS for input; the same tokens at the cheapest observed rates would have cost \$8\.94 less/);
  assert.match(text, /\[warning\] \$3\.90 of model spend in 2 row\(s\) has no FOCUS 1\.5 ModelId/);
});

test('RequesterDetails is never read or printed', () => {
  const raw = fs.readFileSync(path.join(EX, 'tokens-aws.csv'), 'utf8');
  assert.match(raw, /jdoe-example/, 'the example has it');
  for (const by of ['provider', 'principal', 'service']) {
    const R = example({}, { by });
    for (const s of [JSON.stringify(R), T.tokensText(R), T.tokensText(R, { md: true })]) { assert.doesNotMatch(s, /jdoe-example|198\.51\.100\.7|RequesterDetails/); }
  }
});

test('--cost effective reads EffectiveCost; a file without it on a row skips the row and says to use billed', () => {
  const R = example({ cost: 'effective' });
  assert.equal(R.costColumn, 'EffectiveCost');
  assert.equal(model(R, 'llama-3.3-70b-instruct', 'AWS').perMillion.input, 0.684, 'the bill\'s 5% discount');
  assert.equal(model(R, 'llama-3.3-70b-instruct', 'Google Cloud').perMillion.input, 0.9);
  const S = T.analyze([bill([row(10, 1e6, undefined, { EffectiveCost: '' }), row(10, 1e6, undefined, { EffectiveCost: 9 })], { cost: 'effective' })], { cost: 'effective' });
  assert.equal(S.models[0].cost.input, 9);
  assert.match(find(S, 'skipped').action, /--cost billed/);
  assert.match(find(S, 'skipped').message, /without a EffectiveCost or a ChargePeriodStart were skipped \(1 with no EffectiveCost\)/);
  assert.throws(() => bill([], { cost: 'list' }), /billed or effective/);
});

test('TokenDirection, TokenCacheAction and units: the spellings read', () => {
  for (const v of ['Input', 'input', ' INPUT ', 'Prompt', 'in', 'input_tokens', 'Prompt Tokens']) assert.equal(T.tokenDirection(v), 'input', v);
  for (const v of ['Output', 'output', 'Completion', 'out', 'completion-tokens']) assert.equal(T.tokenDirection(v), 'output', v);
  assert.equal(T.tokenDirection(''), null);
  assert.equal(T.tokenDirection(null), null);
  assert.equal(T.tokenDirection('Reasoning'), undefined);
  for (const v of ['Read', 'read', 'Cache Read', 'Read from cache', 'cache_read', 'Cached', 'cache hit']) assert.equal(T.tokenCacheAction(v), 'read', v);
  for (const v of ['Write', 'Cache Write', 'Written to cache', 'cache_creation', 'write-to-cache']) assert.equal(T.tokenCacheAction(v), 'write', v);
  for (const v of ['None', 'Not Cached', 'not_cached', 'Uncached', 'No Cache', 'cache miss']) assert.equal(T.tokenCacheAction(v), 'none', v);
  assert.equal(T.tokenCacheAction(undefined), null);
  assert.equal(T.tokenCacheAction('Refresh'), undefined);
  assert.deepEqual(['Tokens', 'Token', 'tokens', '1K Tokens', '1k tokens', '1000 Tokens', '1M Tokens', '1,000,000 Tokens', 'K Tokens', '2.5K Tokens'].map(T.tokenUnit), [1, 1, 1, 1e3, 1e3, 1e3, 1e6, 1e6, 1e3, 2500]);
  assert.deepEqual(['Requests', 'Hours', 'GB', '', null, '0 Tokens', 'Tokens per second'].map(T.tokenUnit), [null, null, null, null, null, null, null]);
});

test('SkuPriceDetails as a JSON string or an object, property names in any case; not JSON is a finding', () => {
  const s = bill([row(3, 1e6, JSON.stringify(det('Input', 'Not Cached'))), row(3, 1e6, det('Input', 'Not Cached')), row(3, 1e6, { modelid: 'm1', tokendirection: 'input', TOKENCACHEACTION: 'not cached' })]);
  const R = T.analyze([s]);
  assert.equal(R.models.length, 1);
  assert.deepEqual([R.models[0].rows, R.models[0].tokens.input, R.models[0].perMillion.input], [3, 3e6, 3]);
  const B = T.analyze([bill([row(1, 1e6, '{"ModelId": "m1"'), row(1, 1e6, '["m1"]'), row(1, 1e6, '42')])]);
  assert.equal(find(B, 'bad-sku-price-details').rows, 3);
  assert.equal(find(B, 'no-ai-properties').rows, 3, 'read as rows without AI properties');
  assert.ok(kinds(B).includes('nothing-to-report'));
  // a nested value is not a property; an empty string is no SkuPriceDetails, not a bad one
  const N = T.analyze([bill([row(1, 1e6, { ModelId: { id: 'x' }, TokenDirection: 'Input' }), row(1, 1e6, '')])]);
  assert.equal(find(N, 'no-ai-properties').rows, 2);
  assert.match(find(N, 'no-ai-properties').message, /1 with other AI properties but no ModelId/);
  assert.ok(!kinds(N).includes('bad-sku-price-details'));
});

test('empty input, and files with nothing usable', () => {
  const R = T.analyze([]);
  assert.deepEqual([R.models, R.comparisons, R.groups.top], [[], [], []]);
  assert.deepEqual(kinds(R), ['nothing-to-report']);
  assert.match(T.tokensText(R), /No ModelId is served by more than one provider/);
  assert.match(T.tokensText(R), /\[note\] No usage row carries a FOCUS 1\.5 ModelId/);
  assert.deepEqual(T.parseRows(''), []);
  const E = T.analyze([bill(T.parseRows('BilledCost,ChargePeriodStart\n', 'e.csv'))]);
  assert.equal(E.files[0].rows, 0);
  assert.deepEqual(kinds(T.analyze([bill([null, 'x'])])), ['skipped', 'nothing-to-report']);
});

test('missing columns: no cost or period skipped; no ChargeCategory is Usage; PricingUnit stands in for a missing ConsumedUnit', () => {
  const rows = [row(1, 1e6, undefined, { BilledCost: undefined }), row(1, 1e6, undefined, { ChargePeriodStart: undefined }), row(2, 1e6, undefined, { ChargeCategory: undefined }),
    row(4, null, undefined, { ConsumedUnit: undefined, PricingQuantity: 2, PricingUnit: '1M Tokens' }), row(5, 7, det('Output'), { ConsumedUnit: undefined }), row(6, 7, det('Output'), { ConsumedUnit: 'Requests', PricingUnit: 'Tokens', PricingQuantity: 7 })];
  const R = T.analyze([bill(rows)]);
  assert.equal(R.files[0].skipped, 2);
  assert.equal(find(R, 'skipped').rows, 2);
  assert.equal(find(R, 'no-charge-category').rows, 1);
  assert.deepEqual([R.models[0].tokens.input, R.models[0].cost.input], [3e6, 6], 'the Usage row with no category, and 2 × "1M Tokens" of PricingQuantity');
  const bad = find(R, 'non-token-unit');
  assert.deepEqual([bad.rows, bad.amount], [2, 11]);
  assert.match(bad.message, /\(none\) \(1\), Requests \(1\)/, 'a ConsumedUnit that is not tokens is not overridden by the PricingUnit');
  assert.equal(R.models[0].cost.other, 11);
  // a model row with neither token properties nor a token unit (provisioned throughput) is model spend without a finding
  const P = T.analyze([bill([row(100, 24, { ModelId: 'm1' }, { ConsumedUnit: 'Hours' })])]);
  assert.deepEqual([P.models[0].cost.other, P.models[0].perMillion.input], [100, null]);
  assert.ok(!kinds(P).includes('non-token-unit'));
  // no provider column at all
  assert.equal(T.analyze([bill([row(1, 1e6, undefined, { ServiceProviderName: undefined })])]).models[0].provider, '(no provider)');
});

test('unknown token values: unrecognized, missing direction, a cache action on output; a cache row without a direction is input', () => {
  const R = T.analyze([bill([row(1, 1e6, det('Sideways', 'Not Cached')), row(1, 1e6, det('Input', 'Evicted')), row(1, 1e6, det(null, null)), row(1, 1e6, det(null, 'Not Cached')),
    row(1, 1e6, det('Output', 'Read')), row(2, 1e6, det(null, 'Read')), row(4, 1e6, det('Input', 'Not Cached'))])]);
  const u = find(R, 'unrecognized-token-values');
  assert.deepEqual([u.rows, u.amount, u.tokens], [5, 5, 5e6]);
  assert.match(u.message, /TokenDirection \(missing\) \(2\), Sideways \(1\); TokenCacheAction Evicted \(1\), Read on an output row \(1\)/);
  assert.deepEqual(R.models[0].tokens, { input: 1e6, cacheRead: 1e6, cacheWrite: 0, output: 0, unknown: 5e6 });
  assert.deepEqual(R.models[0].perMillion, { input: 4, cacheRead: 2, cacheWrite: null, output: null });
  assert.equal(R.models[0].cacheSavings.amount, 2);
});

test('the count-once rule: a combined input row next to split cache rows is a possible double count; "Not Cached" is not', () => {
  const dbl = T.analyze([bill([row(10, 10e6, det('Input')), row(1, 4e6, det('Input', 'Read')), row(2, 1e6, det('Input', 'Write'))])]);
  assert.deepEqual(dbl.doubleCount, [{ provider: 'AWS', day: '2026-12-01', modelId: 'm1', cachedTokens: 5e6, cachedCost: 3 }]);
  assert.match(find(dbl, 'possible-double-count').message, /5M cached tokens/);
  const ok = T.analyze([bill([row(10, 10e6, det('Input', 'Not Cached')), row(1, 4e6, det('Input', 'Read'))])]);
  assert.deepEqual(ok.doubleCount, []);
  assert.ok(!kinds(ok).includes('possible-double-count'));
  const days = T.analyze([bill([row(10, 10e6, det('Input')), row(1, 4e6, det('Input', 'Read'), { ChargePeriodStart: '2026-12-02' })])]);
  assert.deepEqual(days.doubleCount, [], 'different days are not one group');
});

test('cache savings need both rates of one model at one provider', () => {
  const R = T.analyze([bill([row(1, 4e6, det('Input', 'Read')), row(9, 1e6, det('Output'))])]);
  assert.deepEqual(R.models[0].cacheSavings, { amount: null, reason: 'no uncached input tokens from AWS for this model, so no uncached rate to compare with' });
  assert.equal(R.models[0].cacheReadShare, 1);
  assert.match(T.tokensText(R), /cache savings not computed: no uncached input tokens from AWS/);
  const Z = T.analyze([bill([row(0, 0, det('Input', 'Not Cached')), row(1, 1e6, det('Input', 'Read'))])]);
  assert.equal(Z.models[0].perMillion.input, null, 'no tokens, no rate');
  assert.equal(Z.models[0].cacheSavings.amount, null);
});

test('one provider: no comparison', () => {
  const R = T.analyze([load('tokens-aws.csv', 'bill')]);
  assert.deepEqual(R.comparisons, []);
  assert.match(T.tokensText(R), /No ModelId is served by more than one provider: nothing to compare/);
  // a model at two providers with only one rate in common compares that rate only
  const P = T.analyze([bill([row(1, 1e6), row(3, 1e6, undefined, { ServiceProviderName: 'Microsoft' }), row(5, 1e6, det('Output'), { ServiceProviderName: 'Microsoft' })])]);
  const c = P.comparisons[0];
  assert.deepEqual([c.input.cheapest, c.input.ratio, c.atCheapest], ['AWS', 3, 2]);
  assert.deepEqual([c.output.cheapest, c.output.reason], [null, 'one provider has this rate']);
  assert.match(T.tokensText(P), /cheapest: AWS for input; the same tokens/);
  // ModelId matches case-insensitively
  assert.equal(T.analyze([bill([row(1, 1e6, det('Input', null, { ModelId: 'M1' })), row(2, 1e6, undefined, { ServiceProviderName: 'Microsoft' })])]).comparisons.length, 1);
});

test('currencies: a model billed in two is an error; providers in different currencies are not compared', () => {
  const R = T.analyze([bill([row(1, 1e6), row(1, 1e6, undefined, { BillingCurrency: 'EUR' }), row(2, 1e6, undefined, { ServiceProviderName: 'Microsoft' })])]);
  const aws = model(R, 'm1', 'AWS');
  assert.match(aws.error, /EUR, USD/);
  assert.equal(aws.perMillion, null);
  assert.equal(R.findings[0].kind, 'currency-mismatch');
  assert.deepEqual(R.comparisons, [], 'the errored entry is left out, one provider remains');
  assert.match(T.tokensText(R), /more than one currency \(EUR, USD\)/);
  assert.match(T.tokensText(R), /the totals add EUR and USD together/);
  const X = T.analyze([bill([row(1, 1e6, undefined, { BillingCurrency: 'EUR' }), row(2, 1e6, undefined, { ServiceProviderName: 'Microsoft' })])]);
  assert.match(X.comparisons[0].error, /different currencies \(EUR, USD\)/);
  assert.match(T.tokensText(X), /m1 \(AWS, Microsoft\): the providers bill in different currencies/);
  const N = T.analyze([bill([row(1, 1e6, undefined, { BillingCurrency: undefined }), row(2, 1e6, undefined, { ServiceProviderName: 'Microsoft' })])]);
  assert.equal(N.comparisons[0].currency, 'USD', 'a row without a currency does not block the comparison');
});

test('the gateway: rows a bill has are left out; mapping with --map; the gateway over a bill without AI properties', () => {
  const B = bill([row(10, 10e6)]);
  const G = gw([row(12, 10e6, undefined, { ServiceProviderName: 'bedrock', PrincipalId: 'alice' }), row(5, 1e6, undefined, { ServiceProviderName: 'my_proxy', ChargePeriodStart: '2026-12-02' })]);
  const R = T.analyze([B, G]);
  assert.deepEqual([find(R, 'gateway-duplicate').rows, find(R, 'gateway-duplicate').amount], [1, 12]);
  assert.deepEqual(R.models.map(m => [m.provider, m.cost.total]), [['AWS', 10], ['my_proxy', 5]]);
  const M = T.analyze([B, gw([row(5, 1e6, undefined, { ServiceProviderName: 'my_proxy', ChargePeriodStart: '2026-12-02' })], { map: { MY_PROXY: 'Amazon Web Services' } })]);
  assert.deepEqual(M.models.map(m => [m.provider, m.rows]), [['AWS', 2]], '--map, case-insensitive');
  // a pre-1.5 bill: the gateway is the only model view, and the same spend
  const O = T.analyze([bill([row(10, 10e6, '')]), gw([row(9, 10e6, undefined, { ServiceProviderName: 'bedrock' })])]);
  assert.equal(find(O, 'gateway-over-unattributed-bill').amount, 9);
  assert.equal(find(O, 'no-ai-properties').amount, 10);
  assert.equal(O.models[0].provider, 'AWS');
  // a gateway row without a ModelId is unattributed whatever it is metered in
  const U = T.analyze([gw([row(1, 3, '', { ConsumedUnit: 'Requests', ServiceName: '' })])]);
  assert.equal(find(U, 'no-ai-properties').rows, 1);
  // a bill row that is not model spend (EC2) is other spend, not unattributed
  const E = T.analyze([bill([row(98, 24, '', { ServiceName: 'Amazon EC2', ConsumedUnit: 'Hours' })])]);
  assert.deepEqual([E.totals.otherSpend, E.totals.unattributed], [98, 0]);
});

test('--by principal and service: top spenders, rows without the column, --top', () => {
  const P = example({}, { by: 'principal', top: 2 });
  assert.deepEqual([P.groups.by, P.groups.column, P.groups.count], ['principal', 'PrincipalId', 5]);
  assert.deepEqual(P.groups.top.map(g => [g.group, g.cost]), [['arn:aws:iam::123456789012:role/search', 68.62], ['serviceAccount:support-bot@example-project.iam.gserviceaccount.com', 56.4]]);
  assert.match(T.tokensText(P), /Top spenders by principal \(PrincipalId\)/);
  assert.match(T.tokensText(P), /… and 3 more \(--top\)/);
  const S = example({}, { by: 'service' });
  assert.deepEqual(S.groups.top.map(g => g.group), ['support-bot', 'search', 'code-review']);
  assert.deepEqual(S.groups.top[0].models.slice(0, 2), [{ model: 'llama-3.3-70b-instruct', provider: 'Google Cloud', cost: 36.3 }, { model: 'llama-3.3-70b-instruct', provider: 'AWS', cost: 36 }]);
  const N = T.analyze([bill([row(1, 1e6)])], { by: 'service' });
  assert.equal(N.groups.top[0].group, '(no AllocatedServiceName)');
  assert.equal(T.analyze([bill([row(1, 1e6)])], { by: 'principal' }).groups.top[0].group, '(no PrincipalId)');
  assert.throws(() => T.analyze([], { by: 'team' }), /provider, principal or service/);
});

test('--from/--to: ChargePeriodStart from ≤ day < to', () => {
  const R = example({}, { from: '2026-12-02', to: '2026-12-03T00:00:00Z' });
  assert.deepEqual([R.from, R.to], ['2026-12-02', '2026-12-03']);
  assert.equal(model(R, 'llama-3.3-70b-instruct', 'AWS').tokens.input, 30e6);
  assert.equal(R.files[0].outsideWindow, 7);
  assert.ok(!R.models.some(m => m.modelId === 'gpt-5-mini'));
  assert.match(T.tokensText(R), /ChargePeriodStart 2026-12-02 to 2026-12-03 \(exclusive\)/);
  assert.throws(() => T.analyze([], { from: 'yesterday' }), /from: a UTC day/);
  assert.throws(() => T.analyze([], { to: 'soon' }), /to: a UTC day/);
});

test('markdown', () => {
  const md = T.tokensText(example(), { md: true });
  assert.match(md, /^# FOCUS token costs/);
  assert.match(md, /\| llama-3\.3-70b-instruct \(Meta, Llama\) \| AWS \| 70M \| 20M \| 0 \| 14M \| \$62\.42 \| \$0\.72 \| \$0\.072 \| – \| \$0\.72 \| 22% \| \$12\.96 \|/);
  assert.match(md, /## Same model, different provider\n\n- \*\*llama-3\.3-70b-instruct\*\*/);
  assert.match(md, /## Findings, worst first\n\n- \[warning\]/);
  assert.equal(T.fmtTokens(2.5e9), '2.5B');
  assert.equal(T.fmtTokens(512), '512');
  assert.equal(T.fmtRate(1.5, 'EUR'), 'EUR 1.50');
});

test('CLI: text, --json, --format md, --by, --cost, and its errors', () => {
  const run = a => spawnSync(process.execPath, [CLI, 'focus-tokens', ...a], { encoding: 'utf8' });
  const ex = f => path.join(EX, f), all = ['--bill', `${ex('tokens-aws.csv')},${ex('tokens-gcp.json')}`, '--gateway', ex('tokens-litellm.csv')];
  const t = run(all);
  assert.equal(t.status, 0, t.stderr);
  assert.match(t.stdout, /same tokens at the cheapest observed rates would have cost \$8\.94 less/);
  assert.doesNotMatch(t.stdout, /jdoe-example/);
  const j = JSON.parse(run([...all, '--json', '--by', 'service', '--cost', 'effective', '--top', '1', '--from', '2026-12-01']).stdout);
  assert.deepEqual([j.cost, j.by, j.groups.top.length, j.from], ['effective', 'service', 1, '2026-12-01']);
  assert.equal(JSON.parse(run([...all, '--format', 'json']).stdout).models.length, 6);
  assert.match(run([...all, '--format', 'md']).stdout, /^# FOCUS token costs/);
  assert.equal(JSON.parse(run(['--gateway', ex('tokens-litellm.csv'), '--json', '--map', 'bedrock=Bedrock Gateway']).stdout).models.find(m => m.modelId.startsWith('llama')).provider, 'Bedrock Gateway', 'gateway only, --map');
  for (const [a, re] of [[[], /needs --bill/], [[...all, '--cost', 'list'], /--cost billed or effective/], [[...all, '--by', 'team'], /--by provider, principal or service/], [[...all, '--top', '0'], /--top/],
    [[...all, '--format', 'html'], /--format text, md or json/], [[...all, '--map', 'oops'], /--map gatewayProvider=BillProvider/], [[...all, '--from', 'nope'], /from: a UTC day/], [['--bill', path.join(EX, 'missing.csv')], /ENOENT/]]) {
    const r = run(a);
    assert.equal(r.status, 1, a.join(' '));
    assert.match(r.stderr, re);
  }
  assert.match(JSON.parse(run(['--json']).stdout).error, /needs --bill/);
  assert.match(spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }).stdout, /gpu-ledger focus-tokens --bill/);
});
