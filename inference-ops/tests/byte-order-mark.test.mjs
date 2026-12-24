// A file saved with a UTF-8 byte order mark (Windows PowerShell 5.1's -Encoding UTF8, Notepad's "UTF-8 with BOM") reads
// the same as the file without one, in every `aiinfra inference` command that takes JSON or YAML. Before the fix, a
// .json input stopped with JSON.parse's "Unexpected token" and a YAML file whose first line is a key stopped with
// "unexpected indentation" (the BOM counted as a column of indent on that line only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseYaml, stripBom } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EX = path.join(ROOT, 'examples');
const BOM = '\ufeff';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inference-bom-'));
const plainDir = path.join(tmp, 'plain'), bomDir = path.join(tmp, 'bom');
fs.mkdirSync(plainDir); fs.mkdirSync(bomDir);
// each example with its leading comment lines removed, so a YAML file starts with a key, as a hand-written one often does;
// the same bytes go to both folders, with a BOM in front in one of them
for (const f of ['bom-dc1.yaml', 'bom-neocloud.yaml', 'bom-advisories.json', 'residency-litellm.yaml', 'residency-policy.yaml', 'keys.json',
  'keys-teams.json', 'policy.yaml', 'exit-fleet.yaml', 'survive-fleet.yaml']) {
  const text = fs.readFileSync(path.join(EX, f), 'utf8').replace(/^(?:#[^\n]*\n)+/, '');
  fs.writeFileSync(path.join(plainDir, f), text);
  fs.writeFileSync(path.join(bomDir, f), BOM + text);
}
const cli = (cwd, args) => spawnSync(process.execPath, [path.join(ROOT, 'tools', 'inference.mjs'), ...args, '--json'], { encoding: 'utf8', cwd });

const COMMANDS = {
  bom: ['bom', '--site', 'dc1=bom-dc1.yaml', '--site', 'neocloud=bom-neocloud.yaml', '--gateway', 'residency-litellm.yaml', '--policy', 'residency-policy.yaml',
    '--advisories', 'bom-advisories.json', '--at', '2026-12-06T00:00:00Z'],
  residency: ['residency', '--config', 'residency-litellm.yaml', '--policy', 'residency-policy.yaml'],
  keys: ['keys', '--keys', 'keys.json', '--teams', 'keys-teams.json', '--policy', 'policy.yaml', '--config', 'residency-litellm.yaml', '--now', '2026-12-06T00:00:00Z'],
  exit: ['exit', '--fleet', 'exit-fleet.yaml'],
  survive: ['survive', '--fleet', 'survive-fleet.yaml'],
};

for (const [name, args] of Object.entries(COMMANDS)) {
  test(`${name}: inputs saved with a byte order mark give the same report as without`, () => {
    const plain = cli(plainDir, args), withBom = cli(bomDir, args);
    assert.equal(plain.stderr, '', `${name} without a BOM: ${plain.stderr}`);
    assert.ok(plain.stdout.trim().startsWith('{'), `${name} prints its --json report`);
    assert.equal(withBom.stderr, '', `${name} with a BOM: ${withBom.stderr}`);
    assert.equal(withBom.status, plain.status);
    assert.equal(withBom.stdout, plain.stdout);
  });
}

test('stripBom drops one leading U+FEFF and nothing else', () => {
  assert.equal(stripBom(BOM + '{"a":1}'), '{"a":1}');
  assert.equal(stripBom(BOM + BOM + 'x'), BOM + 'x', 'only one');
  assert.equal(stripBom('a' + BOM), 'a' + BOM, 'not one in the middle');
  assert.equal(stripBom(''), '');
});

test('parseYaml reads a key-first document with a BOM as without one', () => {
  const text = 'classes:\n  eu:\n    allowed: [eu-*]\nregions:\n  hosts: { "*.fra.internal": fra-dc1 }\n';
  assert.deepEqual(parseYaml(BOM + text), parseYaml(text));
  assert.deepEqual(parseYaml(BOM + text), { classes: { eu: { allowed: ['eu-*'] } }, regions: { hosts: { '*.fra.internal': 'fra-dc1' } } });
});
