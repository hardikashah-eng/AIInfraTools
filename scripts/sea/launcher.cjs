'use strict';
// The launcher inside the single-file aiinfra binaries (Node.js single executable applications; see
// scripts/build-binary.mjs and docs/BINARIES.md).
//
// The binary is Node.js with two assets injected: `payload`, the files the npm package ships (an index and their bytes,
// gzipped), and `meta` (version and the payload's SHA-256). On first run the launcher checks the hash, extracts the
// payload into a versioned cache directory (written to a temporary directory and renamed into place, so a crash or a
// second process never sees half a tree), and then behaves like `node` running the package:
//
//   aiinfra-linux-x64 sizer --model …      runs bin/aiinfra.mjs (or the tool the binary is named after: fleetops, …)
//   aiinfra-linux-x64 <root>/x/y.mjs …     runs that script: how bin/aiinfra.mjs and the MCP server start a tool,
//                                          with spawn(process.execPath, [script, …args])
//   aiinfra-linux-x64 --aiinfra-binary-info  version, payload hash and cache directory
//
// Inside a binary, require() reaches only Node's built-in modules, so this file needs nothing else. Outside one, it
// exports the pure functions (pack, unpack, cacheDir, decide …) for the build script and the tests.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');

const MAGIC = Buffer.from('AIINFRA1');
const INFO_FLAG = '--aiinfra-binary-info';
const DEFAULT_ENTRY = 'bin/aiinfra.mjs';
// Node's own options: a binary cannot honour them (they are read by node before any script runs)
const NODE_FLAG = /^(-[epric]|--(eval|print|require|import|loader|experimental-[\w-]+|inspect[\w-]*|test[\w-]*|watch[\w-]*|max-old-space-size|stack-size|enable-source-maps|no-warnings|trace-[\w-]+|env-file|input-type|conditions|run|check|interactive))(=|$)/;

// ---- the payload ----------------------------------------------------------------------------------------------------
// files: [{ path: 'bin/aiinfra.mjs', data: Buffer }] → gzip(MAGIC, uint32 index length, JSON index, bytes …)
function pack(files) {
  const seen = new Set();
  const index = files.map(f => {
    const p = checkPath(f.path);
    if (seen.has(p)) throw new Error(`duplicate path in payload: ${p}`);
    seen.add(p);
    return { path: p, size: f.data.length };
  });
  const head = Buffer.from(JSON.stringify(index), 'utf8');
  const len = Buffer.alloc(4); len.writeUInt32LE(head.length, 0);
  return zlib.gzipSync(Buffer.concat([MAGIC, len, head, ...files.map(f => f.data)]), { level: 9 });
}

// a payload path must stay inside the extraction root: relative, forward slashes, no '..', no drive or device names
function checkPath(p) {
  if (typeof p !== 'string' || !p || p.length > 1024) throw new Error(`bad path in payload: ${JSON.stringify(p)}`);
  if (/[\0\\:]/.test(p) || p.startsWith('/') || /^[A-Za-z]:/.test(p)) throw new Error(`path escapes the root: ${p}`);
  const parts = p.split('/');
  if (parts.some(s => s === '' || s === '.' || s === '..')) throw new Error(`path escapes the root: ${p}`);
  return p;
}

function unpack(gz) {
  const buf = zlib.gunzipSync(gz);
  if (buf.length < 12 || !buf.subarray(0, 8).equals(MAGIC)) throw new Error('not an aiinfra payload');
  const n = buf.readUInt32LE(8);
  if (12 + n > buf.length) throw new Error('payload index is truncated');
  let index;
  try { index = JSON.parse(buf.subarray(12, 12 + n).toString('utf8')); } catch { throw new Error('payload index is not JSON'); }
  if (!Array.isArray(index)) throw new Error('payload index is not a list');
  let at = 12 + n;
  const seen = new Set(), out = [];
  for (const e of index) {
    if (!e || typeof e !== 'object' || !Number.isInteger(e.size) || e.size < 0) throw new Error('bad payload index entry');
    const p = checkPath(e.path);
    if (seen.has(p)) throw new Error(`duplicate path in payload: ${p}`);
    seen.add(p);
    if (at + e.size > buf.length) throw new Error(`payload is truncated at ${p}`);
    out.push({ path: p, data: buf.subarray(at, at + e.size) });
    at += e.size;
  }
  if (at !== buf.length) throw new Error('payload has trailing bytes');
  return out;
}

const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

