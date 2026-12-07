// aiinfra inference evidence: gather the tools' reports into a hashed, optionally signed pack mapped to controls.
import path from 'node:path';
import { readText, parseYaml, emit, table, UsageError } from '../cli.mjs';
import { build, sign, writePack, verify } from '../evidence.mjs';

export const meta = {
  name: 'evidence',
  what: 'evidence pack: the tools\' reports hashed, chained and optionally signed, mapped to ISO 42001, SOC 2, NIST AI RMF, EU AI Act',
  multi: ['in'],
  usage: `
aiinfra inference evidence --in DIR|FILE [--in …] --pack NEW_DIR [--previous OLD_DIR/manifest.json] [--sign key.pem] [--controls map.yaml] [--at ISO] [--json]
aiinfra inference evidence --verify PACK_DIR [--pubkey pub.pem] [--previous OLD_DIR/manifest.json] [--json]

  --in        report files (.json, .jsonl, .sarif) or directories of them: policy, residency, keys, bom, drift, exit,
              survive, trace lint, Path Doctor reports; gpu-health's actions.json and audit.jsonl
  --pack      a new directory for the pack: files/, manifest.json (SHA-256 per file, controls, root digest), SUMMARY.md
  --previous  the last pack's manifest: this pack records its root, so packs form a chain
  --sign      an Ed25519 private key (PEM) to sign the root: openssl genpkey -algorithm ed25519 -out evidence.key
  --controls  YAML/JSON { controls: {ID: {framework, title}}, map: {kind: [ID…]} } to add to or replace the default mapping
  --at        the pack's creation time (default: now)
  --verify    re-check a pack: every file's hash, the root, the signature (--pubkey: the signer's public key) and,
              with --previous, the chain. Exits 3 when anything does not match.
  See inference-ops/docs/evidence.md. The mapping is a starting point for an assessor, not a certification.`,
};

const load = f => (/\.json$/i.test(f) ? JSON.parse(readText(f)) : parseYaml(readText(f)));

export async function run(o) {
  if (o.verify) {
    if (o.verify === true) throw new UsageError('--verify takes the pack directory');
    const r = verify(o.verify, { publicPem: o.pubkey ? readText(o.pubkey) : null, previous: o.previous ? load(o.previous) : null });
    emit(o, r, x => [x.ok ? `Pack ${x.root.slice(0, 16)}… verifies: ${x.files} files${x.signed ? `; signature ${x.signed}` : '; not signed'}` : `Pack does NOT verify (${x.problems.length} problems):`, ...x.problems.map(p => `  ✗ ${p}`), ...x.notes.map(n => `  ✓ ${n}`)].join('\n'));
    return r.ok ? 0 : 3;
  }
  if (!o.in) throw new UsageError('missing --in');
  if (!o.pack || o.pack === true) throw new UsageError('missing --pack (a new directory)');
  const at = o.at ? new Date(o.at) : new Date();
  if (Number.isNaN(at.getTime())) throw new UsageError(`--at: not a time: ${o.at}`);
  const m = build([].concat(o.in), { at: at.toISOString(), previous: o.previous ? load(o.previous) : null, controls: o.controls ? load(o.controls) : null });
  const sig = o.sign ? sign(m, readText(o.sign)) : null;
  writePack(o.pack, m, sig);
  const by = s => m.controls.filter(c => c.status === s).length;
  emit(o, Object.assign({ pack: path.resolve(o.pack), signed: !!sig }, m), x => [
    `Evidence pack ${x.pack}: ${x.files.length} files, root ${x.root.slice(0, 16)}…${x.signed ? ', signed' : ''}${x.previous ? `, follows ${x.previous.root.slice(0, 12)}…` : ''}`,
    `${by('evidence')} controls with evidence, ${by('evidence with findings')} with open findings, ${by('no evidence')} without`,
    '',
    table(x.files, [['file', f => f.name], ['kind', f => f.kind], ['summary', f => f.summary]]),
    '',
    table(x.controls, [['control', c => c.title], ['framework', c => c.framework], ['status', c => c.status]]),
    x.files.some(f => f.kind === 'unclassified') ? '\nUnclassified files are hashed and kept but support no control.' : '',
    `\nCheck it: aiinfra inference evidence --verify ${o.pack}${x.signed ? ' --pubkey <public key>' : ''}`,
  ].filter(l => l !== '').join('\n'));
  return 0;
}
