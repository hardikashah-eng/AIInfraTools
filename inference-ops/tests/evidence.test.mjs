import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CONTROLS, MAP, classify, canonical, rootOf, collect, controlTable, build, sign, summaryMd, writePack, verify } from '../src/evidence.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = args => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), 'evidence', ...args], { encoding: 'utf8', cwd: ROOT });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
const J = v => JSON.stringify(v);

function reports() {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'policy.json'), J({ kind: 'aiinfra.inference.policy', counts: { error: 2, warning: 1 } }));
  fs.writeFileSync(path.join(d, 'keys.json'), J({ kind: 'aiinfra.inference.keys', active: 3, counts: { error: 0, warning: 1 } }));
  fs.mkdirSync(path.join(d, 'gpu-health'));
  fs.writeFileSync(path.join(d, 'gpu-health', 'audit.jsonl'), [J({ id: 1, event: 'proposed' }), J({ id: 1, event: 'approved', hash: 'ab'.repeat(32) })].join('\n') + '\n');
  fs.writeFileSync(path.join(d, 'notes.txt'), 'ignored: not a report extension');
  return d;
}

test('every kind of report is classified from its own fields', () => {
  const c = v => classify('x', typeof v === 'string' ? v : J(v));
  assert.equal(c({ kind: 'aiinfra.inference.policy', counts: { error: 1, warning: 0 } }).findings, 1);
  assert.equal(c({ kind: 'aiinfra.inference.keys', active: 1, counts: {} }).kind, 'keys');
  assert.equal(c({ kind: 'aiinfra.inference.bom', counts: { skew: 1, advisories: 2 } }).findings, 3);
  assert.equal(c({ kind: 'aiinfra.inference.bom' }).findings, 0);
  assert.equal(c({ kind: 'aiinfra.inference.exit', providers: [{ verdict: 'not-ready' }, { verdict: 'ready' }] }).findings, 1);
  assert.equal(c({ kind: 'aiinfra.inference.exit' }).findings, 0);
  assert.equal(c({ kind: 'aiinfra.hybrid.lint', counts: { error: 2 } }).kind, 'trace-lint');
  assert.equal(c({ kind: 'aiinfra.hybrid.lint' }).summary, '0 errors, 0 warnings');
  assert.equal(c({ version: '2.1.0', runs: [{ results: [{ level: 'error' }, { level: 'warning' }] }, {}] }).findings, 1);
  assert.equal(c({ rows: [], uncovered: [], counts: { violation: 1, unknown: 0, missing: 1 } }).findings, 2);
  assert.equal(c({ rows: [], uncovered: [], counts: { violation: 0, unknown: 0 } }).findings, 0);
  assert.equal(c({ scenarios: [], worst: [], repair: {}, failing: 2 }).kind, 'survive');
  assert.equal(c({ scenarios: [], worst: [], repair: {} }).findings, 0);
  assert.equal(c({ models: [], behaviorDiffs: [1] }).kind, 'drift');
  assert.equal(c({ schemaVersion: 1, paths: [{}] }).kind, 'path-diagnosis');
  assert.equal(c({ actions: [{ status: 'pending' }] }).kind, 'approval-queue');
  assert.equal(c({ kind: 'other' }).summary, 'kind other');
  assert.equal(c({}).summary, 'unknown report');
  assert.equal(c('3').kind, 'unclassified');
  assert.equal(c('not json at all').summary, 'not JSON');
  assert.equal(c(`${J({ a: 1 })}\n${J({ b: 2 })}`).summary, '2 JSON lines');
  const log = c(`${J({ id: 1, event: 'x' })}\n`);
  assert.equal(log.kind, 'approval-audit-log');
  assert.equal(log.chainHead, null);
});

