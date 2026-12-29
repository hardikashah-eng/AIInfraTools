#!/usr/bin/env node
// Planning accuracy: how close a pull request's plan, written before any code, came to what the PR actually did.
//
// A plan is a YAML file under .forge/plans/ (see .forge/plans/TEMPLATE.yaml), committed on the branch before the
// first code commit. It names the areas the change will touch, its expected size and the Forge scores it expects.
// When the PR is done, this script compares the plan with the diff and, given Forge's scorecard, with Forge's
// scores. It reports one number, 0–100. A plan far off is itself the signal: the change was not understood before
// it started.
//
//   node scripts/plan-accuracy.mjs [--base REV] [--head REV] [--plan PATH] [--scorecard FILE] [--json | --markdown]
//                                  [--repo DIR] [--fail-below N]
//
// --base (default origin/main) and --head (default HEAD) bound the PR: the diff is merge-base(base, head)..head.
// --plan defaults to the one plan file the PR adds under .forge/plans/. --scorecard reads Forge's scorecard, either
// its Markdown (the "| Dimension | Score |" table) or its --json output. Read-only: git objects only, never the
// working tree. Exit codes: 0 reported (also when the PR has no plan), 1 with --fail-below and a lower score,
// 2 usage (an unknown revision, a plan that isn't there).
//
// The estimate is the plan as it stood when coding started: edits to it after the first code commit don't change
// the score, they are listed. A plan added after code is scored but marked late (trusted: false).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../gpu-health/src/yaml.mjs';

export class UsageError extends Error {}
export const PLAN_DIR = '.forge/plans/';
export const TEMPLATE = PLAN_DIR + 'TEMPLATE.yaml';
// weights of the three parts; a part with nothing to compare drops out and the rest are renormalised
export const WEIGHTS = { areas: 0.5, size: 0.25, scores: 0.25 };
export const GRADES = [[80, 'close'], [60, 'fair'], [0, 'off']];

const gitIn = repo => (...args) => {
  try { return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (e) { throw new UsageError(`git ${args.join(' ')}: ${String(e.stderr || e.message).trim().split('\n')[0]}`); }
};

// a path glob: ** any depth, * within one segment, ? one character; a trailing / means everything under it
export function globRegex(glob) {
  let g = String(glob).trim().replace(/^\.\//, '');
  if (g.endsWith('/')) g += '**';
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === '*' && g[i + 1] === '*') { i++; if (g[i + 1] === '/') { i++; re += '(?:.*/)?'; } else re += '.*'; }
    else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v) ? Number(v) : null);

// the plan's fields, checked: { areas: [glob], size: { files, lines }, scores: { Dimension: n | null } } or throws
export function readPlan(text, file = 'plan') {
  let y;
  try { y = parseYaml(text); } catch (e) { throw new UsageError(`${file}: not YAML (${e.message})`); }
  if (!y || typeof y !== 'object' || Array.isArray(y)) throw new UsageError(`${file}: expected a mapping`);
  const areas = Array.isArray(y.areas) ? y.areas.map(a => String(a).trim()).filter(Boolean) : [];
  if (!areas.length) throw new UsageError(`${file}: "areas" must list at least one path or glob`);
  const size = {};
  for (const k of ['files', 'lines']) {
    const v = y.size && typeof y.size === 'object' ? num(y.size[k]) : null;
    if (v != null && v < 0) throw new UsageError(`${file}: size.${k} must be 0 or more`);
    if (v != null) size[k] = v;
  }
  const scores = {};
  if (y.scores && typeof y.scores === 'object') for (const [k, v] of Object.entries(y.scores)) scores[k] = num(v);
  return { summary: typeof y.summary === 'string' ? y.summary : null, areas, size, scores };
}

