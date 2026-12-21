// fleetops CLI: contract (see ../fleetops.mjs for the entry point and dispatch)
// ClusterProof contracts: what a GPU cluster provider promised a tenant, checked as a file (no store).
import { validate, explain, explainText } from '../../src/clusterproof/contract.mjs';
import { J, OUT, say, read } from './common.mjs';

const USAGE = 'fleetops contract validate FILE... [--strict] [--json] | fleetops contract explain FILE [--json]   (docs/CLUSTERPROOF.md)';

const load = f => { let t; try { t = read(f); } catch (e) { throw new Error(`${f}: ${e.code === 'ENOENT' ? 'no such file' : e.message}`); } return validate(t, f); };
// FILE:LINE: path: message [code], without the path when the message already starts with it
const where = (f, x) => `${f}${x.line ? `:${x.line}` : ''}: ${x.path && !x.message.startsWith(x.path + ' ') ? x.path + ': ' : ''}${x.message} [${x.code}]`;

export function contractCmd(cmd, files, o) {
  if (cmd !== 'validate' && cmd !== 'explain') throw new Error(cmd ? `unknown contract command "${cmd}": ${USAGE}` : USAGE);
  // the argument parser gives a flag the word after it: "--strict FILE" is still a file
  files = files.concat(['strict', 'json'].map(k => o[k]).filter(v => typeof v === 'string'));
  if (!files.length) throw new Error(USAGE);
  if (cmd === 'explain' && files.length > 1) throw new Error(`contract explain takes one file: ${USAGE}`);
  if (cmd === 'validate') {
    const all = files.map(f => {
      const v = load(f), c = v.contract || {};
      return { file: f, valid: v.valid, name: c.metadata?.name ?? null, apiVersion: c.apiVersion ?? null, terms: v.normalized ? v.normalized.terms.map(t => t.id) : [], errors: v.errors, warnings: v.warnings };
    });
    // --strict: a warning fails the run too (CI on a contract repository)
    if (all.some(r => !r.valid || (o.strict && r.warnings.length))) process.exitCode = 1;
    if (J) { OUT.contracts = all; return; }
    for (const r of all) {
      say(r.valid ? `${r.file}: valid, ${r.name} (${r.apiVersion}), ${r.terms.length} term(s)${r.warnings.length ? `, ${r.warnings.length} warning(s)` : ''}` : `${r.file}: ${r.errors.length} error(s)${r.warnings.length ? `, ${r.warnings.length} warning(s)` : ''}`);
      for (const x of r.errors) say('  error   ' + where(r.file, x));
      for (const x of r.warnings) say('  warning ' + where(r.file, x));
    }
    return;
  }
  const f = files[0], v = load(f);
  if (!v.valid) {
    process.exitCode = 1;
    if (J) { OUT.contract = { file: f, valid: false, errors: v.errors, warnings: v.warnings }; return; }
    say(`${f}: not a valid contract, so it is not explained (${v.errors.length} error(s)):`);
    for (const x of v.errors) say('  error   ' + where(f, x));
    return;
  }
  const e = explain(v);
  if (J) { OUT.contract = { file: f, valid: true, name: e.name, summary: e.summary, terms: e.terms, maintenance: e.maintenance, credits: e.credits, warnings: v.warnings, normalized: v.normalized }; return; }
  say(explainText(e));
  for (const x of v.warnings) say('warning ' + where(f, x));
}
