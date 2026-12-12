// The single-file binaries: the payload format, where it is extracted, what the launcher runs, and (with
// AIINFRA_BINARY=PATH or AIINFRA_BINARY_TEST=1) a real binary end to end.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { targetName, packageFiles, buildPayload, build } from '../scripts/build-binary.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const L = createRequire(import.meta.url)('../scripts/sea/launcher.cjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aiinfra-bin-'));
const raw = (index, bytes = Buffer.alloc(0)) => {
  const head = Buffer.from(JSON.stringify(index)); const len = Buffer.alloc(4); len.writeUInt32LE(head.length, 0);
  return zlib.gzipSync(Buffer.concat([L.MAGIC, len, head, bytes]));
};

test('payload: pack and unpack round-trip, byte for byte, in order', () => {
  const files = [{ path: 'package.json', data: Buffer.from('{"version":"1.2.3"}') }, { path: 'bin/aiinfra.mjs', data: Buffer.from('x') }, { path: 'a/b/empty', data: Buffer.alloc(0) },
    { path: 'img/blob.bin', data: Buffer.from([0, 255, 10, 13, 0]) }];
  const back = L.unpack(L.pack(files));
  assert.deepEqual(back.map(f => [f.path, Buffer.from(f.data).toString('hex')]), files.map(f => [f.path, f.data.toString('hex')]));
  assert.match(L.sha256(Buffer.from('a')), /^[0-9a-f]{64}$/);
});

test('payload: paths that escape the root, duplicates and damaged payloads are refused', () => {
  for (const p of ['../x', 'a/../../x', '/etc/passwd', 'C:/x', 'c:x', 'a\\b', 'a//b', './a', 'a/./b', 'a/', '', 'a\0b', 7, null, 'x'.repeat(1025)]) {
    assert.throws(() => L.checkPath(p), /bad path|escapes/, JSON.stringify(p));
    assert.throws(() => L.unpack(raw([{ path: p, size: 0 }])), /bad path|escapes/, JSON.stringify(p));
  }
  assert.throws(() => L.pack([{ path: 'a', data: Buffer.from('1') }, { path: 'a', data: Buffer.from('2') }]), /duplicate/);
  assert.throws(() => L.unpack(raw([{ path: 'a', size: 0 }, { path: 'a', size: 0 }])), /duplicate/);
  assert.throws(() => L.unpack(zlib.gzipSync(Buffer.from('NOTMAGIC0000'))), /not an aiinfra payload/);
  assert.throws(() => L.unpack(raw([{ path: 'a', size: 5 }], Buffer.from('ab'))), /truncated/);
  assert.throws(() => L.unpack(raw([{ path: 'a', size: 1 }], Buffer.from('ab'))), /trailing/);
  assert.throws(() => L.unpack(raw([{ path: 'a', size: -1 }])), /bad payload index entry/);
  assert.throws(() => L.unpack(raw({ a: 1 })), /not a list/);
  const bad = Buffer.concat([L.MAGIC, Buffer.from([200, 0, 0, 0]), Buffer.from('[]')]);
  assert.throws(() => L.unpack(zlib.gzipSync(bad)), /truncated/);
  const notJson = Buffer.concat([L.MAGIC, Buffer.from([2, 0, 0, 0]), Buffer.from('{x')]);
  assert.throws(() => L.unpack(zlib.gzipSync(notJson)), /not JSON/);
});

test('cache directory: AIINFRA_HOME, then the platform\'s cache folder; named by version and payload hash', () => {
  const meta = { version: '0.7.0', hash: 'ab'.repeat(32) };
  assert.equal(L.cacheDir(meta, { platform: 'linux', env: { AIINFRA_HOME: '/opt/ai' }, home: '/h' }), '/opt/ai/0.7.0-abababababababab');
  assert.equal(L.cacheDir(meta, { platform: 'linux', env: {}, home: '/home/u' }), '/home/u/.cache/aiinfra-tools/0.7.0-abababababababab');
  assert.equal(L.cacheDir(meta, { platform: 'linux', env: { XDG_CACHE_HOME: '/x' }, home: '/home/u' }), '/x/aiinfra-tools/0.7.0-abababababababab');
  assert.equal(L.cacheDir(meta, { platform: 'darwin', env: { XDG_CACHE_HOME: '/x' }, home: '/Users/u' }), '/Users/u/Library/Caches/aiinfra-tools/0.7.0-abababababababab');
  assert.equal(L.cacheDir(meta, { platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, home: 'C:\\Users\\u' }), 'C:\\Users\\u\\AppData\\Local\\aiinfra-tools\\0.7.0-abababababababab');
  assert.equal(L.cacheDir(meta, { platform: 'win32', env: {}, home: 'C:\\Users\\u' }), 'C:\\Users\\u\\AppData\\Local\\aiinfra-tools\\0.7.0-abababababababab');
  assert.throws(() => L.cacheDir({ version: '../x', hash: meta.hash }, { platform: 'linux', env: {}, home: '/h' }), /bad binary metadata/);
  assert.throws(() => L.cacheDir({ version: '1', hash: 'nothex' }, { platform: 'linux', env: {}, home: '/h' }), /bad binary metadata/);
});

