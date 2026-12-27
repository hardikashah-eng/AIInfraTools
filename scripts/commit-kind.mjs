// Is a commit a bug fix? Forge decides by the word: "fix", "fixes", "fixed" or "fixing" anywhere in the subject. That
// counts "Tighten guards and fixed-length metrics" and any commit that names the fix-skew tool, and misses a revert or
// a fix worded otherwise. This classifies a commit from several signals, each recorded as evidence with its strength,
// and can take a second opinion from a Kev decision model (https://github.com/jaredpalmer/kev) when one is configured.
// Kev is optional: without it nothing leaves the machine.
//
// Signals, strongest first:
//   high      a conventional-commit type (fix:, revert:, hotfix: → a fix; feat:, docs:, test:, ci:, chore:, refactor:,
//             perf:, style:, build: → not a fix: the author said what it is); a subject that starts with Fix, Fixes,
//             Fixed, Revert, Hotfix or Bugfix; a "Fixed" heading the commit adds to CHANGELOG.md (moved ones excluded,
//             and only when the commit changes more than docs); a release commit (Release …, a bare version) or one
//             that changes only Markdown → not a fix
//   medium    the word fix elsewhere in the subject, not as part of a compound or name (fixed-length, fixed-size,
//             fixed point, fix-skew)
//   low       bug words: bug, regression, crash, hang, broken, broke, off-by-one; a pull request with a fix title or a
//             fix/ branch (a docs or CI commit inside a fix PR is not a fix itself)
// A commit is a fix when its strongest positive signal is medium or high and no high signal says otherwise. With Kev,
// a high signal still decides (it is the author's own label); otherwise Kev's probability decides, and where it and
// the rules disagree, both are reported.

export const FORGE_KEYWORD = /\bfix(e[sd]|ing)?\b/i;
const FIX_TYPES = new Set(['fix', 'hotfix', 'bugfix', 'revert']);
const OTHER_TYPES = new Set(['feat', 'feature', 'docs', 'doc', 'test', 'tests', 'ci', 'chore', 'refactor', 'perf', 'style', 'build', 'release']);
const CONVENTIONAL = /^([a-z]+)(\([^)]*\))?!?:\s/i;
const LEADING = /^(fix(e[sd]|ing)?|hot ?fix|bug ?fix|revert)\b/i;
// "fix" words that are not about a bug: compounds and this repository's fix-skew tool
const NOT_A_FIX = /\bfix(ed)?[- ](length|size|sized|point|width|rate|price|cost|window|order|seed|format)\b|\bfix-skew\b|\bprefix\b/gi;
const BUG_WORDS = /\b(bugs?|regressions?|crash(es|ed)?|hangs?|hanging|broken|broke|off-by-one)\b/i;
const RANK = { none: 0, low: 1, medium: 2, high: 3 };
// release commits move the Unreleased entries under a version, Fixed headings included
const RELEASE = /^(release\b|v?\d+\.\d+\.\d+\b|changelog and version\b|bump (the )?version\b)/i;

function titleSignal(title) {
  if (!title) return null;
  const c = CONVENTIONAL.exec(title);
  if (c) { const t = c[1].toLowerCase(); return FIX_TYPES.has(t) ? 'fix' : OTHER_TYPES.has(t) ? 'other' : null; }
  return LEADING.test(title) ? 'fix' : null;
}

