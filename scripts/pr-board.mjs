#!/usr/bin/env node
// The PR board: every pull request of the last N days in one place. It shows what is done, what is in progress or in
// review, each PR's plan, its lines (hand-written and generated), the CHANGELOG features it added, why it was made,
// its planning accuracy and its CI. It renders as Markdown (kept in one GitHub issue, rewritten in place), as a
// self-contained HTML dashboard (the Pages site's /board/) and as JSON.
//
//   node scripts/pr-board.mjs [--repo owner/name …] [--days 30] [--cache FILE] [--markdown FILE] [--html FILE]
//                             [--json FILE] [--issue] [--gh] [--now ISO]
//
// --repo is repeatable: one board across repositories (default: GITHUB_REPOSITORY, the board's home). A repository
// the token can't read is listed on the board as unread instead of failing the run. Reads GitHub's REST API with
// GITHUB_TOKEN (or, with --gh, through the gh CLI). Closed PRs don't change, so their
// details are kept in --cache and fetched once. --issue writes the Markdown to the open issue whose body starts with
// the board's marker in the first --repo, and creates it if there is none. Exit codes: 0 done, 1 an API error, 2 usage.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseYaml } from '../gpu-health/src/yaml.mjs';

export class UsageError extends Error {}
export const MARKER = '<!-- aiinfra:pr-board -->';
export const ISSUE_TITLE = '📋 PR board';
export const PLAN_MARKER = '<!-- forge:plan-accuracy -->';
export const PAGES_URL = 'https://hardikashah-eng.github.io/AIInfraTools/board/';
const ISSUE_MAX = 65000;

