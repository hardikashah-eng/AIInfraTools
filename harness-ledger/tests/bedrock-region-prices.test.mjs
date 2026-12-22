// A Claude model called through an Amazon Bedrock inference profile outside the US ("eu.", "apac.", "us-gov.", "jp.")
// or through a LiteLLM route ("bedrock/eu.…", "gemini/…") is priced like the same model called directly; before, only
// "us." and "global." profiles and a single prefix were read, and every other call was reported unpriced at $0.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeCode } from '../src/importers.mjs';
import { ledger } from '../src/ledger.mjs';
import { priceTable } from '../src/prices.mjs';

// model ids as Bedrock's inference profiles and LiteLLM's routes write them (Claude Sonnet 4.5, Haiku 4.5)
const SONNET = 'claude-sonnet-4-5-20250929-v1:0', HAIKU = 'claude-haiku-4-5-20251001-v1:0';

test('a Bedrock inference profile in any geography is priced as the model it names', () => {
  const t = priceTable();
  for (const geo of ['us', 'global', 'eu', 'apac', 'us-gov', 'jp', 'au']) {
    assert.equal(t.find(`${geo}.anthropic.${SONNET}`)?.key, 'claude-sonnet-4-5', `${geo}.anthropic.${SONNET}`);
  }
  assert.equal(t.find(`eu.anthropic.${HAIKU}`)?.key, 'claude-haiku-4-5');
});

test('routing prefixes stacked by a gateway are read one after another', () => {
  const t = priceTable();
  assert.equal(t.find(`bedrock/eu.anthropic.${SONNET}`)?.key, 'claude-sonnet-4-5');
  assert.equal(t.find(`bedrock/converse/apac.anthropic.${SONNET}`)?.key, 'claude-sonnet-4-5');
  assert.equal(t.find(`bedrock/us.anthropic.${SONNET}`)?.key, 'claude-sonnet-4-5');
  assert.equal(t.find('gemini/gemini-2.5-pro')?.key, 'gemini-2.5-pro');
  // unchanged: the forms read before, and ids that only look like a prefix
  assert.equal(t.find('anthropic/claude-sonnet-4-5')?.key, 'claude-sonnet-4-5');
  assert.equal(t.find('vertex_ai/claude-sonnet-4-5@20250929')?.key, 'claude-sonnet-4-5');
  assert.equal(t.find(`anthropic.${SONNET}`)?.key, 'claude-sonnet-4-5');
  assert.equal(t.find('gemini-2.5-flash-lite')?.key, 'gemini-2.5-flash-lite');
  assert.equal(t.find('gpt-5.5')?.key, 'gpt-5.5');
  assert.equal(t.find('eu.gpt-5'), null, 'a geography is read only before anthropic.');
});

test('a price file keyed by the full id keeps its own price', () => {
  const t = priceTable({ models: { [`eu.anthropic.${SONNET}`]: { input: 9 }, 'claude-sonnet-4-5': { input: 3 } } });
  assert.equal(t.find(`eu.anthropic.${SONNET}`).input, 9);
  assert.equal(t.find(`apac.anthropic.${SONNET}`).input, 3);
});

test('Claude Code on Bedrock in the EU: the report prices every call, as for the US profile', () => {
  const line = geo => JSON.stringify({ type: 'assistant', sessionId: 's1', uuid: `u-${geo}`, requestId: `r-${geo}`, timestamp: '2026-12-01T10:00:00Z',
    message: { id: `m-${geo}`, model: `${geo}.anthropic.${SONNET}`, content: [], usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 500 } } });
  const cost = geo => ledger(claudeCode(line(geo))).report.totals;
  const us = cost('us'), eu = cost('eu');
  assert.equal(us.unpricedCalls, 0);
  assert.equal(eu.unpricedCalls, 0, `unpriced: ${eu.unpricedModels}`);
  assert.ok(eu.cost > 0);
  assert.equal(eu.cost, us.cost);
});
