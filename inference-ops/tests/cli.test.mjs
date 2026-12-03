// The dispatcher and the shared helpers: argument parsing, the input formats, output, and every command's contract.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseCsv, parseRecords, parseYaml, toYaml, parseProm, promSum, promDelta, table, fmt, num, need, UsageError, modelFacts, gpuFacts, emit } from '../src/cli.mjs';
import { commands, load, main } from '../tools/inference.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), ...args], { encoding: 'utf8' });

test('arguments: values, =, flags, repeats, positionals', () => {
  const o = parseArgs(['a', '--x', '1', '--y=2', '--json', '--m', 'p', '--m', 'q', '--f', '--z', '3'], { bool: ['f'], multi: ['m'] });
  assert.deepEqual(o, { _: ['a'], x: '1', y: '2', json: true, m: ['p', 'q'], f: true, z: '3' });
  assert.equal(parseArgs(['--last']).last, true);
  assert.equal(num({ k: '2.5' }, 'k', 1), 2.5);
  assert.equal(num({}, 'k', 7), 7);
  assert.throws(() => num({ k: 'x' }, 'k', 1), UsageError);
  assert.throws(() => need({ a: 1 }, 'a', 'b'), /missing --b/);
});

test('CSV, JSON, JSON lines', () => {
  assert.deepEqual(parseCsv('a,b,c\n1,"x, ""y""",\r\n2,z,3.5\n\n'), [{ a: 1, b: 'x, "y"', c: '' }, { a: 2, b: 'z', c: 3.5 }]);
  assert.deepEqual(parseRecords('[{"a":1}]'), [{ a: 1 }]);
  assert.deepEqual(parseRecords('{"a":1}\n\n{"a":2}\n'), [{ a: 1 }, { a: 2 }]);
  assert.deepEqual(parseRecords('{"a":1}', 'x.jsonl'), [{ a: 1 }]);
  assert.deepEqual(parseRecords('a\n1', 'f.csv'), [{ a: 1 }]);
  assert.deepEqual(parseRecords(''), []);
  assert.throws(() => parseRecords('{"a":1}\n{bad', 'f.jsonl'), /line 2/);
});

test('YAML subset: a LiteLLM config round-trips', () => {
  const y = `# gateway
model_list:
  - model_name: chat            # on-prem first
    litellm_params:
      model: hosted_vllm/llama
      api_base: "http://vllm.eu:8000/v1"
      rpm: 600
    model_info: { region: eu-west-1, tags: [onprem, "eu"] }
  - model_name: chat
    litellm_params:
      model: bedrock/llama
      aws_region_name: us-east-1
router_settings:
  fallbacks: [{"chat": ["chat-us"]}]
  enable: true
  note: |
    two lines
    here
empty:
list_of_scalars:
- a
- 'b c'
- 3
`;
  const v = parseYaml(y);
  assert.equal(v.model_list.length, 2);
  assert.equal(v.model_list[0].litellm_params.api_base, 'http://vllm.eu:8000/v1');
  assert.equal(v.model_list[0].litellm_params.rpm, 600);
  assert.deepEqual(v.model_list[0].model_info, { region: 'eu-west-1', tags: ['onprem', 'eu'] });
  assert.equal(v.model_list[1].litellm_params.aws_region_name, 'us-east-1');
  assert.deepEqual(v.router_settings.fallbacks, [{ chat: ['chat-us'] }]);
  assert.equal(v.router_settings.enable, true);
  assert.equal(v.router_settings.note, 'two lines\nhere\n');
  assert.equal(v.empty, null);
  assert.deepEqual(v.list_of_scalars, ['a', 'b c', 3]);
  assert.deepEqual(parseYaml(toYaml(v)), v);
  assert.deepEqual(parseYaml(toYaml({ a: [], b: {}, c: [[1, 2], { d: 'x: y' }], e: 'true', f: '007' })), { a: [], b: {}, c: [[1, 2], { d: 'x: y' }], e: 'true', f: '007' });
  assert.equal(parseYaml('just text'), 'just text');
  assert.throws(() => parseYaml('a: 1\n  b: 2'), /indentation/);
});

test('Prometheus text: labels, sums, counter deltas with resets', () => {
  const a = parseProm('# HELP x\nvllm:x_total{model_name="m",position="0"} 10\nvllm:x_total{model_name="m",position="1"} 4\nvllm:y{l="a\\"b"} 2 1700000000\nbad line\nh_bucket{le="+Inf"} +Inf');
  assert.equal(a.length, 4);
  assert.equal(a[2].labels.l, 'a"b');
  assert.equal(promSum(a, 'vllm:x'), 14);
  assert.equal(promSum(a, 'vllm:x', { position: '1' }), 4);
  assert.equal(promSum(a, 'nope'), null);
  const b = parseProm('vllm:x_total{model_name="m",position="0"} 25\nvllm:x_total{model_name="m",position="1"} 1');
  assert.equal(promDelta(a, b, 'vllm:x', { position: '0' }), 15);
  assert.equal(promDelta(a, b, 'vllm:x', { position: '1' }), 1, 'a reset counts from zero');
});

test('tables, formats, catalog facts', () => {
  const t = table([{ a: 'x', b: 1 }, { a: 'longer', b: 22 }], [['name', r => r.a], ['n', r => r.b, 'r']]);
  assert.equal(t.split('\n')[3], 'longer  22');
  assert.equal(fmt.pct(0.123, 1), '12.3%');
  assert.equal(fmt.usd(1234.5), '$1,235');
  assert.equal(fmt.usd(-2), '-$2.00');
  assert.equal(fmt.s(90), '1.5 min');
  assert.equal(fmt.gb(2.5e12), '2.50 TB');
  assert.equal(fmt.n(null), '–');
  const m = modelFacts('llama31-8b', { kvprec: 'bf16' });
  assert.equal(m.kvBytesPerToken, 2 * 32 * 8 * 128 * 2, 'Llama 3.1 8B: 128 KiB of KV per token in bf16');
  assert.throws(() => modelFacts('nope'), UsageError);
  assert.equal(gpuFacts('H100').hbmBytes, 80e9);
  assert.throws(() => gpuFacts('nope'), UsageError);
});

test('emit writes JSON, YAML or text', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'io-'));
  const w = process.stdout.write; process.stdout.write = () => true;
  try {
    for (const f of ['a.json', 'a.yaml', 'a.txt']) emit({ out: path.join(d, f) }, { k: 1 }, r => `k=${r.k}`);
  } finally { process.stdout.write = w; }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d, 'a.json'), 'utf8')), { k: 1 });
  assert.equal(fs.readFileSync(path.join(d, 'a.yaml'), 'utf8'), 'k: 1\n');
  assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'k=1\n');
});

test('every command: metadata, a doc page, help, a usage error exits 2', async () => {
  const cs = commands();
  assert.ok(cs.length >= 1);
  for (const c of cs) {
    const { meta, run } = await load(c);
    assert.equal(meta.name, c);
    assert.ok(meta.what && meta.usage.includes(`aiinfra inference ${c}`), c);
    assert.equal(typeof run, 'function');
    assert.ok(fs.existsSync(path.join(ROOT, 'docs', c + '.md')), `docs/${c}.md`);
    const h = cli([c, '--help']);
    assert.equal(h.status, 0); assert.match(h.stdout, new RegExp(`aiinfra inference ${c}`));
  }
  const top = cli(['--help']);
  assert.equal(top.status, 0);
  for (const c of cs) assert.match(top.stdout, new RegExp(`\\n  ${c} `));
  assert.equal(cli(['no-such-command']).status, 2);
  assert.equal(await main(['help']), 0);
});
