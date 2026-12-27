// The MCP server answers a malformed JSON-RPC message with an error and keeps serving. Before, a line that parsed
// as JSON but was not a request object (`null`, or a batch holding one), or an initialize whose params was null,
// threw outside any handler: the unhandled rejection ended the process, and the client lost every tool.
// JSON-RPC 2.0 (https://www.jsonrpc.org/specification), sections 4, 5.1 and 6: Invalid Request is -32600 with id null,
// Invalid params -32602, an empty batch gets one Invalid Request, and a response is not answered.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ping = id => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });

// every line goes in, stdin closes, the server should end on its own (exit 0, nothing on stderr)
function session(lines) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], { input: lines.join('\n') + '\n', encoding: 'utf8', timeout: 60000 });
  const out = r.stdout.split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
  return { status: r.status, stderr: r.stderr, out };
}
const byId = (out, id) => out.flat().filter(m => m.id === id);

test('a JSON null line gets Invalid Request, and the server keeps answering', () => {
  const s = session(['null', ping(2), '"text"', ping(3)]);
  assert.equal(s.stderr, '', 'no crash');
  assert.equal(s.status, 0);
  const invalid = byId(s.out, null);
  assert.equal(invalid.length, 2);
  for (const m of invalid) assert.equal(m.error.code, -32600);
  assert.deepEqual(byId(s.out, 2)[0].result, {});
  assert.deepEqual(byId(s.out, 3)[0].result, {});
});

test('initialize with params null is initialize with no params', () => {
  const s = session([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: null }), ping(2)]);
  assert.equal(s.stderr, '');
  assert.equal(s.status, 0);
  assert.equal(byId(s.out, 1)[0].result.serverInfo.name, 'aiinfra-tools');
  assert.equal(byId(s.out, 1)[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(byId(s.out, 2)[0].result, {});
});

test('a batch: a bad element gets its own Invalid Request, the good one its answer; an empty batch one Invalid Request', () => {
  const s = session([`[null, ${ping(5)}]`, '[]', ping(6)]);
  assert.equal(s.stderr, '');
  assert.equal(s.status, 0);
  const batch = s.out.find(Array.isArray);
  assert.ok(batch, 'the batch is answered with an array');
  assert.deepEqual(batch.map(m => (m.error ? m.error.code : m.result)), [-32600, {}]);
  const empty = s.out.filter(m => !Array.isArray(m) && m.id === null);
  assert.equal(empty.length, 1);
  assert.equal(empty[0].error.code, -32600);
  assert.deepEqual(byId(s.out, 6)[0].result, {});
});

test('params that are not an object, an id that is an object, and a response sent to the server', () => {
  const s = session([
    JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: 'size_inference' }),
    JSON.stringify({ jsonrpc: '2.0', id: { n: 1 }, method: 'ping' }),
    JSON.stringify({ jsonrpc: '2.0', id: 8, result: {} }),
    ping(9),
  ]);
  assert.equal(s.stderr, '');
  assert.equal(s.status, 0);
  assert.equal(byId(s.out, 7)[0].error.code, -32602);
  assert.equal(byId(s.out, null)[0].error.code, -32600);
  assert.equal(byId(s.out, 8).length, 0, 'a response is not answered');
  assert.deepEqual(byId(s.out, 9)[0].result, {});
  assert.equal(s.out.length, 3);
});