// Forge's scorecard → { Dimension: number | null }, from its Markdown table or from its JSON (any object with a
// dimension name and a numeric score: { dimensions: [{ name, score }] }, { dimensions: { Risk: { score } } }, …)
export function readScorecard(text) {
  const s = String(text).trim();
  const out = {};
  if (s.startsWith('{') || s.startsWith('[')) {
    const walk = (x, key) => {
      if (Array.isArray(x)) { for (const e of x) walk(e); return; }
      if (!x || typeof x !== 'object') return;
      const name = typeof x.name === 'string' ? x.name : typeof x.dimension === 'string' ? x.dimension : key;
      if (name && 'score' in x && (typeof x.score === 'number' || x.score === null || typeof x.score === 'string')) {
        out[name[0].toUpperCase() + name.slice(1)] = num(x.score);
        return;
      }
      for (const [k, v] of Object.entries(x)) walk(v, k);
    };
    try { walk(JSON.parse(s)); } catch { /* not JSON after all: fall through to Markdown */ }
    if (Object.keys(out).length) return out;
  }
  let inTable = false;
  for (const line of s.split(/\r?\n/)) {
    const cells = line.trim().startsWith('|') ? line.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()) : null;
    if (!cells) { if (inTable) break; continue; }
    if (/^dimension$/i.test(cells[0]) && /^score$/i.test(cells[1] || '')) { inTable = true; continue; }
    if (!inTable || /^-+$/.test(cells[0].replace(/:/g, ''))) continue;
    out[cells[0]] = num(cells[1]);
  }
  return out;
}

const pct = x => Math.round(x * 100);
const rel = (a, e) => Math.abs(a - e) / Math.max(a, e, 1);

// compare one plan with what the PR did. actual: { files: [{ path, lines }] }, scorecard: { Dimension: n | null }
export function score(plan, actual, scorecard = null) {
  const parts = {};
  // areas: did the PR touch what the plan named (precision), and stay inside it (recall)?
  const rx = plan.areas.map(a => ({ area: a, re: globRegex(a) }));
  const used = new Set(), outside = [];
  for (const f of actual.files) {
    const hit = rx.filter(r => r.re.test(f.path));
    for (const h of hit) used.add(h.area);
    if (!hit.length) outside.push(f.path);
  }
  const precision = plan.areas.length ? used.size / plan.areas.length : 0;
  const recall = actual.files.length ? (actual.files.length - outside.length) / actual.files.length : 1;
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0;
  parts.areas = { accuracy: pct(f1), precision: pct(precision), recall: pct(recall), planned: plan.areas.length, touched: used.size,
    files: actual.files.length, inside: actual.files.length - outside.length, outside, untouched: plan.areas.filter(a => !used.has(a)) };
  // size: relative error on files and lines, whichever the plan gave
  const actualSize = { files: actual.files.length, lines: actual.files.reduce((s, f) => s + (f.lines || 0), 0) };
  const sizeErr = Object.keys(plan.size).map(k => rel(actualSize[k], plan.size[k]));
  parts.size = sizeErr.length
    ? { accuracy: pct(1 - sizeErr.reduce((a, b) => a + b, 0) / sizeErr.length), estimate: plan.size, actual: actualSize }
    : { accuracy: null, estimate: plan.size, actual: actualSize, note: 'the plan gives no size' };
  // Forge scores: absolute difference on the 0–100 scale, only where both sides have a number
  const dims = [];
  for (const [k, e] of Object.entries(plan.scores)) {
    const a = scorecard ? scorecard[k] ?? scorecard[Object.keys(scorecard).find(x => x.toLowerCase() === k.toLowerCase())] ?? null : null;
    dims.push({ dimension: k, estimate: e, actual: a, error: e != null && a != null ? Math.abs(a - e) : null });
  }
  const compared = dims.filter(d => d.error != null);
  parts.scores = compared.length
    ? { accuracy: Math.max(0, Math.round(100 - compared.reduce((s, d) => s + d.error, 0) / compared.length)), dimensions: dims, compared: compared.length }
    : { accuracy: null, dimensions: dims, compared: 0,
      note: !Object.keys(plan.scores).length ? 'the plan gives no Forge scores' : !scorecard ? 'no scorecard given' : 'Forge measured none of the planned dimensions' };
  let w = 0, sum = 0;
  for (const [k, p] of Object.entries(parts)) if (p.accuracy != null) { w += WEIGHTS[k]; sum += WEIGHTS[k] * p.accuracy; }
  const accuracy = w ? Math.round(sum / w) : null;
  return { accuracy, grade: accuracy == null ? null : GRADES.find(([min]) => accuracy >= min)[1], parts };
}