test('canonical JSON sorts keys and drops undefined; the root ignores itself', () => {
  assert.equal(canonical({ b: 1, a: [{ d: 2, c: undefined }], e: null }), '{"a":[{"d":2}],"b":1,"e":null}');
  const m = { x: 1 };
  m.root = rootOf(m);
  assert.equal(rootOf(m), m.root);
  assert.notEqual(rootOf({ x: 2 }), m.root);
});

test('collect walks directories for .json, .jsonl, .sarif, keeps given files, and rejects a missing path', () => {
  const d = reports();
  const files = collect([d, path.join(d, 'notes.txt'), path.join(d, 'keys.json')]);
  assert.deepEqual(files.map(f => path.relative(d, f)), [path.join('gpu-health', 'audit.jsonl'), 'keys.json', 'policy.json', 'notes.txt']);
  assert.throws(() => collect([path.join(d, 'nope')]), /no such file/);
});

test('a pack: hashes, kinds, controls, chain, signature; verify catches every change', () => {
  const d = reports(), out = tmp();
  const m1 = build([d], { at: '2026-11-01T00:00:00.000Z' });
  assert.equal(m1.files.length, 3, 'notes.txt is not a report extension');
  assert.deepEqual(m1.files.map(f => f.kind), ['approval-audit-log', 'keys', 'policy']);
  assert.equal(m1.controls.find(c => c.id === 'SOC2-CC8.1').status, 'evidence with findings');
  assert.equal(m1.controls.find(c => c.id === 'SOC2-CC6.1').status, 'evidence');
  assert.equal(m1.controls.find(c => c.id === 'EU-AI-Act-Art15').status, 'no evidence');
  assert.equal(m1.previous, null);
  const p1 = path.join(out, 'p1');
  writePack(p1, m1, null);
  assert.ok(verify(p1).ok);
  assert.match(fs.readFileSync(path.join(p1, 'SUMMARY.md'), 'utf8'), /Not signed/);
  assert.throws(() => writePack(p1, m1, null), /not empty/);

  // the second pack chains to the first and is signed
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const priv = privateKey.export({ type: 'pkcs8', format: 'pem' }), pub = publicKey.export({ type: 'spki', format: 'pem' });
  const m2 = build([path.join(d, 'policy.json'), path.join(d, 'policy.json')], { at: '2026-12-01T00:00:00.000Z', previous: m1 });
  assert.equal(m2.files.length, 1, 'a file given twice is packed once');
  const s2 = sign(m2, priv);
  const p2 = path.join(out, 'p2');
  writePack(p2, m2, s2);
  assert.match(summaryMd(m2, s2), /follows pack/);
  const ok = verify(p2, { publicPem: pub, previous: m1 });
  assert.ok(ok.ok, ok.problems.join('; '));
  assert.match(ok.signed, /given public key/);
  assert.deepEqual(ok.notes, ['follows the given previous pack']);
  assert.match(verify(p2).signed, /embedded/);

  // tampering: a file, an extra file, a missing file, the manifest, the signature, the chain, another signer
  const other = crypto.generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  assert.match(verify(p2, { publicPem: other }).problems[0], /does not verify with the given public key/);
  const fake = Object.assign({}, m1, { root: 'f'.repeat(64) });
  assert.ok(verify(p2, { previous: fake }).problems.some(p => /previous manifest was changed/.test(p)));
  assert.ok(verify(p2, { previous: Object.assign(build([d], { at: '2020-01-01T00:00:00Z' })) }).problems.some(p => /not the given previous pack/.test(p)));
  assert.ok(verify(p1, { previous: m1 }).problems.some(p => /does not name a previous pack/.test(p)));
  assert.match(verify(p1, { publicPem: pub }).problems[0], /not signed/);
  const f = path.join(p2, 'files', m2.files[0].name);
  fs.appendFileSync(f, ' ');
  fs.writeFileSync(path.join(p2, 'files', 'extra.json'), '{}');
  const bad = verify(p2, { publicPem: pub });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some(p => /does not match its SHA-256/.test(p)));
  assert.ok(bad.problems.some(p => /extra.json is in the pack but not in the manifest/.test(p)));
  fs.rmSync(f);
  assert.ok(verify(p2).problems.some(p => /is missing/.test(p)));
  const man = JSON.parse(fs.readFileSync(path.join(p1, 'manifest.json'), 'utf8'));
  man.created = '2030-01-01T00:00:00.000Z';
  fs.writeFileSync(path.join(p1, 'manifest.json'), J(man));
  assert.match(verify(p1).problems[0], /changed after it was made/);
  const sig = JSON.parse(fs.readFileSync(path.join(p2, 'signature.json'), 'utf8'));
  fs.writeFileSync(path.join(p2, 'signature.json'), J(Object.assign({}, sig, { root: '0'.repeat(64) })));
  assert.ok(verify(p2).problems.some(p => /signs a different root/.test(p)));
  fs.writeFileSync(path.join(p2, 'signature.json'), J(Object.assign({}, sig, { signature: Buffer.alloc(64).toString('base64') })));
  assert.ok(verify(p2).problems.some(p => /embedded public key/.test(p)));
});