test('extraction: once, atomically, checked against the hash; a finished tree is reused', () => {
  const gz = L.pack([{ path: 'package.json', data: Buffer.from('{}') }, { path: 'bin/aiinfra.mjs', data: Buffer.from('// x') }]);
  const meta = { version: '1.0.0', hash: L.sha256(gz) };
  const base = tmp(), dir = path.join(base, 'v');
  assert.equal(L.ensureExtracted(gz, meta, dir), dir);
  assert.equal(fs.readFileSync(path.join(dir, 'bin', 'aiinfra.mjs'), 'utf8'), '// x');
  assert.equal(fs.readFileSync(path.join(dir, '.complete'), 'utf8').trim(), meta.hash);
  assert.deepEqual(fs.readdirSync(base), ['v'], 'no temporary directory is left behind');
  fs.writeFileSync(path.join(dir, 'marker'), '1');
  L.ensureExtracted(gz, meta, dir);
  assert.ok(fs.existsSync(path.join(dir, 'marker')), 'a finished tree is not extracted again');
  // an unfinished tree (no .complete) is replaced
  const half = path.join(base, 'half'); fs.mkdirSync(half); fs.writeFileSync(path.join(half, 'junk'), '1');
  L.ensureExtracted(gz, meta, half);
  assert.ok(!fs.existsSync(path.join(half, 'junk'))); assert.ok(fs.existsSync(path.join(half, 'package.json')));
  // a damaged payload is refused before anything is written
  const other = path.join(base, 'other');
  assert.throws(() => L.ensureExtracted(gz, { ...meta, hash: '0'.repeat(64) }, other), /damaged/);
  assert.ok(!fs.existsSync(other));
});

test('dispatch: the default entry, a bundled script, the busybox name, the info flag, Node options refused', () => {
  const root = '/c/0.7.0-x', bins = { aiinfra: 'bin/aiinfra.mjs', 'aiinfra-tools': 'bin/aiinfra.mjs', fleetops: 'fleetops/tools/fleetops.mjs', 'gpu-health': 'gpu-health/tools/gpu-health.mjs' };
  const d = (argv, invoked = '/usr/local/bin/aiinfra-linux-x64', platform = 'linux') => L.decide({ argv, invoked, root, bins, platform });
  assert.deepEqual(d(['sizer', '--help']), { script: '/c/0.7.0-x/bin/aiinfra.mjs', args: ['sizer', '--help'] });
  assert.deepEqual(d([]), { script: '/c/0.7.0-x/bin/aiinfra.mjs', args: [] });
  assert.deepEqual(d(['/c/0.7.0-x/inference-ops/tools/inference.mjs', 'probes']), { script: '/c/0.7.0-x/inference-ops/tools/inference.mjs', args: ['probes'] });
  assert.match(d(['/etc/evil.mjs']).error, /only the scripts bundled/);
  assert.match(d(['/c/0.7.0-x/../0.6.0/bin/aiinfra.mjs']).error, /only the scripts bundled/);
  assert.match(d(['./local.mjs']).error, /only the scripts bundled/);
  assert.deepEqual(d(['help'], '/usr/local/bin/fleetops'), { script: '/c/0.7.0-x/fleetops/tools/fleetops.mjs', args: ['help'] });
  assert.deepEqual(d(['x'], 'gpu-health'), { script: '/c/0.7.0-x/gpu-health/tools/gpu-health.mjs', args: ['x'] });
  assert.equal(d(['x'], '/usr/bin/aiinfra').script, '/c/0.7.0-x/bin/aiinfra.mjs');
  assert.equal(d(['x'], 'unknown-name').script, '/c/0.7.0-x/bin/aiinfra.mjs');
  assert.deepEqual(d(['--aiinfra-binary-info']), { info: true });
  for (const f of ['--inspect', '--inspect-brk=0', '-e', '--eval', '-p', '--require', '-r', '--import=x', '--experimental-vm-modules', '--test', '--watch', '--max-old-space-size=4096'])
    assert.match(d([f]).error, /is a Node\.js option/, f);
  for (const ok of ['--help', '-h', '--version', '-v', 'version', '--json']) assert.ok(d([ok]).script, ok);
  // Windows: .exe names and drive paths
  const w = (argv, invoked) => L.decide({ argv, invoked, root: 'C:\\c\\0.7.0-x', bins, platform: 'win32' });
  assert.deepEqual(w(['help'], 'C:\\tools\\fleetops.exe'), { script: 'C:\\c\\0.7.0-x\\fleetops\\tools\\fleetops.mjs', args: ['help'] });
  assert.deepEqual(w(['C:\\c\\0.7.0-x\\bin\\report.mjs', 'a'], 'C:\\tools\\aiinfra-win-x64.exe'), { script: 'C:\\c\\0.7.0-x\\bin\\report.mjs', args: ['a'] });
  assert.match(w(['D:\\x.mjs'], 'aiinfra.exe').error, /only the scripts bundled/);
});