// what the PR did and when its plan was written, from git
export function analyze({ repo = '.', base = 'origin/main', head = 'HEAD', plan: planPath = null, scorecard = null } = {}) {
  const git = gitIn(repo);
  const mb = git('merge-base', base, head).trim();
  const isPlan = p => p.startsWith(PLAN_DIR);
  if (!planPath) {
    const added = git('diff', '--name-only', '--diff-filter=A', mb, head, '--', PLAN_DIR).split('\n').filter(p => p && p !== TEMPLATE).sort();
    if (!added.length) return { status: 'no-plan', base: mb, head: git('rev-parse', head).trim() };
    planPath = added[0]; // the first by name; any others are listed in the report
  }
  const commits = git('rev-list', '--reverse', '--no-merges', `${mb}..${head}`).split('\n').filter(Boolean)
    .map(sha => ({ sha, files: git('diff-tree', '--no-commit-id', '--name-only', '-r', '--root', sha).split('\n').filter(Boolean) }));
  const firstCode = commits.findIndex(c => c.files.some(f => !isPlan(f)));
  const planCommits = commits.map((c, i) => (c.files.includes(planPath) ? i : -1)).filter(i => i >= 0);
  if (!planCommits.length) throw new UsageError(`${planPath}: no commit between ${base} and ${head} adds or changes it`);
  const late = firstCode >= 0 && planCommits[0] > firstCode;
  // the estimate: the plan as it stood when coding started (its first version if it came late)
  const before = planCommits.filter(i => firstCode < 0 || i <= firstCode);
  const estimateAt = commits[before.length ? before[before.length - 1] : planCommits[0]].sha;
  const revisions = planCommits.filter(i => commits[i].sha !== estimateAt && (firstCode < 0 || i > firstCode)).map(i => commits[i].sha.slice(0, 12));
  const plan = readPlan(git('show', `${estimateAt}:${planPath}`), planPath);
  const files = git('diff', '--numstat', '--no-renames', mb, head).split('\n').filter(Boolean).map(l => {
    const [a, d, ...p] = l.split('\t');
    return { path: p.join('\t'), lines: (a === '-' ? 0 : Number(a)) + (d === '-' ? 0 : Number(d)) };
  }).filter(f => !isPlan(f.path));
  const others = git('diff', '--name-only', '--diff-filter=A', mb, head, '--', PLAN_DIR).split('\n').filter(p => p && p !== TEMPLATE && p !== planPath);
  const result = score(plan, { files }, scorecard);
  return { status: 'scored', plan: planPath, summary: plan.summary, base: mb, head: git('rev-parse', head).trim(),
    estimateAt: estimateAt.slice(0, 12), firstCodeCommit: firstCode >= 0 ? commits[firstCode].sha.slice(0, 12) : null,
    late, revisions, trusted: !late, otherPlans: others, ...result };
}

const list = (xs, n = 10) => xs.slice(0, n).map(x => `\`${x}\``).join(', ') + (xs.length > n ? `, and ${xs.length - n} more` : '');