test('signing needs an Ed25519 key; an empty input is an error; the control map can be extended', () => {
  const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.throws(() => sign({ root: 'x' }, rsa), /not ed25519/);
  const empty = tmp();
  assert.throws(() => build([empty]), /no reports found/);
  const d = reports();
  const m = build([d], { controls: { controls: { 'INT-1': { framework: 'Internal', title: 'INT-1 two approvers' } }, map: { 'approval-audit-log': ['INT-1'] } } });
  assert.equal(m.controls.find(c => c.id === 'INT-1').status, 'evidence');
  assert.equal(m.controls.find(c => c.id === 'EU-AI-Act-Art12').status, 'no evidence', 'a replaced mapping no longer supports the old controls');
  for (const ids of Object.values(MAP)) for (const id of ids) assert.ok(CONTROLS[id], `${id} is in the catalog`);
  assert.equal(controlTable([], { A: { framework: 'f', title: 't' } }, {})[0].status, 'no evidence');
});

test('CLI: build, verify, a tampered pack exits 3, usage errors', () => {
  const d = reports(), out = tmp(), pack = path.join(out, 'pack');
  const ctl = path.join(out, 'controls.yaml');
  fs.writeFileSync(ctl, 'controls:\n  INT-1: { framework: Internal, title: "INT-1 Two approvers" }\nmap:\n  approval-audit-log: [INT-1]\n');
  const r = cli(['--in', d, '--pack', pack, '--at', '2026-12-06T00:00:00Z', '--controls', ctl, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.created, '2026-12-06T00:00:00.000Z');
  assert.equal(j.signed, false);
  const t = cli(['--in', path.join(d, 'policy.json'), '--pack', path.join(out, 'p2'), '--previous', path.join(pack, 'manifest.json')]);
  assert.match(t.stdout, /follows/);
  assert.match(t.stdout, /Check it: .*--verify/);
  const t3 = cli(['--in', path.join(d, 'notes.txt'), '--pack', path.join(out, 'p3')]);
  assert.match(t3.stdout, /Unclassified files are hashed/);
  assert.match(cli(['--verify', pack]).stdout, /verifies: 3 files; not signed/);
  const v = cli(['--verify', path.join(out, 'p2'), '--previous', path.join(pack, 'manifest.json'), '--json']);
  assert.equal(JSON.parse(v.stdout).ok, true);
  fs.writeFileSync(path.join(pack, 'files', 'x.json'), '{}');
  const bad = cli(['--verify', pack]);
  assert.equal(bad.status, 3);
  assert.match(bad.stdout, /does NOT verify/);
  assert.equal(cli(['--pack', path.join(out, 'x')]).status, 2);
  assert.equal(cli(['--in', d]).status, 2);
  assert.equal(cli(['--in', d, '--pack', path.join(out, 'y'), '--at', 'later']).status, 2);
  assert.equal(cli(['--verify']).status, 2);
});