// commit: { subject, files?, pr?: { title, branch }, changelogFixed?: boolean } → { bug, confidence, kind, evidence }
export function classify(commit) {
  const subject = String(commit.subject ?? '');
  const ev = [];
  const conv = CONVENTIONAL.exec(subject);
  let kind = 'other';
  if (conv) {
    const t = conv[1].toLowerCase();
    if (FIX_TYPES.has(t)) { kind = t === 'revert' ? 'revert' : 'fix'; ev.push({ signal: `conventional type ${t}:`, says: 'fix', strength: 'high' }); }
    else if (OTHER_TYPES.has(t)) { kind = t === 'feature' ? 'feat' : t === 'doc' ? 'docs' : t === 'tests' ? 'test' : t; ev.push({ signal: `conventional type ${t}:`, says: 'not a fix', strength: 'high' }); }
  }
  if (!conv || !OTHER_TYPES.has(conv[1].toLowerCase())) {
    const lead = LEADING.exec(subject);
    if (lead) { if (kind === 'other') kind = /^revert/i.test(lead[0]) ? 'revert' : 'fix'; ev.push({ signal: `starts with "${lead[0]}"`, says: 'fix', strength: 'high' }); }
  }
  if (RELEASE.test(subject)) { kind = 'release'; ev.push({ signal: 'a release commit', says: 'not a fix', strength: 'high' }); }
  // a commit that changes only Markdown changes no behaviour, whatever it says
  if (Array.isArray(commit.files) && commit.files.length && commit.files.every(f => /\.md$/i.test(f))) { if (kind === 'other') kind = 'docs'; ev.push({ signal: 'changes only docs', says: 'not a fix', strength: 'high' }); }
  // a commit that only writes docs records a fix made elsewhere; one that also changes code or config is the fix
  if (commit.changelogFixed) {
    const docsOnly = Array.isArray(commit.files) && commit.files.length > 0 && commit.files.every(f => /\.md$/i.test(f));
    ev.push({ signal: docsOnly ? 'adds a "Fixed" entry to CHANGELOG.md, and changes only docs' : 'adds a "Fixed" entry to CHANGELOG.md', says: 'fix', strength: docsOnly ? 'low' : 'high' });
  }
  const prSays = titleSignal(commit.pr?.title);
  if (prSays === 'fix') ev.push({ signal: `pull request titled "${commit.pr.title}"`, says: 'fix', strength: 'low' });
  const rest = subject.replace(NOT_A_FIX, ' ');
  if (!LEADING.test(subject) && !(conv && FIX_TYPES.has(conv[1].toLowerCase())) && FORGE_KEYWORD.test(rest)) ev.push({ signal: 'the word fix in the subject', says: 'fix', strength: 'medium' });
  if (FORGE_KEYWORD.test(subject) && !FORGE_KEYWORD.test(rest)) ev.push({ signal: `"${(subject.match(NOT_A_FIX) || [])[0]}" is not about a bug`, says: 'not a fix', strength: 'low' });
  const words = BUG_WORDS.exec(subject);
  if (words) ev.push({ signal: `bug word "${words[0]}"`, says: 'fix', strength: 'low' });
  if (/(^|\/)(fix|hotfix|bugfix)[/-]/i.test(commit.pr?.branch ?? '')) ev.push({ signal: `branch ${commit.pr.branch}`, says: 'fix', strength: 'low' });

  const best = says => ev.filter(e => e.says === says).reduce((m, e) => (RANK[e.strength] > RANK[m] ? e.strength : m), 'none');
  const pos = best('fix'), neg = best('not a fix');
  const bug = RANK[pos] >= RANK.medium && neg !== 'high';
  if (bug && kind === 'other') kind = 'fix';
  if (!bug && kind === 'fix') kind = 'other';
  const confidence = bug ? pos : neg === 'high' ? 'high' : pos === 'low' ? 'low' : 'medium';
  return { bug, confidence, kind, evidence: ev };
}

// ---- Kev, optional -------------------------------------------------------------------------------------------------
export const KEV_KINDS = {
  fix: 'corrects behaviour that was wrong: a bug fix, a regression fix, a revert of a change that broke something',
  feature: 'adds new behaviour or a new capability',
  refactor: 'changes structure without changing behaviour',
  docs: 'changes documentation, comments or text only',
  test: 'adds or changes tests only',
  build: 'changes CI, packaging, dependencies or release tooling',
  chore: 'routine upkeep: regenerated files, version bumps, data refreshes',
};
const INSTRUCTIONS = 'What kind of change is this commit? Judge what it does to the software, not the words it uses: "fixed-length" or a tool named fix-skew does not make a commit a bug fix.';

