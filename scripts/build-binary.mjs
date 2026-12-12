#!/usr/bin/env node
// Build a single-file aiinfra executable for this machine's platform and architecture (Node.js single executable
// applications: https://nodejs.org/api/single-executable-applications.html).
//
//   node scripts/build-binary.mjs [--out dist/bin] [--node PATH] [--postject PATH] [--payload-only]
//
// It packs the files the npm package ships (`npm pack --dry-run`) into one payload, writes the SEA configuration with
// that payload and its metadata as assets and scripts/sea/launcher.cjs as the main script, copies the Node.js binary,
// and injects the blob with postject (fetched with npx unless --postject names one). On macOS it removes Node's
// signature first and signs the result ad hoc, as the Node.js documentation describes. The result is unsigned:
// dist/bin/aiinfra-<os>-<arch>[.exe] and a .sha256 file next to it. --payload-only stops after the payload and the
// SEA blob (no Node.js copy, no injection).
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const L = createRequire(import.meta.url)('./sea/launcher.cjs');
export const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
export const POSTJECT = 'postject@1.0.0-alpha.6';
const WIN = process.platform === 'win32';

export const targetName = (platform = process.platform, arch = process.arch) => `aiinfra-${platform === 'win32' ? 'win' : platform}-${arch}${platform === 'win32' ? '.exe' : ''}`;

// the files `npm pack` would publish, as paths relative to the repository
export function packageFiles(root = ROOT) {
  const r = spawnSync(WIN ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', shell: WIN, maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`npm pack --dry-run failed: ${(r.stderr || r.error || '').toString().trim()}`);
  const files = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')))[0].files.map(f => f.path.replace(/\\/g, '/'));
  if (!files.includes('package.json') || !files.includes(L.DEFAULT_ENTRY)) throw new Error('npm pack lists no package.json or bin/aiinfra.mjs');
  return files.sort();
}

export function buildPayload(files, root = ROOT) {
  const gz = L.pack(files.map(p => ({ path: p, data: fs.readFileSync(path.join(root, p)) })));
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  return { gz, meta: { version, hash: L.sha256(gz), files: files.length, bytes: files.reduce((a, p) => a + fs.statSync(path.join(root, p)).size, 0) } };
}

function run(cmd, args, what) {
  const r = spawnSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], shell: WIN && !/\.exe$/i.test(cmd) });
  if (r.status !== 0) throw new Error(`${what} failed (${cmd} ${args.join(' ')}): exit ${r.status ?? r.error?.message}`);
}

export function build({ out = path.join(ROOT, 'dist', 'bin'), node = process.execPath, postject = null, payloadOnly = false, files = null } = {}) {
  const work = path.join(out, '.sea-work');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  const { gz, meta } = buildPayload(files || packageFiles());
  fs.writeFileSync(path.join(work, 'payload.bin'), gz);
  fs.writeFileSync(path.join(work, 'meta.json'), JSON.stringify(meta));
  const config = { main: path.join(ROOT, 'scripts', 'sea', 'launcher.cjs'), output: path.join(work, 'sea-prep.blob'), disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false,
    assets: { payload: path.join(work, 'payload.bin'), meta: path.join(work, 'meta.json') } };
  fs.writeFileSync(path.join(work, 'sea-config.json'), JSON.stringify(config, null, 1));
  run(node, ['--experimental-sea-config', path.join(work, 'sea-config.json')], 'writing the SEA blob');
  const result = { meta, payloadBytes: gz.length, blob: config.output };
  if (payloadOnly) return result;

  const bin = path.join(out, targetName());
  fs.rmSync(bin, { force: true });
  fs.copyFileSync(node, bin);
  fs.chmodSync(bin, 0o755);
  if (process.platform === 'darwin') run('codesign', ['--remove-signature', bin], 'removing the Node.js signature');
  const inject = [bin, 'NODE_SEA_BLOB', config.output, '--sentinel-fuse', FUSE, ...(process.platform === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : [])];
  if (postject) run(postject, inject, 'postject');
  else run(WIN ? 'npx.cmd' : 'npx', ['--yes', POSTJECT, ...inject], 'postject');
  if (process.platform === 'darwin') run('codesign', ['--sign', '-', bin], 'ad-hoc signing');
  const digest = L.sha256(fs.readFileSync(bin));
  fs.writeFileSync(bin + '.sha256', `${digest}  ${path.basename(bin)}\n`);
  fs.rmSync(work, { recursive: true, force: true });
  return { ...result, bin, sha256: digest, bytes: fs.statSync(bin).size };
}

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--payload-only') o.payloadOnly = true;
    else if (['--out', '--node', '--postject'].includes(a) && argv[i + 1]) o[a.slice(2)] = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const o = args(process.argv.slice(2));
    if (o.help) { process.stdout.write('node scripts/build-binary.mjs [--out dist/bin] [--node PATH] [--postject PATH] [--payload-only]\n'); process.exit(0); }
    const r = build(o);
    process.stdout.write(JSON.stringify({ ...r, blob: undefined }, null, 1) + '\n');
  } catch (e) { process.stderr.write(`build-binary: ${e.message}\n`); process.exit(1); }
}
