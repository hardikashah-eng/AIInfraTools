// Prompt lint: catch prompt templates that will miss the prefix cache before they ship (in a PR, or in CI).
//
// A prompt cache reuses a prompt up to its first changed byte. A value that changes per request (a timestamp, a date,
// an id, the user's name, the user's question) anywhere but the end makes everything after it a miss on every call.
// The lint reads:
//   prompt templates   .txt .md .prompt .tmpl .j2 .jinja .jinja2 .hbs .mustache .liquid: the whole file is one template
//   request bodies     .json: an OpenAI or Anthropic request ({ messages, system?, tools? }), or a list of them
// and reports, with the position as a share of the prompt:
//   dynamic-value      a literal timestamp, date, time, UUID or request id (a value pasted in at build time)
//   dynamic-variable   a template variable that changes per call by its name (now, date, time, timestamp, uuid,
//                      request_id, session_id, user_*…), before the end
//   variable-early     any template variable followed by a lot of static text (--static-after, 1,024 tokens): move the
//                      static text above it so it can be cached
//   no-cache-breakpoint an Anthropic-style request over 1,024 tokens of prefix with no cache_control breakpoint
// Only file names, positions, kinds and variable names are reported: no prompt text.
import { DYNAMIC, segments } from './doctor.mjs';

export const EXT = /\.(txt|md|prompt|tmpl|tpl|j2|jinja2?|hbs|mustache|liquid|json)$/i;
const VARS = [
  /\{\{\{?\s*([A-Za-z_][\w.]*)[^}]*\}\}\}?/g,  // {{ name }} {{{name}}} (Jinja, Handlebars, Mustache, Liquid)
  /\$\{\s*([A-Za-z_][\w.]*)[^}]*\}/g,          // ${name} (JS template literals, shell)
  /<%=?\s*([A-Za-z_][\w.]*)[^%]*%>/g,          // <%= name %> (ERB, EJS)
  /\{%\s*(now|date)\b[^%]*%\}/g,               // {% now %} (Jinja time extensions)
  /(?<![{\w$])\{([A-Za-z_]\w*)\}(?!\})/g,      // {name} (Python str.format, LangChain prompts)
];
const DYN_NAME = /^(now|today|date|time|datetime|timestamp|ts|current_?(date|time|datetime|timestamp)|uuid|request_?id|req_?id|trace_?id|session_?id|run_?id|nonce|random|user(_?(name|id|email|query|input|question|message))?|query|question|input|message|locale|timezone|tz)$/i;
const tok = s => Math.ceil(s.length / 4);

export function lintTemplate(text, { file = 'template', staticAfter = 1024 } = {}) {
  const s = String(text), total = tok(s), issues = [];
  if (!s.trim()) return { file, tokens: 0, issues };
  const tail = Math.max(64, total * 0.1); // values in the last 10% (or 64 tokens) are where they belong
  const where = i => ({ at: s.length ? i / s.length : 0, after: tok(s.slice(i)) });
  const vars = [];
  for (const re of VARS) { re.lastIndex = 0; for (const m of s.matchAll(re)) vars.push({ name: m[1], i: m.index, len: m[0].length }); }
  vars.sort((a, b) => a.i - b.i);
  const seen = new Set();
  for (const v of vars) {
    if (seen.has(v.i)) continue; seen.add(v.i);
    const w = where(v.i + v.len), base = v.name.split('.').pop();
    if (DYN_NAME.test(base) && w.after > tail) issues.push({ issue: 'dynamic-variable', name: v.name, at: where(v.i).at, staticAfter: w.after });
    else if (w.after >= staticAfter) issues.push({ issue: 'variable-early', name: v.name, at: where(v.i).at, staticAfter: w.after });
  }
  // literals: the first kind to match a span claims it (a timestamp is not also reported as a date)
  const taken = [];
  for (const [kind, re] of DYNAMIC) {
    if (kind === 'number' || kind === 'time') continue; // version numbers, counts and clock times in examples are too common to flag alone
    re.lastIndex = 0;
    for (const m of s.matchAll(re)) {
      const a = m.index, b = a + m[0].length;
      if (vars.some(v => a >= v.i && a < v.i + v.len) || taken.some(([x, y]) => a < y && b > x)) continue;
      taken.push([a, b]);
      const w = where(b);
      if (w.after > tail) issues.push({ issue: 'dynamic-value', kind, at: where(a).at, staticAfter: w.after });
    }
  }
  const out = issues.sort((x, y) => x.at - y.at);
  return { file, tokens: total, issues: out };
}

