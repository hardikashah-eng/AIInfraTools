// A required MCP argument sent as JSON null is missing, as undefined and '' are: the tool answers "missing required
// argument" instead of running its command with the word "null" (on main, what_fits with nodes: null answered, with
// no error, that every catalog model carries 0 requests per second).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, callTool, handle } from '../mcp/server.mjs';

test('what_fits with nodes: null is an error, not an empty answer', async () => {
  const r = await callTool('what_fits', { gpu: 'H100', nodes: null });
  assert.equal(r.isError, true, r.content[0].text.slice(0, 200));
  assert.match(r.content[0].text, /missing required argument: nodes/);
  assert.equal(r.structuredContent, undefined);
});

test('what_fits with gpu: null is an error, not a GPU called "null"', async () => {
  const r = await callTool('what_fits', { gpu: null, nodes: 2 });
  assert.equal(r.isError, true, r.content[0].text.slice(0, 200));
  assert.match(r.content[0].text, /missing required argument: gpu/);
});

test('every tool refuses null for each required argument before running anything', async () => {
  const withRequired = TOOLS.filter(t => (t.input.required || []).length);
  assert.ok(withRequired.length >= 20, `tools with required arguments: ${withRequired.length}`);
  for (const t of withRequired) {
    const first = t.input.required[0];
    const r = await callTool(t.name, { [first]: null });
    assert.equal(r.isError, true, `${t.name}: ${r.content[0].text.slice(0, 200)}`);
    assert.equal(r.content[0].text, `missing required argument: ${first}`, t.name);
  }
});

test('over JSON-RPC: tools/call with a null required argument gets the same error result', async () => {
  const res = await handle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'size_inference', arguments: { model: null } } });
  assert.equal(res.id, 7);
  assert.equal(res.result.isError, true);
  assert.equal(res.result.content[0].text, 'missing required argument: model');
});

test('undefined and empty string are still missing, and 0 is still a value', async () => {
  for (const v of [undefined, '']) {
    const r = await callTool('what_fits', { gpu: 'H100', nodes: v });
    assert.equal(r.content[0].text, 'missing required argument: nodes');
  }
  // 0 nodes is a value the CLI judges for itself; the server must not call it missing
  const z = await callTool('what_fits', { gpu: 'H100', nodes: 0 });
  assert.doesNotMatch(z.content[0].text, /missing required argument/);
});
