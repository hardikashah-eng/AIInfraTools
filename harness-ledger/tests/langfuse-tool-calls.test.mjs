// Langfuse GENERATION tool calls in the Vercel AI SDK shape keep their name, id and arguments.
// Shapes: AI SDK 4's ToolCall is { toolCallId, toolName, args } and AI SDK 5's tool-call part is
// { type: 'tool-call', toolCallId, toolName, input } (ai-sdk.dev docs, generateText result toolCalls).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { langfuse } from '../src/importers.mjs';
import { analyzeSession } from '../src/waste.mjs';
import { priceTable, priceCalls } from '../src/prices.mjs';

const gen = (id, sec, toolCalls) => ({ id, traceId: 't', sessionId: 's', type: 'GENERATION', model: 'm',
  startTime: `2026-12-01T10:00:${String(sec).padStart(2, '0')}Z`, endTime: `2026-12-01T10:00:${String(sec + 1).padStart(2, '0')}Z`,
  usageDetails: { input: 1000, output: 20 }, output: { text: '', toolCalls } });
const repeats = cs => analyzeSession(priceCalls(cs, priceTable({ models: { m: { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 } } })))
  .filter(f => f.cause === 'repeated-tool-call');

test('langfuse: AI SDK tool calls keep name, id and arguments; different calls are not repeats', () => {
  const cs = langfuse(JSON.stringify({ data: [
    gen('g1', 0, [{ toolCallId: 'call_1', toolName: 'readFile', args: { path: 'a.ts' } }]),
    gen('g2', 10, [{ toolCallId: 'call_2', toolName: 'search', args: { q: 'cache' } }]),
  ] }));
  assert.deepEqual(cs.map(c => c.toolCalls.map(t => [t.name, t.id])), [[['readFile', 'call_1']], [['search', 'call_2']]]);
  assert.notEqual(cs[0].toolCalls[0].argHash, cs[1].toolCalls[0].argHash);
  assert.deepEqual(repeats(cs), [], 'two different calls are not a repeat');
});

test('langfuse: AI SDK 5 input key; the same call twice is still a repeat', () => {
  const cs = langfuse(JSON.stringify({ data: [
    gen('g1', 0, [{ type: 'tool-call', toolCallId: 'c1', toolName: 'readFile', input: { path: 'a.ts' } }]),
    gen('g2', 10, [{ type: 'tool-call', toolCallId: 'c2', toolName: 'readFile', input: { path: 'b.ts' } }]),
    gen('g3', 20, [{ type: 'tool-call', toolCallId: 'c3', toolName: 'readFile', input: { path: 'a.ts' } }]),
  ] }));
  assert.deepEqual(repeats(cs).map(f => [f.at, f.tool]), [['g3', 'readFile']]);
});

test('langfuse: a TOOL observation fills in the AI SDK call it answers, not a second call', () => {
  const cs = langfuse(JSON.stringify({ data: [
    gen('g1', 0, [{ toolCallId: 'call_1', toolName: 'readFile', args: { path: 'a.ts' } }]),
    { id: 'tool1', traceId: 't', type: 'TOOL', name: 'readFile', startTime: '2026-12-01T10:00:02Z', output: 'x'.repeat(400) },
  ] }));
  assert.deepEqual(cs[0].toolCalls.map(t => [t.name, t.id, t.resultTokens]), [['readFile', 'call_1', 100]]);
});

test('langfuse: OpenAI-shape tool calls read as before; a null entry is skipped, not a crash', () => {
  const [c] = langfuse(JSON.stringify({ data: [
    gen('g1', 0, [{ id: 'call_9', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SD"}' } }, null]),
  ] }));
  assert.deepEqual(c.toolCalls.map(t => [t.name, t.id]), [['get_weather', 'call_9']]);
});