export function lintRequest(req, { file = 'request.json', staticAfter = 1024 } = {}) {
  const segs = segments(req), prefix = segs.filter(x => x.kind !== 'message'), total = prefix.reduce((a, x) => a + x.tokens, 0), issues = [];
  let pos = 0;
  for (const x of prefix) {
    for (const k of x.dynamic) if (k !== 'number' && k !== 'time') issues.push({ issue: 'dynamic-value', kind: k, segment: x.kind, at: total ? pos / total : 0, staticAfter: total - pos });
    pos += x.tokens;
  }
  const sys = req.system != null ? (typeof req.system === 'string' ? req.system : JSON.stringify(req.system)) : (req.messages || []).filter(m => /^(system|developer)$/.test(m.role)).map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');
  if (sys) for (const i of lintTemplate(sys, { staticAfter }).issues) if (i.issue !== 'dynamic-value') issues.push({ ...i, segment: 'system' });
  const anthropic = req.system != null || (Array.isArray(req.messages) && req.messages.some(m => Array.isArray(m.content) && m.content.some(b => b && b.type === 'tool_result')));
  if (anthropic && total >= 1024 && !JSON.stringify(req).includes('"cache_control"')) issues.push({ issue: 'no-cache-breakpoint', tokens: total, at: 1 });
  return { file, tokens: total, issues };
}

export function lintFile(name, text, opt = {}) {
  if (/\.json$/i.test(name)) {
    let j; try { j = JSON.parse(text); } catch { return [{ file: name, tokens: 0, issues: [{ issue: 'unreadable', at: 0 }] }]; }
    const reqs = Array.isArray(j) ? j : [j];
    // #i is the entry's index in the file's list, counted before entries that are not requests are skipped, so it
    // points at the request it names
    return reqs.map((r, i) => ({ r: (r && typeof r === 'object' && r.request) || r, i })).filter(({ r }) => r && typeof r === 'object' && (r.messages || r.system || r.tools)).map(({ r, i }) => lintRequest(r, { ...opt, file: reqs.length > 1 ? `${name}#${i}` : name }));
  }
  return [lintTemplate(text, { ...opt, file: name })];
}

const FIX = {
  'dynamic-value': 'a literal that changes between builds or calls: move it to the end of the prompt (or the latest user message)',
  'dynamic-variable': 'a per-call value: move it to the end of the prompt (or the latest user message)',
  'variable-early': 'static text after a variable is re-prefilled on every call: move the static text above the variable',
  'no-cache-breakpoint': 'add a cache_control breakpoint after the static prefix (Anthropic caches only up to a breakpoint)',
  unreadable: 'not valid JSON',
};
export function lintReport(results) {
  const files = results.filter(r => r.issues.length);
  return { kind: 'harness-ledger.lint', files: results.length, withIssues: files.length, issues: files.reduce((a, r) => a + r.issues.length, 0),
    results: results.map(r => ({ ...r, issues: r.issues.map(i => ({ ...i, fix: FIX[i.issue] })) })) };
}
const pct = x => `${Math.round(100 * x)}%`;
const desc = i => (i.issue === 'dynamic-value' ? `${i.kind}` : i.name ? `{${i.name}}` : '') + (i.segment ? ` in ${i.segment === 'system' ? 'the system prompt' : i.segment}` : '');
export function lintText(R) {
  const L = [`Prompt lint: ${R.files} prompt${R.files === 1 ? '' : 's'}, ${R.issues} issue${R.issues === 1 ? '' : 's'} in ${R.withIssues}`];
  for (const r of R.results.filter(x => x.issues.length)) {
    L.push('', `${r.file} (${r.tokens.toLocaleString('en-US')} tokens)`);
    for (const i of r.issues) L.push(`  ${i.issue.padEnd(20)} ${desc(i).padEnd(28)} at ${pct(i.at).padStart(4)}${i.staticAfter ? `, ${i.staticAfter.toLocaleString('en-US')} tokens after it re-prefilled each call` : i.tokens ? `, ${i.tokens.toLocaleString('en-US')}-token prefix` : ''}`);
    L.push(`  → ${[...new Set(r.issues.map(i => i.fix))].join('\n  → ')}`);
  }
  return L.join('\n') + '\n';
}
export function lintMarkdown(R) {
  const L = ['## Prompt lint', '', R.issues ? `**${R.issues}** issue${R.issues === 1 ? '' : 's'} in ${R.withIssues} of ${R.files} prompt${R.files === 1 ? '' : 's'}: each makes the prefix cache miss from that point on every call.` : `${R.files} prompt${R.files === 1 ? '' : 's'}: no cache-breaking layout found.`];
  if (R.issues) {
    L.push('', '| File | Issue | What | Where | Re-prefilled per call |', '|---|---|---|---|---|');
    for (const r of R.results) for (const i of r.issues) L.push(`| \`${r.file}\` | ${i.issue} | ${desc(i) || '–'} | ${pct(i.at)} | ${i.staticAfter ? `${i.staticAfter.toLocaleString('en-US')} tokens` : i.tokens ? `${i.tokens.toLocaleString('en-US')} tokens (no breakpoint)` : '–'} |`);
    L.push('', ...[...new Set(R.results.flatMap(r => r.issues.map(i => `- **${i.issue}**: ${i.fix}`)))]);
  }
  return L.join('\n') + '\n';
}