export function markdown(r) {
  if (r.status === 'no-plan') return '';
  const L = [];
  const a = r.parts.areas, s = r.parts.size, sc = r.parts.scores;
  L.push(`## Planning accuracy · ${r.accuracy == null ? 'n/a' : `${r.accuracy}/100 (${r.grade})`}`, '');
  L.push(r.late
    ? `⚠️ The plan \`${r.plan}\` was added after the first code commit (\`${r.firstCodeCommit}\`), so it is scored but not trusted as an estimate.`
    : `Plan \`${r.plan}\`, as committed before the first code commit${r.firstCodeCommit ? ` (\`${r.firstCodeCommit}\`)` : ''}.`);
  if (r.summary) L.push('', `> ${r.summary}`);
  L.push('', '| Part | Weight | Estimate | Actual | Accuracy |', '|---|---|---|---|---|');
  L.push(`| Areas | ${pct(WEIGHTS.areas)}% | ${a.planned} area${a.planned === 1 ? '' : 's'} | ${a.files} files, ${a.inside} inside the plan; ${a.touched} of ${a.planned} areas touched | ${a.accuracy} (precision ${a.precision}%, recall ${a.recall}%) |`);
  const est = Object.entries(s.estimate).map(([k, v]) => `${v} ${k}`).join(', ') || '—';
  L.push(`| Size | ${pct(WEIGHTS.size)}% | ${est} | ${s.actual.files} files, ${s.actual.lines} lines | ${s.accuracy ?? `n/a: ${s.note}`} |`);
  const de = sc.dimensions.map(d => `${d.dimension} ${d.estimate ?? 'n/a'}`).join(', ') || '—';
  const da = sc.dimensions.map(d => `${d.dimension} ${d.actual ?? 'n/a'}`).join(', ') || '—';
  L.push(`| Forge scores | ${pct(WEIGHTS.scores)}% | ${de} | ${da} | ${sc.accuracy != null ? `${sc.accuracy} (${sc.compared} of ${sc.dimensions.length} compared)` : `n/a: ${sc.note}`} |`);
  if (a.outside.length) L.push('', `**Outside the plan (${a.outside.length}):** ${list(a.outside)}`);
  if (a.untouched.length) L.push('', `**Planned but untouched (${a.untouched.length}):** ${list(a.untouched)}`);
  if (r.revisions.length) L.push('', `The plan was edited after coding started (${list(r.revisions)}). The score uses the version from before.`);
  if (r.otherPlans.length) L.push('', `This PR adds other plan files too, not scored: ${list(r.otherPlans)}.`);
  L.push('', `<sub>Areas are scored by F1 of precision (planned areas touched) and recall (changed files inside the plan); size by relative error; Forge scores by mean absolute difference where Forge measured a number. Parts with nothing to compare drop out. Base \`${r.base.slice(0, 12)}\` · head \`${r.head.slice(0, 12)}\` · [how it works](../blob/main/docs/FORGE-PLAN-ACCURACY.md)</sub>`);
  return L.join('\n') + '\n';
}

export function text(r) {
  if (r.status === 'no-plan') return 'plan-accuracy: this PR adds no plan under .forge/plans/\n';
  const a = r.parts.areas;
  return [`plan-accuracy: ${r.accuracy ?? 'n/a'}${r.grade ? ` (${r.grade})` : ''} for ${r.plan}${r.late ? ' — LATE: added after code' : ''}`,
    `  areas  ${a.accuracy}  precision ${a.precision}%  recall ${a.recall}%  outside: ${a.outside.length}  untouched: ${a.untouched.length}`,
    `  size   ${r.parts.size.accuracy ?? 'n/a'}  estimate ${JSON.stringify(r.parts.size.estimate)}  actual ${JSON.stringify(r.parts.size.actual)}`,
    `  scores ${r.parts.scores.accuracy ?? 'n/a'}  ${r.parts.scores.note || `${r.parts.scores.compared} compared`}`].join('\n') + '\n';
}

export function main(argv, out = s => process.stdout.write(s)) {
  const opts = {}, flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--json' || k === '--markdown') { flags.add(k); continue; }
    if (!['--base', '--head', '--plan', '--scorecard', '--repo', '--fail-below'].includes(k)) throw new UsageError(`unknown option ${k}`);
    const v = argv[++i];
    if (v == null || v.startsWith('--')) throw new UsageError(`${k} needs a value`);
    opts[k.slice(2)] = v;
  }
  let failBelow = null;
  if (opts['fail-below'] != null) {
    failBelow = num(opts['fail-below']);
    if (failBelow == null || failBelow < 0 || failBelow > 100) throw new UsageError('--fail-below takes a number from 0 to 100');
  }
  let scorecard = null;
  if (opts.scorecard) {
    if (!fs.existsSync(opts.scorecard)) throw new UsageError(`--scorecard ${opts.scorecard}: no such file`);
    scorecard = readScorecard(fs.readFileSync(opts.scorecard, 'utf8'));
  }
  const r = analyze({ repo: opts.repo || '.', base: opts.base || 'origin/main', head: opts.head || 'HEAD', plan: opts.plan || null, scorecard });
  out(flags.has('--json') ? JSON.stringify(r, null, 2) + '\n' : flags.has('--markdown') ? markdown(r) : text(r));
  return failBelow != null && r.status === 'scored' && r.accuracy != null && r.accuracy < failBelow ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) { process.stderr.write(`plan-accuracy: ${e.message}\n`); process.exitCode = e instanceof UsageError ? 2 : 1; }
}
