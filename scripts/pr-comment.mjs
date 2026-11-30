#!/usr/bin/env node
// One comment per report on a pull request, updated in place on every push (found by a hidden marker), so a PR shows
// the current assessment, dry run or prompt lint instead of a new comment each time. Used by the GitHub Action
// (action.yml, comment: true).
//
//   node scripts/pr-comment.mjs --marker aiinfra:advise --file report.md
//   env: GITHUB_TOKEN, GITHUB_REPOSITORY (owner/repo), GITHUB_EVENT_PATH (the event, for the PR number),
//        GITHUB_API_URL (default https://api.github.com)
// Not a pull request event: prints why and exits 0.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const MAX = 65000;
export function prNumber(event) { return (event && ((event.pull_request && event.pull_request.number) || (event.issue && event.issue.pull_request && event.issue.number) || event.number)) || null; }

export async function upsertComment({ api = 'https://api.github.com', repo, token, pr, marker, body, fetchImpl = fetch }) {
  const tag = `<!-- ${marker} -->`, text = `${tag}\n${body.length > MAX ? body.slice(0, MAX) + '\n\n…(truncated)' : body}`;
  const h = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' };
  const base = api.replace(/\/$/, '');
  let found = null;
  for (let page = 1; page <= 10 && !found; page++) {
    const r = await fetchImpl(`${base}/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`, { headers: h });
    if (!r.ok) throw new Error(`listing comments: HTTP ${r.status}`);
    const list = await r.json(); found = list.find(c => typeof c.body === 'string' && c.body.startsWith(tag)) || null;
    if (list.length < 100) break;
  }
  const r = found
    ? await fetchImpl(`${base}/repos/${repo}/issues/comments/${found.id}`, { method: 'PATCH', headers: h, body: JSON.stringify({ body: text }) })
    : await fetchImpl(`${base}/repos/${repo}/issues/${pr}/comments`, { method: 'POST', headers: h, body: JSON.stringify({ body: text }) });
  if (!r.ok) throw new Error(`${found ? 'updating' : 'creating'} the comment: HTTP ${r.status}`);
  const j = await r.json();
  return { action: found ? 'updated' : 'created', id: j.id, url: j.html_url };
}

async function main(argv) {
  const arg = k => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
  const marker = arg('marker') || 'aiinfra', file = arg('file');
  if (!file) { process.stderr.write('pr-comment: --file REPORT.md [--marker KEY]\n'); return 2; }
  const event = process.env.GITHUB_EVENT_PATH && fs.existsSync(process.env.GITHUB_EVENT_PATH) ? JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : null;
  const pr = prNumber(event);
  if (!pr) { process.stdout.write('pr-comment: not a pull request event; no comment\n'); return 0; }
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY) { process.stderr.write('pr-comment: GITHUB_TOKEN and GITHUB_REPOSITORY are needed\n'); return 1; }
  const r = await upsertComment({ api: process.env.GITHUB_API_URL || undefined, repo: process.env.GITHUB_REPOSITORY, token: process.env.GITHUB_TOKEN, pr, marker, body: fs.readFileSync(file, 'utf8') });
  process.stdout.write(`pr-comment: ${r.action} ${r.url || r.id}\n`);
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { process.stderr.write(`pr-comment: ${e.message}\n`); process.exitCode = 1; });
}
