#!/usr/bin/env node
// Is each risk number in Forge's risk profile justified by this repository's history?
//
// `forge propose-profile` wrote .forge/risk-profile.proposed.yaml: a score per path, with the evidence behind it in the
// rule's `reason` (code files, bug-fix and total commits in the window, commits in the last 90 days, how many files use
// the most-referenced one, how many no test names). Nothing uses it until a person saves it as .forge/risk-profile.yaml,
// and the file asks that person to "check every rule". This does the checking that git alone can do, in two views:
//
// Forge's view, to check the reasons: the files Forge reads as code, grouped and counted the way Forge counts (see
// BUG_FIX below). Recomputed at the proposal's own commit this way, every rule's file count, bug-fix and total commits
// and 90-day commits come out as its reason says.
//
// The whole view, to judge the scores: every code file, `.mjs` included, which Forge does not read and which holds
// most of this repository's code and most of its bug fixes.
//
//   no-files         the rule matches no file: it scores nothing                                   (error)
//   bad-score        a rule with no path, or a score that is not a number from 0 to 1             (error)
//   generated        every file it matches is a generated skill copy (CONTRIBUTING: "Don't commit the generated
//                    files in a pull request"); its commits are regenerations, so a PR never meets the rule (warning)
//   unseen-code      most of the rule's code history is in files Forge does not read: the score rests on the rest (warning)
//   not-reproduced   the reason's counts, recomputed in Forge's view at the proposal commit, come out different (warning)
//   inversion        it scores above another rule whose history is at least as risky on every count (warning)
//   under-scored     a directory no rule covers gets the default score, yet its history is at least as risky on every
//                    count as a rule scored above the default (warning)
//   confidence       it claims more confidence than a rule with a larger sample (info)
//   drifted          its counts in Forge's view have moved since the proposal (info)
//   bug-fix-rule     where Forge's keyword and this script's bug-fix rules part ways (info)
//   kev              with Kev labels: where Kev and the rules disagree (info)
//
// It also counts the bug-fix commits made after the proposal, per rule and per uncovered directory: whether the fixes
// landed where the profile put the risk. Read-only: it reads git objects, never the working tree. A shallow clone has
// too little history to check against (`git fetch --unshallow`); it is refused.
//
//   node scripts/check-risk-profile.mjs [--profile F] [--repo DIR] [--at REV] [--json | --markdown] [--fail]
//     [--bug-rule rules|forge] [--labels F.jsonl] [--kev URL [--kev-model M]]   (see USAGE below)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseYamlDocs } from '../gpu-health/src/yaml.mjs';
import { FORGE_KEYWORD, classify, decide, labelWithKev, readLabels, writeLabels } from './commit-kind.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 86400;
// How Forge counted, found by reproducing every rule of the proposal at its own commit (docs/FORGE-RISK-CHECK.md):
// a bug fix is a non-merge commit whose subject has the word fix, fixes, fixed or fixing anywhere (so "fixed-length
// benchmark metrics" counts); code is .js, .py, .ts and .tsx, never .mjs; tests are left out; `dir/**` holds the files
// whose directory starts with those (up to two) segments, so `video/**` is the files directly in video/ while
// video/src/** has its own rule; commits are counted per file and summed. Its "used by" and "not named by any test"
// counts were not reproduced, so they are measured here and not compared.
export const BUG_FIX = FORGE_KEYWORD;
// Forge's rule is used only to reproduce its reasons. Everything this script judges counts a bug fix with
// commit-kind.mjs instead: conventional types, leading verbs, CHANGELOG "Fixed" entries, the pull request's title,
// compounds such as "fixed-length" left out, and an optional Kev decision model.
export const FORGE_CODE = /\.(js|py|ts|tsx)$/;
export const ALL_CODE = /\.(js|mjs|cjs|py|ts|tsx)$/;
// everything in a skill folder but its SKILL.md is generated from the tools (CONTRIBUTING.md, "Skills")
export const GENERATED = /^skills\/[^/]+\/(?!SKILL\.md$)/;
const HAND_WRITTEN_SKILL = /^skills\/[^/]+\/SKILL\.md$/;
// a rule that holds only generated files (a skill folder's SKILL.md aside) scores what no pull request changes
const generatedOnly = files => files.some(f => GENERATED.test(f)) && files.every(f => GENERATED.test(f) || HAND_WRITTEN_SKILL.test(f));
// file rules are compared with file rules and directory rules with directory rules: a directory's sums hold its files'
const kindOf = glob => (/\/\*\*$/.test(glob) ? 'dir' : /[*?]/.test(glob) ? 'glob' : 'file');
export const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$|(^|\/)test_[^/]*\.py$|_test\.py$/;
const CONFIDENCE = { low: 0, medium: 1, high: 2 };
const SEVERITY = { error: 0, warning: 1, info: 2 };
const HOT_FILES = 10;