// the text Kev sees: subject, body, pull request and files (no file contents leave the machine)
export function kevState(c) {
  const files = (c.files ?? []).slice(0, 40);
  return [`Commit subject: ${c.subject}`, c.body ? `Commit message:\n${String(c.body).slice(0, 2000)}` : null,
    c.pr?.title ? `Pull request: ${c.pr.title}` : null,
    files.length ? `Files changed (${c.files.length}): ${files.join(', ')}${c.files.length > files.length ? ', …' : ''}` : null].filter(Boolean).join('\n');
}

// Kev's choice answer → { kind, pFix }. The README documents `choice` with `confidence` and `probabilities`; the shape
// of `probabilities` is read as an object keyed by option, or a list of [option, p] or { option|name|label, probability|p }.
export function readKevAnswer(body) {
  const a = Array.isArray(body?.answers) ? body.answers[0] : null;
  if (!a || typeof a !== 'object') throw new Error('Kev returned no answer');
  let probs = a.probabilities;
  if (Array.isArray(probs)) probs = Object.fromEntries(probs.map(p => (Array.isArray(p) ? p : [p.option ?? p.name ?? p.label, p.probability ?? p.p])));
  const kind = typeof a.choice === 'string' ? a.choice : null;
  const pFix = probs && Number.isFinite(Number(probs.fix)) ? Number(probs.fix) : kind ? (kind === 'fix' ? Number(a.confidence ?? 1) : 1 - Number(a.confidence ?? 1)) : null;
  if (!kind || pFix === null || !(pFix >= 0 && pFix <= 1)) throw new Error('Kev answer has no usable choice or probabilities');
  return { kind, pFix };
}

// Label commits with Kev: only those the cache does not already hold for this model. → Map sha → label
export async function labelWithKev(commits, { url, model = 'kev-latest', apiKey = process.env.KEV_API_KEY, cache = new Map(), fetchImpl = globalThis.fetch, concurrency = 4, timeoutMs = 60000, onError } = {}) {
  if (!url) throw new Error('no Kev server URL');
  const endpoint = `${String(url).replace(/\/+$/, '')}/v1/systemone`;
  const out = new Map(), todo = [];
  for (const c of commits) { const hit = cache.get(c.sha); if (hit && hit.model === model) out.set(c.sha, hit); else todo.push(c); }
  let i = 0, failed = 0;
  const work = async () => {
    while (i < todo.length) {
      const c = todo[i++];
      try {
        const res = await fetchImpl(endpoint, {
          method: 'POST', signal: AbortSignal.timeout(timeoutMs),
          headers: { 'content-type': 'application/json', ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({ model, state: kevState(c), questions: [{ type: 'choice', instructions: INSTRUCTIONS, criteria: KEV_KINDS }] }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const label = { sha: c.sha, model, ...readKevAnswer(await res.json()), at: new Date().toISOString() };
        out.set(c.sha, label);
        cache.set(c.sha, label);
      } catch (e) { failed++; onError?.(c, e); }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, work));
  return { labels: out, asked: todo.length, failed };
}

// the final call on one commit: a high rule signal is the author's own label and decides; then Kev; then the rules
export function decide(rules, kev) {
  if (!kev || rules.confidence === 'high') return { bug: rules.bug, by: 'rules' };
  return { bug: kev.pFix >= 0.5, by: 'kev' };
}

// JSONL cache: one label per line; the newest line for a sha wins
export function readLabels(text) {
  const m = new Map();
  for (const line of String(text).split('\n')) {
    if (!line.trim()) continue;
    try { const l = JSON.parse(line); if (l && typeof l.sha === 'string' && Number.isFinite(l.pFix)) m.set(l.sha, l); } catch { /* skip a torn line */ }
  }
  return m;
}
export const writeLabels = labels => [...labels.values()].sort((a, b) => a.sha.localeCompare(b.sha)).map(l => JSON.stringify(l)).join('\n') + '\n';