// where a PR came from, by its branch
export const SOURCES = [
  [/^diff\//, 'differentiators'], [/^roadmap\//, 'roadmap'], [/^daily\//, 'daily'], [/^nightly\//, 'nightly'],
  [/^catalog-refresh-/, 'catalog refresh'], [/^claude\//, 'Claude sessions'], [/^forge\//, 'forge'], [/^board\//, 'board'],
  [/^(fix|hotfix)[/-]/, 'fixes'], [/^dependabot\//, 'dependencies'],
];
export const sourceOf = branch => (SOURCES.find(([re]) => re.test(branch || '')) || [null, 'other'])[1];

// lines that a build writes, not a person: counted apart so the board doesn't credit a rebuilt bundle as work
export const GENERATED = [/(^|\/)dist\//, /^skills\/[^/]+\/(scripts|references)\//, /(^|\/)package-lock\.json$/, /\.min\.(js|css)$/, /^schemas\//];
export const isGenerated = f => GENERATED.some(re => re.test(f));
export const areaOf = f => (f.includes('/') ? f.slice(0, f.indexOf('/')) : 'repo');

// the CHANGELOG headings a PR adds: "+### New: `x`, what it does" → { kind: 'New', title }
export function featuresOf(patch) {
  const out = [];
  for (const l of String(patch || '').split('\n')) {
    const m = /^\+#{3}\s+([A-Za-z]+):\s*(.+?)\s*$/.exec(l);
    if (m) out.push({ kind: m[1][0].toUpperCase() + m[1].slice(1).toLowerCase(), title: m[2] });
  }
  return out;
}

const plain = s => String(s)
  .replace(/<!--[\s\S]*?-->/g, ' ').replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/<[^>]+>/g, ' ').replace(/\*\*|__/g, '').replace(/(^|\s)[*_]([^*_\n]+)[*_](?=\s|$|[.,;:])/g, '$1$2')
  .replace(/^\s*[-*+]\s+/gm, '').replace(/^\s*>\s?/gm, '').replace(/\s+/g, ' ').trim();
export const clip = (s, n) => (s.length <= n ? s : s.slice(0, s.lastIndexOf(' ', n - 1) > n * 0.6 ? s.lastIndexOf(' ', n - 1) : n - 1).replace(/[\s,;:.]+$/, '') + '…');

// why the PR was made: the first section headed Why, Industry signal, Summary, Motivation, Problem or Context, else
// the body's first paragraph
export function whyOf(body, max = 240) {
  const b = String(body || '').replace(/\r/g, '');
  const lines = b.split('\n');
  const start = lines.findIndex(l => /^#{1,4}\s*(why|industry signal|summary|motivation|problem|context|background)\b/i.test(l.trim()));
  let text;
  if (start >= 0) {
    const end = lines.findIndex((l, i) => i > start && /^#{1,4}\s/.test(l.trim()));
    text = lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
  } else text = b.split(/\n\s*\n/).find(p => p.trim() && !/^#{1,6}\s/.test(p.trim()) && !/^<!--/.test(p.trim())) || '';
  return clip(plain(text), max);
}

export const parsePlanAccuracy = body => {
  const m = /Planning accuracy · (\d+)\/100 \((\w+)\)/.exec(String(body || ''));
  return m ? { score: Number(m[1]), grade: m[2], late: /added after the first code commit/.test(body) } : null;
};

export function readPlanFile(text) {
  try {
    const y = parseYaml(text);
    if (!y || typeof y !== 'object' || Array.isArray(y)) return null;
    const n = v => (typeof v === 'number' ? v : /^\d+$/.test(String(v ?? '')) ? Number(v) : null);
    return { summary: typeof y.summary === 'string' ? y.summary : null, areas: Array.isArray(y.areas) ? y.areas.length : 0,
      files: y.size ? n(y.size.files) : null, lines: y.size ? n(y.size.lines) : null };
  } catch { return null; }
}

export const planPath = branch => `.forge/plans/${String(branch).replace(/\//g, '-')}.yaml`;

// check runs → pass | fail | pending | none
export function ciOf(runs) {
  const r = (runs || []).filter(x => x.conclusion !== 'skipped' && x.conclusion !== 'neutral');
  if (!r.length) return 'none';
  if (r.some(x => ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(x.conclusion))) return 'fail';
  if (r.some(x => x.status !== 'completed')) return 'pending';
  return 'pass';
}

// ---- GitHub ----------------------------------------------------------------------------------------------------------

export function restApi({ token, base = 'https://api.github.com', fetchImpl = fetch }) {
  const h = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', ...(token ? { authorization: `Bearer ${token}` } : {}) };
  return async (p, { method = 'GET', body } = {}) => {
    const r = await fetchImpl(`${base.replace(/\/$/, '')}/${p.replace(/^\//, '')}`, { method, headers: { ...h, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${method} ${p}: HTTP ${r.status}`);
    return r.status === 204 ? null : r.json();
  };
}

export function ghApi() {
  return async (p, { method = 'GET', body } = {}) => {
    const args = ['api', '-X', method, p];
    if (body) args.push('--input', '-');
    try { return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', input: body ? JSON.stringify(body) : undefined, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] }) || 'null'); }
    catch (e) { if (/HTTP 404/.test(String(e.stderr))) return null; throw new Error(`gh api ${p}: ${String(e.stderr || e.message).trim().split('\n')[0]}`); }
  };
}

// the PRs opened, or closed, in the window, with everything the board shows. cache: { [number]: detail } of closed PRs
export async function collect({ api, repo, since, cache = {}, log = () => {} }) {
  const list = [];
  for (let page = 1; page <= 50; page++) {
    const batch = await api(`repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`) || [];
    list.push(...batch);
    if (batch.length < 100 || batch[batch.length - 1].updated_at < since) break;
  }
  const keep = list.filter(p => p.state === 'open' || (p.closed_at && p.closed_at >= since));
  const out = [];
  let fetched = 0;
  for (const p of keep) {
    const key = `${repo}#${p.number}`;
    const cached = p.state === 'closed' && cache[key] && cache[key].closed === p.closed_at ? cache[key] : null;
    if (cached) { out.push(cached); continue; }
    fetched++;
    const files = [];
    for (let page = 1; page <= 30; page++) {
      const b = await api(`repos/${repo}/pulls/${p.number}/files?per_page=100&page=${page}`) || [];
      files.push(...b);
      if (b.length < 100) break;
    }
    const d = { repo, ...summarize(p, files) };
    if (p.created_at >= '2026-12-29') { // planning accuracy started then: older PRs have no comment to look for
      const comments = await api(`repos/${repo}/issues/${p.number}/comments?per_page=100`) || [];
      const c = comments.find(x => typeof x.body === 'string' && x.body.startsWith(PLAN_MARKER));
      d.planAccuracy = c ? parsePlanAccuracy(c.body) : null;
    }
    if (p.state === 'open') {
      const runs = await api(`repos/${repo}/commits/${p.head.sha}/check-runs?per_page=100`);
      d.ci = ciOf(runs && runs.check_runs);
      const f = p.head.repo && p.head.repo.full_name === repo ? await api(`repos/${repo}/contents/${planPath(p.head.ref)}?ref=${encodeURIComponent(p.head.ref)}`) : null;
      d.plan = f && f.content ? readPlanFile(Buffer.from(f.content, 'base64').toString('utf8')) : null;
    } else cache[key] = d;
    out.push(d);
  }
  log(`pr-board: ${repo}: ${keep.length} PRs in the window, ${fetched} fetched, ${keep.length - fetched} from the cache`);
  return out;
}

// one PR's board row from the pulls API object and its files
export function summarize(p, files) {
  const state = p.state === 'open' ? (p.draft ? 'draft' : 'review') : p.merged_at ? 'merged' : 'declined';
  let add = 0, del = 0, handAdd = 0, handDel = 0;
  const areas = {};
  let features = [];
  for (const f of files) {
    add += f.additions || 0; del += f.deletions || 0;
    if (f.filename === 'CHANGELOG.md') features = featuresOf(f.patch);
    if (isGenerated(f.filename)) continue;
    handAdd += f.additions || 0; handDel += f.deletions || 0;
    const a = areaOf(f.filename);
    areas[a] = (areas[a] || 0) + (f.additions || 0) + (f.deletions || 0);
  }
  const area = Object.entries(areas).filter(([a]) => a !== 'repo' || Object.keys(areas).length === 1).sort((x, y) => y[1] - x[1])[0];
  return { number: p.number, title: p.title, url: p.html_url, author: p.user && p.user.login, branch: p.head && p.head.ref,
    source: sourceOf(p.head && p.head.ref), state, created: p.created_at, closed: p.closed_at || null, merged: p.merged_at || null,
    files: files.length, additions: add, deletions: del, handAdditions: handAdd, handDeletions: handDel,
    area: area ? area[0] : null, areas, features, why: whyOf(p.body), ci: null, plan: null, planAccuracy: null };
}

// ---- the board -------------------------------------------------------------------------------------------------------

const weekOf = iso => { const d = new Date(iso); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.toISOString().slice(0, 10); };
const kinds = fs_ => fs_.reduce((m, f) => ((m[f.kind] = (m[f.kind] || 0) + 1), m), {});

export function board(prs, { days, now, repos, unread = [] }) {
  const by = s => prs.filter(p => p.state === s);
  const merged = by('merged').sort((a, b) => b.merged.localeCompare(a.merged));
  const sum = (xs, k) => xs.reduce((s, p) => s + (p[k] || 0), 0);
  const feat = kinds(merged.flatMap(p => p.features));
  const group = (xs, key) => {
    const m = new Map();
    for (const p of xs) { const k = key(p) || '—'; if (!m.has(k)) m.set(k, []); m.get(k).push(p); }
    return [...m].map(([k, ps]) => ({ key: k, prs: ps.length, handAdditions: sum(ps, 'handAdditions'), handDeletions: sum(ps, 'handDeletions'),
      additions: sum(ps, 'additions'), deletions: sum(ps, 'deletions'), features: kinds(ps.flatMap(p => p.features)) }));
  };
  const scored = prs.filter(p => p.planAccuracy);
  return {
    repos, unread, days, generated: now, since: new Date(Date.parse(now) - days * 86400000).toISOString(),
    totals: { merged: merged.length, declined: by('declined').length, draft: by('draft').length, review: by('review').length,
      additions: sum(merged, 'additions'), deletions: sum(merged, 'deletions'), handAdditions: sum(merged, 'handAdditions'), handDeletions: sum(merged, 'handDeletions'),
      features: feat, failingCi: prs.filter(p => p.ci === 'fail').length,
      planAccuracy: scored.length ? { mean: Math.round(scored.reduce((s, p) => s + p.planAccuracy.score, 0) / scored.length), prs: scored.length } : null },
    open: [...by('draft'), ...by('review')].sort((a, b) => b.created.localeCompare(a.created)),
    merged, declined: by('declined').sort((a, b) => b.closed.localeCompare(a.closed)),
    weeks: group(merged, p => weekOf(p.merged)).sort((a, b) => b.key.localeCompare(a.key)),
    sources: group(merged, p => p.source).sort((a, b) => b.prs - a.prs),
    areas: group(merged, p => p.area).sort((a, b) => b.handAdditions - a.handAdditions),
    byRepo: group(merged, p => p.repo).sort((a, b) => b.prs - a.prs),
  };
}

// ---- Markdown (the issue) --------------------------------------------------------------------------------------------

const n = x => Number(x || 0).toLocaleString('en-US');
const cell = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const featText = f => Object.entries(f).map(([k, v]) => `${v} ${k.toLowerCase()}`).join(' · ') || '—';
const CI = { pass: '✅', fail: '❌', pending: '⏳', none: '—' };
const STATE = { draft: '🚧 in progress', review: '👀 in review' };
const prLink = (p, multi) => `[${multi ? p.repo.split('/')[1] : ''}#${p.number}](${p.url}) ${cell(clip(p.title, 90))}`;
const lines = p => `+${n(p.handAdditions)}/−${n(p.handDeletions)}${p.additions !== p.handAdditions || p.deletions !== p.handDeletions ? ` <sub>(+${n(p.additions - p.handAdditions)} gen)</sub>` : ''}`;
const acc = a => (a ? `${a.score} ${a.grade}${a.late ? ' ⚠️late' : ''}` : '—');

// an issue holds 65,536 characters: the first of these that fits is used. [full weeks, reason length, rows per
// week]: shorter reasons first, then fewer rows per week (newest kept), then fewer full weeks
export const FITS = [[2, 160, 1e9], [2, 80, 1e9], [2, 80, 120], [2, 60, 80], [2, 60, 50], [1, 60, 50], [1, 40, 30], [0, 160, 0]];

export function markdown(b, opts) {
  if (opts) return render(b, opts);
  for (const [fullWeeks, whyLen, perWeek] of FITS) { const md = render(b, { fullWeeks, whyLen, perWeek }); if (md.length <= ISSUE_MAX) return md; }
  const md = render(b, { fullWeeks: 0, whyLen: 40, perWeek: 0 });
  return md.length <= ISSUE_MAX ? md : md.slice(0, ISSUE_MAX - 40) + '\n\n…(cut to fit an issue)\n';
}

function render(b, { fullWeeks = 2, whyLen = 160, perWeek = 1e9 }) {
  const t = b.totals, L = [], multi = b.repos.length > 1;
  L.push(MARKER, `# ${ISSUE_TITLE}`, '');
  if (multi) L.push(`**Repositories:** ${b.repos.map(r => `[${r}](https://github.com/${r}/pulls)`).join(' · ')}  `);
  for (const u of b.unread) L.push(`⚠️ Not read: ${u.repo} (${cell(u.error)}): the token used can't read it.  `);
  L.push(`_Last ${b.days} days, updated ${b.generated.slice(0, 16).replace('T', ' ')} UTC by [pr-board.yml](../blob/main/.github/workflows/pr-board.yml). Dashboard with filters and charts: ${PAGES_URL}_`, '');
  L.push(`**Done:** ${n(t.merged)} merged · ${n(t.declined)} declined  `);
  L.push(`**Open:** ${n(t.draft)} in progress · ${n(t.review)} in review${t.failingCi ? ` · ❌ ${t.failingCi} failing CI` : ''}  `);
  L.push(`**Lines merged:** +${n(t.handAdditions)} / −${n(t.handDeletions)} hand-written (+${n(t.additions - t.handAdditions)} / −${n(t.deletions - t.handDeletions)} generated: dist, skills, schemas)  `);
  L.push(`**CHANGELOG entries merged:** ${featText(t.features)}${t.planAccuracy ? `  \n**Planning accuracy:** mean ${t.planAccuracy.mean}/100 over ${t.planAccuracy.prs} PR${t.planAccuracy.prs === 1 ? '' : 's'}` : ''}`, '');

  L.push('## 🚧 What is coming: open PRs', '');
  if (!b.open.length) L.push('Nothing open.', '');
  else {
    L.push('| PR | State | Source | Plan | Now | CI | Why |', '|---|---|---|---|---|---|---|');
    for (const p of b.open) {
      const plan = p.plan ? `${p.plan.files ?? '?'} files, ${p.plan.lines ?? '?'} lines${p.plan.summary ? `: ${cell(clip(p.plan.summary, 80))}` : ''}` : '—';
      L.push(`| ${prLink(p, multi)} | ${STATE[p.state]} | ${p.source} | ${plan} | ${p.files} files, ${lines(p)} | ${CI[p.ci] || '—'} | ${cell(clip(p.why, whyLen))} |`);
    }
    L.push('');
  }

  L.push('## ✅ Done, by week', '');
  b.weeks.forEach((w, i) => {
    L.push(`### Week of ${w.key}: ${w.prs} merged, +${n(w.handAdditions)} / −${n(w.handDeletions)} hand-written lines, ${featText(w.features)}`, '');
    if (i >= fullWeeks) { L.push(`<sub>One line per PR in the [dashboard](${PAGES_URL}).</sub>`, ''); return; }
    L.push('| PR | Merged | Source | Area | Lines | Features | Planning | Why |', '|---|---|---|---|---|---|---|---|');
    const rows = b.merged.filter(p => weekOf(p.merged) === w.key);
    for (const p of rows.slice(0, perWeek)) {
      const f = p.features.length ? p.features.map(x => x.kind).join(', ') : '—';
      L.push(`| ${prLink(p, multi)} | ${p.merged.slice(5, 10)} | ${p.source} | ${p.area || '—'} | ${lines(p)} | ${f} | ${acc(p.planAccuracy)} | ${cell(clip(p.why, whyLen))} |`);
    }
    if (rows.length > perWeek) L.push('', `<sub>…and ${rows.length - perWeek} more this week in the [dashboard](${PAGES_URL}).</sub>`);
    L.push('');
  });

  if (b.declined.length) {
    L.push('## 🚫 Declined (closed without merging)', '', '| PR | Closed | Source | Why it was proposed |', '|---|---|---|---|');
    for (const p of b.declined) L.push(`| ${prLink(p, multi)} | ${p.closed.slice(5, 10)} | ${p.source} | ${cell(clip(p.why, whyLen))} |`);
    L.push('');
  }
  const table = (title, head, rows) => { L.push(`## ${title}`, '', head, '|---|---|---|---|', ...rows, ''); };
  if (multi) table('By repository', '| Repository | Merged | Hand-written lines | CHANGELOG entries |', b.byRepo.map(s => `| ${s.key} | ${s.prs} | +${n(s.handAdditions)} / −${n(s.handDeletions)} | ${featText(s.features)} |`));
  table('By source', '| Source | Merged | Hand-written lines | CHANGELOG entries |', b.sources.map(s => `| ${s.key} | ${s.prs} | +${n(s.handAdditions)} / −${n(s.handDeletions)} | ${featText(s.features)} |`));
  table('By area (the top-level folder with most of the PR\'s lines)', '| Area | Merged | Hand-written lines | CHANGELOG entries |', b.areas.map(s => `| ${s.key} | ${s.prs} | +${n(s.handAdditions)} / −${n(s.handDeletions)} | ${featText(s.features)} |`));
  return L.join('\n') + '\n';
}

// ---- HTML (the dashboard) --------------------------------------------------------------------------------------------

export function html(b) {
  const data = JSON.stringify(b).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>PR board · ${b.repos.join(', ').replace(/[<>&"]/g, '')}</title>
<style>
:root{--bg:#0f1115;--panel:#171a21;--line:#262b36;--fg:#e6e8ee;--mute:#9aa3b2;--add:#3fb950;--del:#f85149;--gen:#6e7681;--acc:#58a6ff;--warn:#d29922}
@media (prefers-color-scheme:light){:root{--bg:#f6f8fa;--panel:#fff;--line:#d8dee4;--fg:#1f2328;--mute:#59636e;--gen:#afb8c1}}
*{box-sizing:border-box}body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;background:var(--bg);color:var(--fg)}
header{padding:20px 24px 8px}h1{font-size:20px;margin:0 0 4px}.mute{color:var(--mute)}a{color:var(--acc);text-decoration:none}a:hover{text-decoration:underline}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;padding:8px 24px}
.kpi{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px 12px}.kpi b{display:block;font-size:22px}
.bar{display:flex;gap:8px;flex-wrap:wrap;padding:8px 24px}input,select{background:var(--panel);color:var(--fg);border:1px solid var(--line);border-radius:6px;padding:6px 8px;font:inherit}
.cols{display:grid;grid-template-columns:repeat(4,minmax(240px,1fr));gap:12px;padding:8px 24px;align-items:start}@media (max-width:900px){.cols{grid-template-columns:1fr}}
.col{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:8px}.col h2{font-size:14px;margin:4px 4px 8px}
.card{border:1px solid var(--line);border-radius:6px;padding:8px;margin:6px 0}.card .t{font-weight:600}.card .w{color:var(--mute);margin-top:4px}
.tag{display:inline-block;font-size:11px;border:1px solid var(--line);border-radius:10px;padding:0 6px;margin:4px 4px 0 0;color:var(--mute)}
.add{color:var(--add)}.del{color:var(--del)}.gen{color:var(--gen)}
section{padding:8px 24px}table{border-collapse:collapse;width:100%;background:var(--panel);border:1px solid var(--line);border-radius:8px}
th,td{text-align:left;padding:6px 8px;border-top:1px solid var(--line);vertical-align:top}th{color:var(--mute);font-weight:600;border-top:0}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media (max-width:900px){.grid2{grid-template-columns:1fr}}
svg text{fill:var(--mute);font-size:11px}
</style></head><body>
<header><h1>PR board</h1><div class="mute" id="sub"></div></header>
<div class="kpis" id="kpis"></div>
<section><h2 style="font-size:15px">Lines merged per week</h2><div id="chart"></div><div class="mute">Hand-written <span class="add">added</span> and <span class="del">deleted</span>; <span class="gen">generated</span> (dist, skills, schemas) stacked on top.</div></section>
<div class="bar"><input id="q" placeholder="Search title, why, feature…" size="30"><select id="repo"><option value="">All repositories</option></select><select id="src"><option value="">All sources</option></select><select id="area"><option value="">All areas</option></select></div>
<div class="cols" id="cols"></div>
<section class="grid2"><div><h2 style="font-size:15px">By source</h2><table id="bysrc"></table></div><div><h2 style="font-size:15px">By area</h2><table id="byarea"></table></div></section>
<script>
const B=${data};
const E=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const N=x=>Number(x||0).toLocaleString('en-US');
const FT=f=>Object.entries(f||{}).map(([k,v])=>v+' '+k.toLowerCase()).join(' · ')||'—';
const CI={pass:'✅ CI',fail:'❌ CI',pending:'⏳ CI',none:''};
const t=B.totals;
document.getElementById('sub').innerHTML='Last '+B.days+' days of '+B.repos.map(r=>'<a href="https://github.com/'+E(r)+'/pulls">'+E(r)+'</a>').join(', ')+', updated '+E(B.generated.slice(0,16).replace('T',' '))+' UTC'+B.unread.map(u=>'<br>⚠️ Not read: '+E(u.repo)+' ('+E(u.error)+')').join('');
const k=(v,l)=>'<div class="kpi"><b>'+v+'</b><span class="mute">'+l+'</span></div>';
document.getElementById('kpis').innerHTML=k(N(t.merged),'merged')+k(N(t.draft)+' · '+N(t.review),'in progress · in review')+k('<span class="add">+'+N(t.handAdditions)+'</span> <span class="del">−'+N(t.handDeletions)+'</span>','hand-written lines merged')+k(N((t.features||{}).New||0),'new features (CHANGELOG)')+k(N((t.features||{}).Fixed||0),'fixes (CHANGELOG)')+k(t.planAccuracy?t.planAccuracy.mean+'/100':'—','planning accuracy'+(t.planAccuracy?' ('+t.planAccuracy.prs+' PRs)':''))+(t.failingCi?k('❌ '+t.failingCi,'open PRs failing CI'):'');
// chart: one stacked bar per week, oldest left
(function(){const w=[...B.weeks].reverse();if(!w.length)return;const H=160,bw=Math.max(18,Math.min(48,Math.floor(900/w.length)-8)),max=Math.max(...w.map(x=>x.handAdditions+x.handDeletions+(x.additions-x.handAdditions)+(x.deletions-x.handDeletions)),1);
let s='<svg width="'+(w.length*(bw+8)+40)+'" height="'+(H+30)+'" role="img" aria-label="lines per week">';
w.forEach((x,i)=>{const X=30+i*(bw+8);let y=H;const seg=(v,c)=>{const h=v/max*H;y-=h;s+='<rect x="'+X+'" y="'+y+'" width="'+bw+'" height="'+h+'" fill="var('+c+')"><title>'+E(x.key)+': '+N(v)+'</title></rect>'};
seg(x.handAdditions,'--add');seg(x.handDeletions,'--del');seg(x.additions-x.handAdditions+x.deletions-x.handDeletions,'--gen');
s+='<text x="'+(X+bw/2)+'" y="'+(H+14)+'" text-anchor="middle">'+E(x.key.slice(5))+'</text><text x="'+(X+bw/2)+'" y="'+(H+26)+'" text-anchor="middle">'+x.prs+' PRs</text>'});
document.getElementById('chart').innerHTML=s+'</svg>'})();
const all=[...B.open,...B.merged,...B.declined];
const opts=(id,vals)=>{const el=document.getElementById(id);[...new Set(vals)].filter(Boolean).sort().forEach(v=>{const o=document.createElement('option');o.value=v;o.textContent=v;el.appendChild(o)})};
opts('repo',all.map(p=>p.repo));opts('src',all.map(p=>p.source));opts('area',all.map(p=>p.area));
const multi=B.repos.length>1;
const card=p=>{const pl=p.plan?'<div class="tag">plan: '+E(p.plan.files??'?')+' files, '+E(p.plan.lines??'?')+' lines</div>':'';
const pa=p.planAccuracy?'<span class="tag">planning '+p.planAccuracy.score+' '+E(p.planAccuracy.grade)+(p.planAccuracy.late?' (late)':'')+'</span>':'';
const ft=(p.features||[]).map(f=>'<span class="tag">'+E(f.kind)+': '+E(f.title.replace(/[\`*]/g,'').slice(0,70))+'</span>').join('');
const gen=p.additions-p.handAdditions+p.deletions-p.handDeletions;
return '<div class="card"><div class="t"><a href="'+E(p.url)+'">'+(multi?E(p.repo.split('/')[1]):'')+'#'+p.number+'</a> '+E(p.title)+'</div>'+
'<div><span class="add">+'+N(p.handAdditions)+'</span> <span class="del">−'+N(p.handDeletions)+'</span>'+(gen?' <span class="gen">(+'+N(gen)+' gen)</span>':'')+' · '+p.files+' files · '+E(p.source)+(p.area?' · '+E(p.area):'')+(p.ci&&CI[p.ci]?' · '+CI[p.ci]:'')+'</div>'+
pl+pa+ft+(p.plan&&p.plan.summary?'<div class="w"><b>Plan:</b> '+E(p.plan.summary)+'</div>':'')+(p.why?'<div class="w">'+E(p.why)+'</div>':'')+
'<div class="mute" style="font-size:12px;margin-top:4px">'+E((p.merged||p.closed||p.created).slice(0,10))+'</div></div>'};
let showAll=false;
function render(){const q=document.getElementById('q').value.toLowerCase(),s=document.getElementById('src').value,a=document.getElementById('area').value,rp=document.getElementById('repo').value;
const ok=p=>(!rp||p.repo===rp)&&(!s||p.source===s)&&(!a||p.area===a)&&(!q||(p.title+' '+p.why+' '+(p.features||[]).map(f=>f.title).join(' ')).toLowerCase().includes(q));
const col=(title,ps,cap)=>{const f=ps.filter(ok),shown=cap&&!showAll&&f.length>cap?f.slice(0,cap):f;return '<div class="col"><h2>'+title+' <span class="mute">'+f.length+'</span></h2>'+shown.map(card).join('')+(shown.length<f.length?'<button id="more" style="width:100%;padding:8px;background:var(--panel);color:var(--acc);border:1px solid var(--line);border-radius:6px;cursor:pointer">Show all '+f.length+'</button>':'')+'</div>'};
document.getElementById('cols').innerHTML=col('🚧 In progress',B.open.filter(p=>p.state==='draft'))+col('👀 In review',B.open.filter(p=>p.state==='review'))+col('✅ Done',B.merged,40)+col('🚫 Declined',B.declined,40);const m=document.getElementById('more');if(m)m.onclick=()=>{showAll=true;render()}}
['q','repo','src','area'].forEach(id=>document.getElementById(id).addEventListener('input',render));render();
const tbl=(id,rows)=>{document.getElementById(id).innerHTML='<tr><th></th><th>Merged</th><th>Hand-written lines</th><th>CHANGELOG</th></tr>'+rows.map(r=>'<tr><td>'+E(r.key)+'</td><td>'+r.prs+'</td><td><span class="add">+'+N(r.handAdditions)+'</span> <span class="del">−'+N(r.handDeletions)+'</span></td><td>'+E(FT(r.features))+'</td></tr>').join('')};
tbl('bysrc',B.sources);tbl('byarea',B.areas);
</script></body></html>
`;
}

// ---- the issue ----------------------------------------------------------------------------------------------------

export async function upsertIssue({ api, repo, body }) {
  let found = null;
  for (let page = 1; page <= 10 && !found; page++) {
    const list = await api(`repos/${repo}/issues?state=open&per_page=100&page=${page}`) || [];
    found = list.find(i => !i.pull_request && typeof i.body === 'string' && i.body.startsWith(MARKER)) || null;
    if (list.length < 100) break;
  }
  const r = found
    ? await api(`repos/${repo}/issues/${found.number}`, { method: 'PATCH', body: { body } })
    : await api(`repos/${repo}/issues`, { method: 'POST', body: { title: ISSUE_TITLE, body } });
  return { action: found ? 'updated' : 'created', number: r && r.number, url: r && r.html_url };
}

// ---- CLI ----------------------------------------------------------------------------------------------------------------

export async function main(argv, { env = process.env, log = s => process.stderr.write(s + '\n'), api: injected } = {}) {
  const o = { days: '30' }, repos = [];
  const flags = new Set();
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--issue' || k === '--gh') { flags.add(k); continue; }
    if (k === '--repo') { const v = argv[++i]; if (v == null || v.startsWith('--')) throw new UsageError('--repo needs a value'); repos.push(...v.split(',').map(x => x.trim()).filter(Boolean)); continue; }
    if (!['--days', '--cache', '--markdown', '--html', '--json', '--now'].includes(k)) throw new UsageError(`unknown option ${k}`);
    const v = argv[++i];
    if (v == null || v.startsWith('--')) throw new UsageError(`${k} needs a value`);
    o[k.slice(2)] = v;
  }
  if (!repos.length) repos.push(env.GITHUB_REPOSITORY || 'hardikashah-eng/AIInfraTools');
  for (const r of repos) if (!/^[\w.-]+\/[\w.-]+$/.test(r)) throw new UsageError(`--repo ${r}: expected owner/name`);
  const uniq = [...new Set(repos)];
  const days = Number(o.days);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new UsageError('--days takes a whole number from 1 to 365');
  const now = o.now || new Date().toISOString();
  if (Number.isNaN(Date.parse(now))) throw new UsageError('--now takes an ISO time');
  if (!flags.has('--issue') && !o.markdown && !o.html && !o.json) throw new UsageError('nothing to write: give --markdown, --html, --json or --issue');
  const api = injected || (flags.has('--gh') ? ghApi() : env.GITHUB_TOKEN ? restApi({ token: env.GITHUB_TOKEN, base: env.GITHUB_API_URL || undefined }) : null);
  if (!api) throw new UsageError('GITHUB_TOKEN is needed (or --gh to use the gh CLI)');
  let cache = {};
  if (o.cache && fs.existsSync(o.cache)) { try { cache = JSON.parse(fs.readFileSync(o.cache, 'utf8')).prs || {}; } catch { cache = {}; } }
  const since = new Date(Date.parse(now) - days * 86400000).toISOString();
  const prs = [], unread = [];
  for (const repo of uniq) {
    try { prs.push(...await collect({ api, repo, since, cache, log })); }
    catch (e) { if (repo === uniq[0]) throw e; unread.push({ repo, error: e.message.replace(/^.*?: /, '') }); log(`pr-board: ${repo} not read: ${e.message}`); }
  }
  // the cache keeps closed PRs from the window only, so it doesn't grow without end
  if (o.cache) fs.writeFileSync(o.cache, JSON.stringify({ version: 1, prs: Object.fromEntries(Object.entries(cache).filter(([, d]) => d.closed && d.closed >= since)) }));
  const b = board(prs, { days, now, repos: uniq.filter(r => !unread.some(u => u.repo === r)), unread });
  const write = (f, s) => { fs.mkdirSync(path.dirname(path.resolve(f)), { recursive: true }); fs.writeFileSync(f, s); };
  const md = markdown(b);
  if (o.markdown) write(o.markdown, md);
  if (o.html) write(o.html, html(b));
  if (o.json) write(o.json, JSON.stringify(b, null, 2) + '\n');
  if (flags.has('--issue')) { const r = await upsertIssue({ api, repo: uniq[0], body: md }); log(`pr-board: ${r.action} issue #${r.number} ${r.url || ''}`); }
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(c => { process.exitCode = c; },
    e => { process.stderr.write(`pr-board: ${e.message}\n`); process.exitCode = e instanceof UsageError ? 2 : 1; });
}