export class UsageError extends Error {}
// with `input`, the output is a Buffer (cat-file --batch sizes are in bytes)
const git = (repo, args, input) => execFileSync('git', ['-C', repo, ...args], { input, maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'], ...(input === undefined ? { encoding: 'utf8' } : {}) });

// `dir/**`, `dir/*.js`, an exact path → an anchored regular expression over repository paths
export function globRe(p) {
  const part = x => x.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${String(p).split('**').map(part).join('.*')}$`);
}
// a file's group, as Forge's directory rules read it: the first two segments of its directory
// (fleetscope/src/a/b.js → fleetscope/src; video/remotion.config.ts → video; README.md → '')
export const groupOf = f => f.split('/').slice(0, -1).slice(0, 2).join('/');
// the files a rule path holds: `dir/**` → the files of group dir; an exact path → that file; another glob → its matches
export function matcher(p) {
  const s = String(p);
  if (/^[^*?]+\/\*\*$/.test(s) && s.slice(0, -3).split('/').length <= 2) { const g = s.slice(0, -3); return f => groupOf(f) === g; }
  if (!/[*?]/.test(s)) return f => f === s;
  const re = globRe(s);
  return f => re.test(f);
}

// the counts Forge wrote into a rule's reason; a count it did not write is undefined
export function parseReason(reason) {
  const s = String(reason ?? '').replace(/\s+/g, ' ');
  const n = re => { const m = re.exec(s); return m ? Number(m[1]) : undefined; };
  const commits = /(\d+) bug-fix and (\d+) total commits/.exec(s);
  const untestedDir = /(\d+) of (\d+) files not named by any test/.exec(s);
  return {
    files: n(/(\d+) files;/),
    bugFix: commits ? Number(commits[1]) : undefined,
    total: commits ? Number(commits[2]) : undefined,
    recent: n(/(\d+) in the last 90 days/),
    usedBy: n(/used by (\d+) other/),
    untested: untestedDir ? Number(untestedDir[1]) : /no test names it/.test(s) ? 1 : undefined,
    sensitive: /sensitive name/.test(s),
  };
}

// all blobs of `paths` at `rev`, through one `git cat-file --batch`
function readBlobs(repo, rev, paths) {
  const out = new Map();
  if (!paths.length) return out;
  const buf = git(repo, ['cat-file', '--batch'], paths.map(p => `${rev}:${p}`).join('\n') + '\n');
  let at = 0;
  for (const p of paths) {
    const nl = buf.indexOf(10, at);
    const m = /^\S+ blob (\d+)$/.exec(buf.subarray(at, nl).toString());
    at = nl + 1;
    if (!m) continue; // "missing" or not a blob
    out.set(p, buf.subarray(at, at + Number(m[1])).toString('utf8'));
    at += Number(m[1]) + 1;
  }
  return out;
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"](\.{1,2}\/[^'"]+)['"]/gm;
function resolveImport(from, spec, fileSet) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(from), spec));
  return [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.ts`, `${base}/index.js`, `${base}/index.mjs`].find(c => fileSet.has(c));
}

// The repository at one revision: its files, the window's commits per file, who imports whom, what the tests name.
export function snapshot(repo, rev, windowDays, judge = c => ({ bug: BUG_FIX.test(c.subject) })) {
  let time;
  try { time = Number(git(repo, ['show', '-s', '--format=%ct', `${rev}^{commit}`]).trim()); } catch { return null; }
  const files = git(repo, ['ls-tree', '-r', '--name-only', rev]).split('\n').filter(Boolean);
  const fileSet = new Set(files);
  const since = time - windowDays * DAY;
  const commits = [];
  const perFile = new Map();
  for (const block of git(repo, ['log', rev, '--no-merges', '--format=%x1e%H%x09%ct%x09%s', '--name-only']).split('\x1e').slice(1)) {
    const [head, ...names] = block.split('\n');
    const [sha, ct, ...subject] = head.split('\t');
    if (Number(ct) < since || Number(ct) > time) continue;
    const c = { sha, time: Number(ct), subject: subject.join('\t'), files: names.filter(Boolean) };
    c.forgeBug = BUG_FIX.test(c.subject);
    Object.assign(c, judge(c));
    commits.push(c);
    for (const f of c.files) { if (!perFile.has(f)) perFile.set(f, []); perFile.get(f).push(c); }
  }
  const text = readBlobs(repo, rev, files.filter(f => ALL_CODE.test(f)));
  const importers = new Map(); // target → Set of files that import it
  for (const [f, src] of text) {
    for (const m of src.matchAll(IMPORT)) {
      const t = resolveImport(f, m[1], fileSet);
      if (!t || t === f) continue;
      if (!importers.has(t)) importers.set(t, new Set());
      importers.get(t).add(f);
    }
  }
  const tests = [...text].filter(([f]) => TEST_FILE.test(f));
  const reached = new Map();
  const reach = f => {
    if (!reached.has(f)) {
      const seen = new Set(), todo = [f];
      while (todo.length) for (const g of importers.get(todo.pop()) ?? []) if (g !== f && !seen.has(g)) { seen.add(g); todo.push(g); }
      reached.set(f, seen.size);
    }
    return reached.get(f);
  };
  const named = f => { const base = path.posix.basename(f); return tests.some(([t, src]) => t !== f && (src.includes(base) || importers.get(f)?.has(t))); };
  return { rev, time, files, commits, perFile, usedBy: f => importers.get(f)?.size ?? 0, reach, named };
}

// the counts for a set of files, Forge's way: commits per file, summed
export function evidence(snap, files, bugKey = 'bug') {
  const per = f => snap.perFile.get(f) ?? [];
  const sum = pick => files.reduce((s, f) => s + per(f).filter(pick).length, 0);
  const distinct = new Set(files.flatMap(f => per(f)));
  const untested = files.filter(f => !snap.named(f)).length;
  return {
    files: files.length,
    bugFix: sum(c => c[bugKey]),
    total: sum(() => true),
    recent: sum(c => c.time >= snap.time - 90 * DAY),
    commits: distinct.size,
    bugFixCommits: [...distinct].filter(c => c[bugKey]).length,
    bugFixSubjects: [...distinct].filter(c => c[bugKey]).map(c => c.subject),
    usedBy: Math.max(0, ...files.map(snap.usedBy)),
    usedByTransitive: Math.max(0, ...files.map(snap.reach)),
    untested,
    untestedShare: files.length ? untested / files.length : 0,
  };
}

// a's history is at least as risky as b's on every count, and riskier on one (b's "sensitive name" is a count a lacks)
export function dominates(a, b) {
  const keys = ['bugFix', 'total', 'usedBy', 'untestedShare'];
  return keys.every(k => a[k] >= b[k]) && keys.some(k => a[k] > b[k]) && !(b.sensitive && !a.sensitive);
}

const fmt = s => (Number.isFinite(s) ? String(Math.round(s * 100) / 100) : String(s));
// generated skill copy → the source file or directory it is copied from, when that exists
const sourceOf = (p, files) => {
  const m = /^skills\/[^/]+\/(?:scripts|references)\/(.+)$/.exec(p);
  return m && files.some(f => globRe(m[1]).test(f)) ? m[1] : null;
};

// Each commit → the pull request that brought it in: GitHub's merge commit says "Merge pull request #N from
// owner/branch" with the title as its body's first line, and the commits it brought are first-parent..second-parent.
// The oldest merge that brings a commit wins (a later merge of main back into a branch brings nothing new).
export function pullRequests(repo, rev) {
  const out = new Map();
  const merges = git(repo, ['log', rev, '--merges', '--reverse', '--format=%x1e%H%x1f%P%x1f%s%x1f%b']).split('\x1e').slice(1);
  for (const m of merges) {
    const [, parents, subject, body] = m.split('\x1f');
    const pr = /^Merge pull request #(\d+) from [^/\s]+\/(\S+)/.exec(subject);
    const [p1, p2] = parents.trim().split(' ');
    if (!pr || !p2) continue;
    const info = { number: Number(pr[1]), branch: pr[2], title: String(body ?? '').split('\n').map(l => l.trim()).find(Boolean) ?? '' };
    for (const sha of git(repo, ['rev-list', '--no-merges', `${p1}..${p2}`]).split('\n').filter(Boolean)) if (!out.has(sha)) out.set(sha, info);
  }
  return out;
}

// commits that add a "Fixed" heading to CHANGELOG.md, not counting a heading they only move (removed and re-added)
export function changelogFixes(repo, rev) {
  const out = new Set();
  for (const block of git(repo, ['log', rev, '--no-merges', '--format=%x1e%H', '-p', '-U0', '--', 'CHANGELOG.md']).split('\x1e').slice(1)) {
    const [sha, ...lines] = block.split('\n');
    const heading = /^[+-]#{2,4}\s*Fixed\b.*$/;
    const added = lines.filter(l => l.startsWith('+') && heading.test(l)).map(l => l.slice(1).trim());
    const removed = new Set(lines.filter(l => l.startsWith('-') && heading.test(l)).map(l => l.slice(1).trim()));
    if (added.some(h => !removed.has(h))) out.add(sha.trim());
  }
  return out;
}

// how this script decides a bug fix: 'rules' (commit-kind.mjs, plus Kev labels when given) or 'forge' (the keyword)
export function makeJudge(repo, rev, { bugRule = 'rules', labels = null } = {}) {
  if (bugRule === 'forge') return c => ({ bug: BUG_FIX.test(c.subject), by: 'forge' });
  const prs = pullRequests(repo, rev), fixed = changelogFixes(repo, rev);
  return c => {
    const rules = classify({ subject: c.subject, files: c.files, pr: prs.get(c.sha), changelogFixed: fixed.has(c.sha) });
    const kev = labels?.get(c.sha) ?? null;
    const d = decide(rules, kev);
    return { bug: d.bug, by: d.by, rules, kev, pr: prs.get(c.sha)?.number ?? null };
  };
}

// the window's commits with what Kev is shown: subject, body, files and pull request title
export function commitsForLabels(repo, at, windowDays) {
  const time = Number(git(repo, ['show', '-s', '--format=%ct', `${at}^{commit}`]).trim());
  const prs = pullRequests(repo, at);
  return git(repo, ['log', at, '--no-merges', `--since=${new Date((time - windowDays * DAY) * 1000).toISOString()}`, '--format=%x1e%H%x1f%s%x1f%b%x1f', '--name-only'])
    .split('\x1e').slice(1).map(b => { const [sha, subject, body, names] = b.split('\x1f'); return { sha, subject, body: body.trim(), files: names.split('\n').filter(Boolean), pr: prs.get(sha) }; });
}

export function check(profile, { repo = ROOT, at = 'HEAD', bugRule = 'rules', labels = null } = {}) {
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.rules)) throw new UsageError('the profile has no rules: list');
  if (git(repo, ['rev-parse', '--is-shallow-repository']).trim() === 'true') throw new UsageError(`${repo} is a shallow clone: its history is cut short, so every count would be too low. Run git fetch --unshallow first`);
  const windowDays = Number(profile.window_days) > 0 ? Number(profile.window_days) : 365;
  const def = Number.isFinite(Number(profile.default)) ? Number(profile.default) : 0;
  if (!['rules', 'forge'].includes(bugRule)) throw new UsageError(`--bug-rule takes rules or forge (got ${bugRule})`);
  let judge;
  try { judge = makeJudge(repo, at, { bugRule, labels }); } catch { throw new UsageError(`--at ${at} is not a commit in ${repo}`); }
  const now = snapshot(repo, at, windowDays, judge);
  if (!now) throw new UsageError(`--at ${at} is not a commit in ${repo}`);
  const from = profile.proposed_from ? snapshot(repo, String(profile.proposed_from), windowDays, judge) : null;
  const findings = [];
  const add = (severity, rule, where, message) => findings.push({ severity, rule, path: where, message });
  if (profile.proposed_from && !from) add('warning', 'not-reproduced', null, `proposed_from ${profile.proposed_from} is not a commit in this history, so no reason can be recomputed`);

  const rules = profile.rules.map((r, i) => {
    const glob = typeof r?.path === 'string' && r.path ? r.path : null;
    return { index: i, key: glob ?? `rules[${i}]`, glob, has: glob ? matcher(glob) : null, score: Number(r?.score), rawScore: r?.score,
      confidence: r?.confidence ?? null, reason: parseReason(r?.reason), sensitive: parseReason(r?.reason).sensitive };
  });
  const valid = rules.filter(r => r.glob);
  for (const r of rules) if (!r.glob) add('error', 'bad-score', r.key, 'the rule has no path');

  // groups no rule reaches, named as Forge would: fleetops/src/a.mjs → fleetops/src/** ; scripts/x.mjs → scripts/**
  const code = files => files.filter(f => ALL_CODE.test(f) && !TEST_FILE.test(f) && !GENERATED.test(f));
  const groups = new Map();
  for (const f of code(now.files)) {
    const g = groupOf(f);
    if (!g || valid.some(r => r.has(f)) || groups.has(g)) continue;
    groups.set(g, { key: `${g}/**`, glob: `${g}/**`, has: x => groupOf(x) === g, score: def, sensitive: false, uncovered: true });
  }
  const uncovered = [...groups.values()];

  // Forge's view (FORGE_CODE, most specific rule) and the whole view (all code), at HEAD and at the proposal
  const forgeFiles = snap => snap.files.filter(f => FORGE_CODE.test(f) && !TEST_FILE.test(f));
  const view = (snap, files, patterns, key) => { const by = new Map(patterns.map(p => [p.key, files.filter(p.has)])); return k => evidence(snap, by.get(k) ?? [], key); };
  const forgeNow = view(now, forgeFiles(now), valid, 'forgeBug');
  const forgeThen = from ? view(from, forgeFiles(from), valid, 'forgeBug') : null;
  const allNow = view(now, now.files.filter(f => ALL_CODE.test(f) && !TEST_FILE.test(f)), [...valid, ...uncovered]);
  for (const r of valid) { r.forge = forgeNow(r.key); r.then = forgeThen?.(r.key) ?? null; r.all = allNow(r.key); r.matched = now.files.filter(r.has); }
  for (const u of uncovered) u.all = allNow(u.key);

  for (const r of valid) {
    if (!(r.score >= 0 && r.score <= 1)) add('error', 'bad-score', r.key, `score ${r.rawScore} is not a number from 0 to 1`);
    if (!r.matched.length) { add('error', 'no-files', r.key, `matches no file at ${at}: the score applies to nothing`); continue; }
    if (generatedOnly(r.matched)) {
      const src = sourceOf(r.glob, now.files);
      add('warning', 'generated', r.key, `every file it matches is a generated skill copy, regenerated on main after a merge and never changed by a pull request${src ? `; score the source, ${src}, instead` : ''}`);
    } else if (r.all.total > r.forge.total * 2 && r.all.files > r.forge.files) {
      add('warning', 'unseen-code', r.key, `Forge read ${r.forge.files} of its ${r.all.files} code files (${r.forge.total} file-commits, ${r.forge.bugFix} bug-fix); the ${r.all.files - r.forge.files} it does not read (.mjs, .cjs) carry ${r.all.total - r.forge.total} file-commits and ${r.all.bugFix - r.forge.bugFix} bug-fix ones, so the score rests on the smaller part`);
    }
    if (r.then) {
      // only the counts this reproduces (see BUG_FIX); "used by" and "not named by any test" are not compared
      const diff = ['files', 'bugFix', 'total', 'recent'].filter(k => r.reason[k] !== undefined && r.reason[k] !== r.then[k])
        .map(k => `${k} ${r.reason[k]} in the reason, ${r.then[k]} recomputed`);
      if (diff.length) add('warning', 'not-reproduced', r.key, `at ${profile.proposed_from}: ${diff.join('; ')}`);
      const moved = ['bugFix', 'total'].filter(k => r.forge[k] !== r.then[k]).map(k => `${k} ${r.then[k]} → ${r.forge[k]}`);
      if (moved.length && !generatedOnly(r.matched)) add('info', 'drifted', r.key, `in Forge's view since the proposal: ${moved.join(', ')}`);
    }
  }

  // the scores against the whole history
  const scored = valid.filter(r => r.matched.length && r.score >= 0 && r.score <= 1 && !generatedOnly(r.matched));
  for (const r of valid) r.kind = kindOf(r.glob);
  const ev = r => ({ ...r.all, sensitive: r.sensitive });
  for (const a of scored) {
    const over = scored.filter(b => b !== a && b.kind === a.kind && a.score > b.score && dominates(ev(b), ev(a))).sort((x, y) => x.score - y.score);
    if (over.length) add('warning', 'inversion', a.key, `scored ${fmt(a.score)}, above ${over.slice(0, 3).map(b => `${b.key} (${fmt(b.score)}: ${b.all.bugFix} bug-fix of ${b.all.total})`).join(', ')}${over.length > 3 ? ` and ${over.length - 3} more` : ''}, whose history is at least as risky on every count; this rule has ${a.all.bugFix} bug-fix of ${a.all.total} file-commits`);
    const bigger = scored.filter(b => b !== a && b.kind === a.kind && CONFIDENCE[a.confidence] > CONFIDENCE[b.confidence] && b.all.total > a.all.total).sort((x, y) => y.all.total - x.all.total);
    if (bigger.length) add('info', 'confidence', a.key, `${a.confidence} confidence on ${a.all.total} file-commits, while ${bigger[0].key} is ${bigger[0].confidence} on ${bigger[0].all.total}`);
  }
  for (const u of uncovered) {
    const under = scored.filter(r => r.kind === 'dir' && r.score > def && dominates(u.all, ev(r))).sort((x, y) => y.score - x.score);
    if (under.length) add('warning', 'under-scored', u.key, `no rule covers it, so the default ${fmt(def)} applies, yet its history (${u.all.files} code files, ${u.all.bugFix} bug-fix of ${u.all.total} file-commits, used by ${u.all.usedBy}) is at least as risky as ${under[0].key}, scored ${fmt(under[0].score)}`);
  }
  // files no file rule names, against the file rules scored above the default: the hottest HOT_FILES are named
  const fileRules = scored.filter(r => r.kind === 'file' && r.score > def);
  const scoreOf = f => Math.max(def, ...valid.filter(r => r.kind === 'dir' && r.has(f) && r.score >= 0 && r.score <= 1).map(r => r.score));
  const hot = fileRules.length ? code(now.files).filter(f => !valid.some(r => r.kind === 'file' && r.has(f))).map(f => ({ f, e: evidence(now, [f]), score: scoreOf(f) }))
    .map(x => ({ ...x, beats: fileRules.filter(r => r.score > x.score && dominates(x.e, ev(r))).sort((a, b) => b.score - a.score) }))
    .filter(x => x.beats.length).sort((a, b) => b.e.bugFix - a.e.bugFix || b.e.total - a.e.total) : [];
  for (const x of hot.slice(0, HOT_FILES)) add('warning', 'under-scored', x.f, `no rule names it, so it gets ${fmt(x.score)}, yet its history (${x.e.bugFix} bug-fix of ${x.e.total} commits, used by ${x.e.usedBy}${x.e.untested ? ', no test names it' : ''}) is at least as risky as ${x.beats[0].key}, scored ${fmt(x.beats[0].score)}`);
  if (hot.length > HOT_FILES) add('info', 'under-scored', null, `${hot.length - HOT_FILES} more files no rule names are at least as risky as a file rule scored above the default (--json lists them all)`);

  // after the proposal: where did the bug fixes land? (distinct commits, whole view)
  let since = null;
  if (from) {
    const later = now.commits.filter(c => c.time > from.time && c.bug);
    const counted = f => ALL_CODE.test(f) && !TEST_FILE.test(f);
    for (const x of [...valid, ...uncovered]) x.after = later.filter(c => c.files.some(f => counted(f) && x.has(f))).length;
    // distinct commits per bucket; generated-copy rules are left out (their files change only with their source)
    const touching = xs => later.filter(c => c.files.some(f => counted(f) && xs.some(x => x.has(f)))).length;
    const own = valid.filter(r => r.matched.length && !generatedOnly(r.matched));
    since = { bugFixCommits: later.length, inRulesAboveDefault: touching(own.filter(r => r.score > def)), inRulesAtOrBelowDefault: touching(own.filter(r => !(r.score > def))),
      inUncovered: touching(uncovered), byUncovered: Object.fromEntries(uncovered.filter(u => u.after).sort((a, b) => b.after - a.after).map(u => [u.key, u.after])) };
  }

  const allCode = code(now.files).length, forgeCode = code(now.files).filter(f => FORGE_CODE.test(f)).length;
  const fixes = now.commits.filter(c => c.bug), seenFixes = fixes.filter(c => c.files.some(f => FORGE_CODE.test(f) && !TEST_FILE.test(f))).length;
  // how the bug-fix call was made, and where Forge's keyword, the rules and Kev part ways
  const brief = xs => xs.map(c => ({ sha: c.sha.slice(0, 12), subject: c.subject, evidence: (c.rules?.evidence ?? []).map(e => `${e.strength}: ${e.signal} → ${e.says}`), ...(c.kev ? { kevPFix: c.kev.pFix, kevKind: c.kev.kind } : {}) }));
  const onlyKeyword = now.commits.filter(c => c.forgeBug && !c.bug), onlyHere = now.commits.filter(c => c.bug && !c.forgeBug);
  const labelled = now.commits.filter(c => c.kev);
  const classification = {
    bugRule, forgeKeyword: now.commits.filter(c => c.forgeBug).length, thisScript: fixes.length,
    onlyForgeKeyword: brief(onlyKeyword), onlyThisScript: brief(onlyHere),
    kev: labelled.length ? { model: labelled[0].kev.model, labelled: labelled.length, of: now.commits.length, decided: now.commits.filter(c => c.by === 'kev').length,
      disagreesWithRules: brief(labelled.filter(c => (c.kev.pFix >= 0.5) !== c.rules.bug)) } : null,
  };
  const eg = xs => xs.slice(0, 3).map(c => `"${c.subject.length > 70 ? `${c.subject.slice(0, 67)}…` : c.subject}"`).join(', ');
  if (bugRule === 'rules' && (onlyKeyword.length || onlyHere.length))
    add('info', 'bug-fix-rule', null, `Forge's keyword rule counts ${classification.forgeKeyword} bug fixes in the window, this script ${fixes.length}: ${onlyKeyword.length} only by the keyword${onlyKeyword.length ? ` (${eg(onlyKeyword)})` : ''}, ${onlyHere.length} only here${onlyHere.length ? ` (${eg(onlyHere)})` : ''}`);
  if (classification.kev?.disagreesWithRules.length)
    add('info', 'kev', null, `Kev (${classification.kev.model}) and the rules disagree on ${classification.kev.disagreesWithRules.length} of ${labelled.length} commits it labelled; where no rule signal was strong, Kev decided (${classification.kev.decided} commits)`);
  findings.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity] || String(a.path).localeCompare(String(b.path)));
  const counts = Object.fromEntries(Object.keys(SEVERITY).map(s => [s, findings.filter(f => f.severity === s).length]));
  const row = x => ({ path: x.key, score: x.score, ...(x.uncovered ? { uncovered: true } : { confidence: x.confidence, reason: x.reason, forgeView: x.forge, atProposal: x.then }),
    evidence: x.all ?? null, bugFixesSinceProposal: x.after ?? null });
  return {
    at: { rev: at, time: new Date(now.time * 1000).toISOString() },
    proposedFrom: from ? { rev: String(profile.proposed_from), time: new Date(from.time * 1000).toISOString() } : null,
    windowDays, default: def, bugFixRule: BUG_FIX.source, forgeCode: FORGE_CODE.source,
    coverage: { codeFiles: allCode, readByForge: forgeCode, bugFixCommits: fixes.length, bugFixCommitsTouchingForgeCode: seenFixes },
    sinceProposal: since, classification, counts, findings,
    hotFiles: hot.map(x => ({ path: x.f, score: x.score, evidence: x.e, atLeastAsRiskyAs: x.beats.map(r => ({ path: r.key, score: r.score })) })),
    rules: valid.map(row), uncovered: uncovered.map(row),
  };
}

function render(res, md) {
  const L = [], c = res.coverage, n = res.counts;
  const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : 'n/a');
  L.push(md ? '### Forge risk profile: is each score justified by history?' : 'Forge risk profile: is each score justified by history?');
  L.push(`At ${res.at.rev} (${res.at.time.slice(0, 10)}), ${res.windowDays}-day window${res.proposedFrom ? `, proposed from ${res.proposedFrom.rev} (${res.proposedFrom.time.slice(0, 10)})` : ''}: ${n.error} errors, ${n.warning} warnings, ${n.info} notes.`);
  L.push(`Forge reads ${c.readByForge} of ${c.codeFiles} code files (${pct(c.readByForge, c.codeFiles)}); ${c.bugFixCommitsTouchingForgeCode} of the window's ${c.bugFixCommits} bug-fix commits touch one of them (${pct(c.bugFixCommitsTouchingForgeCode, c.bugFixCommits)}).`);
  const k = res.classification;
  L.push(`Bug fixes by ${k.bugRule === 'forge' ? "Forge's keyword rule" : `the rules in scripts/commit-kind.mjs${k.kev ? ` and Kev (${k.kev.model}, ${k.kev.labelled} of ${k.kev.of} commits labelled)` : ''}`}: ${k.thisScript} in the window; Forge's keyword rule counts ${k.forgeKeyword}.`);
  if (res.sinceProposal) {
    const s = res.sinceProposal;
    const top = Object.entries(s.byUncovered).slice(0, 3).map(([k, v]) => `${k} ${v}`).join(', ');
    L.push(`Since the proposal, ${s.bugFixCommits} bug-fix commits: ${s.inRulesAboveDefault} touched code a rule scores above the default, ${s.inRulesAtOrBelowDefault} code a rule scores at or below it, ${s.inUncovered} code no rule covers${top ? ` (${top})` : ''}. Generated skill copies are left out; a commit can touch several.`);
  }
  L.push('');
  for (const f of res.findings) L.push(`${md ? '- ' : '  '}${f.severity.toUpperCase()} ${f.rule} ${f.path ?? ''}: ${f.message}`);
  if (res.findings.length) L.push('');
  const head = ['path', 'score', 'conf', 'code files', 'bug-fix/file-commits', '90d', 'used by', 'untested', 'Forge read', 'fixes since'];
  const rows = [...res.rules, ...res.uncovered].map(r => [r.uncovered ? `${r.path} (no rule)` : r.path, r.uncovered ? `${fmt(r.score)} (default)` : fmt(r.score), r.confidence ?? '',
    r.evidence.files, `${r.evidence.bugFix}/${r.evidence.total}`, r.evidence.recent, r.evidence.usedBy, r.evidence.untested, r.forgeView ? `${r.forgeView.files} files` : '-', r.bugFixesSinceProposal ?? '']);
  if (md) L.push('<details><summary>Evidence per rule and uncovered directory</summary>', '', `| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.join(' | ')} |`), '', '</details>');
  else { const w = head.map((h, i) => Math.max(h.length, ...rows.map(r => String(r[i]).length))); L.push(head.map((h, i) => h.padEnd(w[i])).join('  '), ...rows.map(r => r.map((x, i) => String(x).padEnd(w[i])).join('  '))); }
  L.push('', `Counts are per file and summed, as Forge counts them, over every code file (${ALL_CODE.source}); "Forge read" is how many of them have the extensions Forge reads (${res.forgeCode}). Forge's own counts ("Forge read", the reasons) use its keyword rule, /${res.bugFixRule}/i; everything else uses ${res.classification.bugRule === 'forge' ? 'the same rule' : 'scripts/commit-kind.mjs'}.`);
  return L.join('\n');
}

const USAGE = `usage: node scripts/check-risk-profile.mjs [--profile F] [--repo DIR] [--at REV] [--json | --markdown] [--fail]
         [--bug-rule rules|forge] [--labels F.jsonl] [--kev URL [--kev-model M]]
  --bug-rule  how a commit counts as a bug fix outside Forge's own counts: rules (default; scripts/commit-kind.mjs) or forge
  --labels    Kev labels saved earlier (JSON lines), used offline; with --kev, new labels are added to it
  --kev       a Kev server (https://github.com/jaredpalmer/kev) to label the window's commits; optional. Sends each
              commit's subject, message, file names and pull request title, never file contents. A key, if the server
              needs one, comes from the KEV_API_KEY environment variable`;

export async function main(argv, { fetchImpl, log = () => {} } = {}) {
  const o = { repo: ROOT, at: 'HEAD', profile: null, json: false, md: false, fail: false, bugRule: 'rules', labels: null, kev: null, kevModel: 'kev-latest' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new UsageError(`${a} needs a value`); return v; };
    if (a === '--profile') o.profile = val();
    else if (a === '--repo') o.repo = path.resolve(val());
    else if (a === '--at') o.at = val();
    else if (a === '--json') o.json = true;
    else if (a === '--markdown') o.md = true;
    else if (a === '--fail') o.fail = true;
    else if (a === '--bug-rule') o.bugRule = val();
    else if (a === '--labels') o.labels = path.resolve(val());
    else if (a === '--kev') o.kev = val();
    else if (a === '--kev-model') o.kevModel = val();
    else if (a === '-h' || a === '--help') return { code: 0, out: USAGE };
    else throw new UsageError(`unknown argument ${a}`);
  }
  if (o.json && o.md) throw new UsageError('--json and --markdown are exclusive');
  if (!['rules', 'forge'].includes(o.bugRule)) throw new UsageError(`--bug-rule takes rules or forge (got ${o.bugRule})`);
  if (o.kev && !/^https?:\/\//.test(o.kev)) throw new UsageError(`--kev takes the server's http(s) URL (got ${o.kev})`);
  if ((o.kev || o.labels) && o.bugRule === 'forge') throw new UsageError('--kev and --labels need --bug-rule rules');
  if (!o.profile) o.profile = ['.forge/risk-profile.yaml', '.forge/risk-profile.proposed.yaml'].map(p => path.join(o.repo, p)).find(p => fs.existsSync(p)) ?? path.join(o.repo, '.forge/risk-profile.yaml');
  if (!fs.existsSync(o.profile)) throw new UsageError(`no profile at ${o.profile}`);
  let doc;
  try { doc = parseYamlDocs(fs.readFileSync(o.profile, 'utf8'))[0]; } catch (e) { throw new UsageError(`${o.profile} is not YAML: ${e.message}`); }

  // Kev is optional: saved labels are read offline; only --kev talks to a server
  let labels = null;
  if (o.labels && fs.existsSync(o.labels)) labels = readLabels(fs.readFileSync(o.labels, 'utf8'));
  else if (o.labels && !o.kev) throw new UsageError(`no labels at ${o.labels}`);
  if (o.kev) {
    const windowDays = Number(doc?.window_days) > 0 ? Number(doc.window_days) : 365;
    let commits;
    try { commits = commitsForLabels(o.repo, o.at, windowDays); } catch { throw new UsageError(`--at ${o.at} is not a commit in ${o.repo}`); }
    const cache = labels ?? new Map();
    const errors = [];
    const run = await labelWithKev(commits, { url: o.kev, model: o.kevModel, cache, fetchImpl, onError: (c, e) => errors.push(`${c.sha.slice(0, 12)}: ${e.message}`) });
    log(`Kev ${o.kevModel} at ${o.kev}: asked about ${run.asked} commits, ${run.failed} failed${errors.length ? ` (first: ${errors[0]})` : ''}; ${run.labels.size} labelled`);
    if (run.asked && run.failed === run.asked) throw new UsageError(`Kev at ${o.kev} answered none of ${run.asked} requests (first error: ${errors[0]}); nothing was labelled`);
    labels = cache;
    if (o.labels) fs.writeFileSync(o.labels, writeLabels(cache));
  }
  const res = check(doc, { repo: o.repo, at: o.at, bugRule: o.bugRule, labels });
  return { code: o.fail && (res.counts.error || res.counts.warning) ? 1 : 0, out: o.json ? JSON.stringify(res, null, 2) : render(res, o.md) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { code, out } = await main(process.argv.slice(2), { log: m => process.stderr.write(`check-risk-profile: ${m}\n`) });
    process.stdout.write(out + '\n');
    process.exitCode = code;
  } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    process.stderr.write(`check-risk-profile: ${e.message}\n`);
    process.exitCode = 2;
  }
}