test('build: the binary name, the files npm ships, and the payload they make', () => {
  assert.equal(targetName('linux', 'x64'), 'aiinfra-linux-x64');
  assert.equal(targetName('darwin', 'arm64'), 'aiinfra-darwin-arm64');
  assert.equal(targetName('win32', 'x64'), 'aiinfra-win-x64.exe');
  const files = packageFiles();
  for (const f of ['package.json', 'bin/aiinfra.mjs', 'fleetops/tools/fleetops.mjs', 'inference-ops/tools/inference.mjs', 'mcp/server.mjs', 'LICENSE', 'NOTICE']) assert.ok(files.includes(f), f);
  assert.ok(!files.some(f => /(^|\/)tests\//.test(f) && !f.startsWith('fleetops/tests/fixtures/real/')), 'no tests');
  assert.ok(!files.some(f => f.startsWith('dist/') || f.startsWith('.claude/') || f.startsWith('node_modules/')));
  const { gz, meta } = buildPayload(['package.json', 'bin/aiinfra.mjs']);
  assert.equal(meta.version, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  assert.equal(meta.hash, L.sha256(gz)); assert.equal(meta.files, 2);
  assert.deepEqual(L.unpack(gz).map(f => f.path), ['package.json', 'bin/aiinfra.mjs']);
  // the SEA blob, without copying Node or injecting
  const out = tmp();
  const r = build({ out, payloadOnly: true, files: ['package.json', 'bin/aiinfra.mjs'] });
  assert.ok(fs.statSync(r.blob).size > r.payloadBytes);
});

// End to end on a real binary: AIINFRA_BINARY=PATH (CI builds one per platform), or AIINFRA_BINARY_TEST=1 to build one
// here (fetches postject with npx).
const prebuilt = process.env.AIINFRA_BINARY;
const skip = !prebuilt && process.env.AIINFRA_BINARY_TEST !== '1' && 'set AIINFRA_BINARY=PATH, or AIINFRA_BINARY_TEST=1 to build one (needs npx postject)';
test('a real binary: help, the sizer, a tool started through process.execPath, the info flag, a busybox name', { skip, timeout: 240000 }, t => {
  let bin = prebuilt && path.resolve(prebuilt);
  if (!bin) {
    try { bin = build({ out: tmp() }).bin; } catch (e) { t.skip(`could not build a binary here: ${e.message}`); return; }
  }
  const home = tmp();
  const env = { ...process.env, AIINFRA_HOME: home };
  const run = (args, exe = bin) => spawnSync(exe, args, { encoding: 'utf8', env, timeout: 60000 });
  const info = run(['--aiinfra-binary-info']);
  assert.equal(info.status, 0, info.stderr);
  const meta = JSON.parse(info.stdout);
  assert.equal(meta.version, JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
  assert.ok(meta.cacheDir.startsWith(fs.realpathSync(home)), meta.cacheDir);
  assert.ok(fs.existsSync(path.join(meta.cacheDir, '.complete')));
  const help = run(['--help']);
  assert.equal(help.status, 0, help.stderr); assert.match(help.stdout, /AIInfraTools from one command/);
  const sizer = run(['sizer', '--model', 'llama33-70b', '--gpu', 'H100', '--json']);
  assert.equal(sizer.status, 0, sizer.stderr); assert.equal(JSON.parse(sizer.stdout).modelId, 'llama33-70b');
  const inf = run(['inference', '--help']);
  assert.equal(inf.status, 0, inf.stderr); assert.match(inf.stdout, /aiinfra inference/);
  const fo = run(['fleetops', 'serving', 'models']);
  assert.equal(fo.status, 0, fo.stderr); assert.match(fo.stdout, /llama33-70b/);
  assert.equal(run(['--inspect']).status, 2);
  // a copy named after a command runs that command
  const copy = path.join(tmp(), process.platform === 'win32' ? 'fleetops.exe' : 'fleetops');
  fs.copyFileSync(bin, copy); fs.chmodSync(copy, 0o755);
  const bb = run(['help'], copy);
  assert.equal(bb.status, 0, bb.stderr); assert.match(bb.stdout, /fleetops/);
});