// ---- where it is extracted -------------------------------------------------------------------------------------------
function cacheBase({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (env.AIINFRA_HOME) return env.AIINFRA_HOME;
  if (platform === 'win32') return p.join(env.LOCALAPPDATA || p.join(home, 'AppData', 'Local'), 'aiinfra-tools');
  if (platform === 'darwin') return p.join(home, 'Library', 'Caches', 'aiinfra-tools');
  return p.join(env.XDG_CACHE_HOME || p.join(home, '.cache'), 'aiinfra-tools');
}
function cacheDir(meta, opts) {
  if (!/^[\w.+-]+$/.test(String(meta.version)) || !/^[0-9a-f]{64}$/.test(String(meta.hash))) throw new Error('bad binary metadata');
  const p = (opts && opts.platform ? opts.platform : process.platform) === 'win32' ? path.win32 : path.posix;
  return p.join(cacheBase(opts), `${meta.version}-${meta.hash.slice(0, 16)}`);
}

// extract once; a finished directory has .complete with the payload hash in it
function ensureExtracted(gz, meta, dir) {
  const done = path.join(dir, '.complete');
  try { if (fs.readFileSync(done, 'utf8').trim() === meta.hash) return dir; } catch { /* not extracted yet */ }
  if (sha256(gz) !== meta.hash) throw new Error('the binary\'s payload does not match its hash: the file is damaged');
  const base = path.dirname(dir);
  fs.mkdirSync(base, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(base, `.tmp-${path.basename(dir)}-`));
  try {
    for (const f of unpack(gz)) {
      const to = path.join(tmp, ...f.path.split('/'));
      if (!to.startsWith(tmp + path.sep)) throw new Error(`path escapes the root: ${f.path}`);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, f.data);
    }
    fs.writeFileSync(path.join(tmp, '.complete'), meta.hash + '\n');
    try { fs.renameSync(tmp, dir); } catch (e) {
      // another process finished first: use its tree
      if (fs.existsSync(done) && fs.readFileSync(done, 'utf8').trim() === meta.hash) { fs.rmSync(tmp, { recursive: true, force: true }); return dir; }
      // a stale, unfinished directory from an older crash: replace it
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(tmp, dir);
      if (!fs.existsSync(done)) throw e;
    }
  } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
  return dir;
}

// ---- what to run -----------------------------------------------------------------------------------------------------
// argv: the user's arguments (process.argv.slice(2)); invoked: how the binary was called (process.argv[1]);
// bins: package.json's bin map. → { script, args } | { info: true } | { error }
function decide({ argv, invoked, root, bins = {}, platform = process.platform }) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const name = p.basename(String(invoked || '')).replace(/\.exe$/i, '');
  const first = argv[0];
  if (first === INFO_FLAG) return { info: true };
  if (first !== undefined && NODE_FLAG.test(first)) return { error: `${first} is a Node.js option: this binary runs AIInfraTools only. For Node.js options, run the npm package with node (npx aiinfra-tools).` };
  if (first !== undefined && /\.(mjs|cjs|js)$/i.test(first) && (p.isAbsolute(first) || first.startsWith('.'))) {
    const script = p.resolve(first), rel = p.relative(root, script);
    if (!rel || rel.startsWith('..') || p.isAbsolute(rel)) return { error: `${first}: only the scripts bundled in this binary can run (under ${root})` };
    return { script, args: argv.slice(1) };
  }
  // busybox style: a copy or link named after one of the package's commands runs that command
  const tool = Object.hasOwn(bins, name) && !/^aiinfra(-tools)?$/.test(name) ? bins[name] : DEFAULT_ENTRY;
  return { script: p.join(root, ...String(tool).split('/')), args: argv };
}

// ---- inside the binary -----------------------------------------------------------------------------------------------
async function main() {
  const sea = require('node:sea');
  const meta = JSON.parse(sea.getAsset('meta', 'utf8'));
  const gz = Buffer.from(sea.getAsset('payload'));
  const dir = cacheDir(meta);
  ensureExtracted(gz, meta, dir);
  const root = fs.realpathSync(dir);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const d = decide({ argv: process.argv.slice(2), invoked: process.argv[1], root, bins: pkg.bin || {} });
  if (d.info) {
    process.stdout.write(JSON.stringify({ version: meta.version, hash: meta.hash, files: meta.files, cacheDir: root, node: process.version, platform: process.platform, arch: process.arch }, null, 1) + '\n');
    return;
  }
  if (d.error) { process.stderr.write(`aiinfra: ${d.error}\n`); process.exitCode = 2; return; }
  process.argv = [process.execPath, d.script, ...d.args];
  await import(pathToFileURL(d.script).href);
}

module.exports = { MAGIC, INFO_FLAG, DEFAULT_ENTRY, NODE_FLAG, pack, unpack, checkPath, sha256, cacheBase, cacheDir, ensureExtracted, decide };

let inBinary = false;
try { inBinary = require('node:sea').isSea(); } catch { /* Node without node:sea */ }
if (inBinary) main().catch(e => { process.stderr.write(`aiinfra: ${e && e.stack || e}\n`); process.exit(1); });
