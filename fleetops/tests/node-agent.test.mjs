// tools/node-agent.sh: one round collects this node (nvidia-smi, InfiniBand counters from the sysfs it is pointed at)
// and sends it to a running fleetops, which keeps it; bad options are refused before anything runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.mjs';

const here = path.dirname(fileURLToPath(import.meta.url)), TOOLS = path.join(here, '..', 'tools');
const AGENT = path.join(TOOLS, 'node-agent.sh'), FO = path.join(TOOLS, 'fleetops.mjs');

test('node-agent refuses bad options before collecting anything', () => {
  for (const [args, re] of [[['--hub', 'not a url'], /--hub is fleetops' URL/], [['--hub', 'http://h:9400', '--every', '5'], /at least 60/], [['--hub', 'http://h:9400', '--node', 'a b'], /node name/]]) {
    const r = spawnSync('bash', [AGENT, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 2, args.join(' ')); assert.match(r.stderr, re);
  }
});

test('one round: GPU inventory and InfiniBand counters reach fleetops, and the token is not on any command line', { timeout: 120000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fo-agent-')), bin = path.join(dir, 'bin'), sys = path.join(dir, 'sys');
  fs.mkdirSync(bin); fs.mkdirSync(path.join(sys, 'class/infiniband/mlx5_0/ports/1/counters'), { recursive: true });
  fs.writeFileSync(path.join(sys, 'class/infiniband/mlx5_0/ports/1/counters/symbol_error'), '7\n');
  fs.writeFileSync(path.join(bin, 'nvidia-smi'), `#!/bin/sh\n[ "$1" = "-q" ] || exit 0\ncat <<'Q'\n==============NVSMI LOG==============\nDriver Version                            : 570.86.15\nCUDA Version                              : 12.8\nAttached GPUs                             : 1\nGPU 00000000:18:00.0\n    Product Name                          : NVIDIA H100 80GB HBM3\n    Serial Number                         : 1650123456789\n    GPU UUID                              : GPU-a1720000-0000-0000-0000-000000000001\nQ\n`, { mode: 0o755 });
  const tf = path.join(dir, 'tokens.jsonl');
  const token = (spawnSync(process.execPath, [FO, 'token', 'create', '--tokens', tf, '--name', 'agent', '--roles', 'ingest'], { encoding: 'utf8' }).stdout.match(/fo_[A-Za-z0-9_-]+/) || [])[0];
  fs.writeFileSync(path.join(dir, 'token'), token);
  const port = 19900 + Math.floor(Math.random() * 90), store = path.join(dir, 'store');
  const srv = spawn(process.execPath, [FO, 'serve', '--port', String(port), '--host', '127.0.0.1', '--store', store, '--tokens', tf], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('serve did not start')), 15000); srv.stdout.on('data', d => { if (/fleetops on http/.test(d)) { clearTimeout(t); res(); } }); });
  try {
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FLEETOPS_SYSFS: sys, TMPDIR: dir };
    const r = await new Promise(res => {
      const p = spawn('bash', [AGENT, '--hub', `http://127.0.0.1:${port}`, '--token-file', path.join(dir, 'token'), '--every', '60', '--node', 'gpu-n1', '--once'], { env });
      let out = ''; p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { out += d; });
      // nothing the agent starts carries the token in its arguments
      const ps = setInterval(() => { const l = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).stdout || ''; if (l.includes(token)) out += '\nTOKEN IN ARGV'; }, 200);
      p.on('exit', code => { clearInterval(ps); res({ code, out }); });
    });
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /TOKEN IN ARGV/);
    assert.match(r.out, /node-agent: .* gpu-n1 → http:\/\/127\.0\.0\.1:\d+: sent .*inventory 1/);
    await new Promise(res => setTimeout(res, 1500));   // the server's ingest queue flushes every second
    const s = await openStore(store);
    const inv = [...s.scan('inventory', {})];
    assert.equal(inv[0].node, 'gpu-n1');
    assert.ok(JSON.stringify(inv[0]).includes('GPU-a1720000-0000-0000-0000-000000000001'));
    assert.ok([...s.scan('port', {})].length >= 1, 'InfiniBand counters from the sysfs it was pointed at');
    // a refused token is reported and the round fails
    fs.writeFileSync(path.join(dir, 'token'), 'fo_wrong');
    const bad = spawnSync('bash', [AGENT, '--hub', `http://127.0.0.1:${port}`, '--token-file', path.join(dir, 'token'), '--every', '60', '--node', 'gpu-n1', '--once'], { env, encoding: 'utf8' });
    assert.equal(bad.status, 1); assert.match(bad.stderr, /send to http:\/\/127\.0\.0\.1:\d+ failed: .*401/);
  } finally { srv.kill(); }
});
