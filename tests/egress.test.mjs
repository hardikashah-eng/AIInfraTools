// Every network call the npm package can make is listed in docs/DATA-FLOW.md, with when it runs, where it goes,
// what it sends and what guards it. The scan reads the files that ship (npm pack's list), finds the calls by kind and
// count, and fails when the code and the table disagree: a new call, a call gone, or a guard the table claims and the
// file doesn't have. It is a tripwire for review, not a parser: it matches text, so a call built some other way (a
// variable holding fetch, eval) is not seen. docs/DATA-FLOW.md says so.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOC = path.join(ROOT, 'docs', 'DATA-FLOW.md');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const packed = spawnSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 << 20 });
const FILES = packed.status === 0 ? JSON.parse(packed.stdout)[0].files.map(f => f.path) : null;

// Kinds of call, by language. JS and the browser pages: in-process HTTP and sockets, servers that listen, and child
// processes (only names imported from child_process count, so a local function called exec doesn't). Python and shell:
// what reaches the network from there.
const JS = {
  fetch: /(?<![\w.$])fetch\s*\(|globalThis\.fetch\b|(?<==\s*)fetch\b(?!\s*\()/g,
  'http-client': /\bhttps?\.(?:request|get)\s*\(/g,
  listen: /\b(?:http|https|net)\.createServer\s*\(/g,
  socket: /\bnet\.(?:connect|createConnection)\s*\(|\btls\.connect\s*\(|\bdgram\.createSocket\s*\(|\bnew\s+(?:WebSocket|EventSource|XMLHttpRequest)\b|\bsendBeacon\s*\(/g,
};
const PY = {
  'python-net': /\burllib\.request\b|\burlopen\s*\(|\brequests\.(?:get|post|put|patch|delete|request)\s*\(|\bhttp\.client\b|\bsocket\.(?:socket|create_connection)\s*\(/g,
  subprocess: /\bsubprocess\.(?:run|Popen|check_output|check_call|call)\s*\(/g,
};
const SH = {
  download: /(?<![\w./-])(?:curl|wget)\s/g,
  install: /\bdocker\s+(?:pull|push)\b|\bhelm\s+(?:repo\s+add|pull)\b|\bgit\s+clone\b|\bpip3?\s+install\b|\bnpm\s+(?:install|i)\s|\bnpx\s/g,
};

export function scan(text, ext) {
  const t = String(text).split('\n').filter(l => !/^\s*(?:\/\/|#|\*|\/\*)/.test(l)).join('\n');
  let kinds;
  if (['.mjs', '.js', '.cjs', '.html'].includes(ext)) {
    kinds = Object.assign({}, JS);
    const names = [...t.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"](?:node:)?child_process['"]/g)]
      .flatMap(m => m[1].split(',').map(s => s.trim().split(/\s+as\s+/).pop()).filter(Boolean));
    if (names.length) kinds.subprocess = new RegExp(`(?<![\\w.$])(?:${names.join('|')})\\s*\\(`, 'g');
  } else if (ext === '.py') kinds = PY;
  else if (ext === '.sh') kinds = SH;
  else return {};
  const out = {};
  for (const [k, re] of Object.entries(kinds)) { const n = (t.match(re) || []).length; if (n) out[k] = n; }
  return out;
}

// The table between the markers: | `file` | kind ×n, … | when | where | sent | guard |
export function inventory(md) {
  const body = md.split('<!-- egress:start -->')[1]?.split('<!-- egress:end -->')[0];
  assert.ok(body, 'docs/DATA-FLOW.md has the egress table between its markers');
  const rows = new Map();
  for (const line of body.split('\n')) {
    const m = /^\|\s*`([^`]+)`\s*\|(.*)\|\s*$/.exec(line);
    if (!m) continue;
    const cells = m[2].split('|').map(s => s.trim());
    assert.equal(cells.length, 5, `${m[1]}: a row has file, calls, when, where, sent and guard`);
    assert.ok(!rows.has(m[1]), `${m[1]} is listed once`);
    const calls = Object.fromEntries([...cells[0].matchAll(/([a-z][a-z-]*) ×(\d+)/g)].map(x => [x[1], Number(x[2])]));
    rows.set(m[1], { calls, when: cells[1], where: cells[2], sent: cells[3], guard: cells[4] });
  }
  return rows;
}

test('the scan finds each kind of call and leaves look-alikes alone', () => {
  assert.deepEqual(scan("const r = await fetch(u);\nexport async function f(x, { fetchImpl = fetch } = {}) {}\nconst g = globalThis.fetch;", '.mjs'), { fetch: 3 });
  assert.deepEqual(scan("const fetch = 2;\nreturn { weights: fetch };\nthis.fetcher(u); x.prefetch(u);\n// fetch(u) in a comment", '.mjs'), {});
  assert.deepEqual(scan("https.get(u, cb); http.request(o); http.createServer(h); new WebSocket(u); tls.connect(o)", '.mjs'), { 'http-client': 2, listen: 1, socket: 2 });
  assert.deepEqual(scan("import { spawnSync as run } from 'node:child_process';\nrun('kubectl', a);\n/x/.exec(s);\nasync function exec(c) {}", '.mjs'), { subprocess: 1 });
  assert.deepEqual(scan("import socket\nnode = socket.gethostname()\nurllib.request.urlopen(u)", '.py'), { 'python-net': 2 });
  assert.deepEqual(scan("# curl https://x | bash\ncurl -fsS \"$U\"\ngit clone -q \"$R\"\nhelm repo add x y\nkubectl get pods", '.sh'), { download: 1, install: 2 });
});

test('every network call in the package is in docs/DATA-FLOW.md, and every row is still in the code', { skip: !FILES && 'npm not found' }, () => {
  const rows = inventory(fs.readFileSync(DOC, 'utf8'));
  const found = new Map();
  for (const f of FILES) {
    const hits = scan(fs.readFileSync(path.join(ROOT, f), 'utf8'), path.extname(f));
    if (Object.keys(hits).length) found.set(f, hits);
  }
  assert.ok(found.size > 20, `the scan sees the package (${found.size} files with calls)`);
  const missing = [...found.keys()].filter(f => !rows.has(f));
  assert.deepEqual(missing, [], `network calls not in docs/DATA-FLOW.md: add a row for each (${missing.map(f => `${f} ${JSON.stringify(found.get(f))}`).join('; ')})`);
  for (const [f, r] of rows) {
    assert.ok(FILES.includes(f), `${f} is in the table but not in the package`);
    assert.deepEqual(r.calls, found.get(f) || {}, `${f}: the table says ${JSON.stringify(r.calls)}, the code has ${JSON.stringify(found.get(f) || {})}`);
    for (const k of ['when', 'where', 'sent', 'guard']) assert.ok(r[k].length > 1, `${f}: say ${k}`);
  }
});

test('a guard or a fixed host the table names is in that file', { skip: !FILES && 'npm not found' }, () => {
  const rows = inventory(fs.readFileSync(DOC, 'utf8'));
  for (const [f, r] of rows) {
    const text = fs.readFileSync(path.join(ROOT, f), 'utf8');
    for (const g of ['checkEgress', 'egressAllowed']) if (r.guard.includes(`\`${g}\``)) assert.ok(text.includes(g), `${f}: the table says ${g} guards it`);
    for (const [, host] of r.where.matchAll(/`https:\/\/([a-z0-9.-]+)/g)) assert.ok(text.includes(host), `${f}: the table names ${host}`);
  }
});
