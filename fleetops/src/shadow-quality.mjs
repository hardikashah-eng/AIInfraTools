// The quality gate: replay real evaluation tasks on the baseline and the candidate endpoint and block the change when
// the candidate solves fewer of them. Latency checks say whether a change is faster; this says whether it still does
// the work (a quantized model, a capped tool output, a compacted context or a new model can all change answers).
//
// Tasks, one JSON object per line:
//   { "id": "t1", "prompt": "…" | "messages": [ … ], "check": { "type": "contains", "value": "Paris" }, "maxTokens": 256 }
// Checks (on the answer text):
//   contains / not-contains   a substring (case-insensitive unless "case": true)
//   regex                     a regular expression ("flags" optional)
//   exact                     the whole answer, trimmed
//   number                    the last number in the answer within "tol" (absolute, default 0) of "value"
//   json                      the answer (or its first {…} block) parses as JSON; with "value", every key in value matches
// Both arms answer every task at temperature 0. The comparison is paired: each task is solved by both, neither, or one
// of the two, and only the tasks where they disagree carry information. The verdict is a non-inferiority test on the
// difference in success rate: the candidate passes when the lower 95% bound of (candidate − baseline) is above
// −maxDrop. Nothing is sent without --live; only task ids, pass/fail and counts are kept (no prompts or answers).
export const DEFAULTS = { maxDrop: 0.02, minTasks: 20, maxTokens: 512, concurrency: 8, timeoutS: 300 };

export function loadTasks(text) {
  const tasks = [];
  String(text).split(/\r?\n/).forEach((l, i) => {
    const s = l.trim(); if (!s || s.startsWith('#')) return;
    let t; try { t = JSON.parse(s); } catch { throw new Error(`tasks line ${i + 1}: not JSON`); }
    if (!t.prompt && !Array.isArray(t.messages)) throw new Error(`tasks line ${i + 1}: needs "prompt" or "messages"`);
    if (!t.check || !CHECKS[t.check.type]) throw new Error(`tasks line ${i + 1}: "check.type" one of ${Object.keys(CHECKS).join(', ')}`);
    tasks.push({ id: String(t.id ?? `task-${i + 1}`), prompt: t.prompt, messages: t.messages, check: t.check, maxTokens: t.maxTokens });
  });
  const ids = new Set(); for (const t of tasks) { if (ids.has(t.id)) throw new Error(`tasks: duplicate id ${t.id}`); ids.add(t.id); }
  return tasks;
}

const lastNumber = s => { const m = String(s).replace(/,(?=\d{3}\b)/g, '').match(/-?\d+(?:\.\d+)?(?:e[-+]?\d+)?/gi); return m ? Number(m[m.length - 1]) : null; };
const jsonOf = s => { try { return JSON.parse(s); } catch { const m = String(s).match(/\{[\s\S]*\}/); if (!m) return undefined; try { return JSON.parse(m[0]); } catch { return undefined; } } };
const subset = (want, got) => (want && typeof want === 'object' ? got != null && typeof got === 'object' && Object.keys(want).every(k => subset(want[k], got[k])) : want === got);
export const CHECKS = {
  contains: (a, c) => (c.case ? a.includes(String(c.value)) : a.toLowerCase().includes(String(c.value).toLowerCase())),
  'not-contains': (a, c) => !CHECKS.contains(a, c),
  regex: (a, c) => new RegExp(c.value, c.flags || '').test(a),
  exact: (a, c) => a.trim() === String(c.value).trim(),
  number: (a, c) => { const x = lastNumber(a); return x != null && Math.abs(x - Number(c.value)) <= Number(c.tol || 0); },
  json: (a, c) => { const j = jsonOf(a); return j !== undefined && (c.value === undefined || subset(c.value, j)); },
};
export const check = (answer, chk) => CHECKS[chk.type](String(answer ?? ''), chk);

// one answer from an OpenAI-compatible endpoint (vLLM, SGLang, a gateway): chat completions, or plain completions
export async function ask(arm, task, { model, maxTokens = DEFAULTS.maxTokens, completions = false, fetchImpl = fetch, timeoutS = DEFAULTS.timeoutS } = {}) {
  const headers = { 'content-type': 'application/json' }; if (arm.apiKey) headers.authorization = `Bearer ${arm.apiKey}`;
  const base = { model: arm.model || model, max_tokens: task.maxTokens || maxTokens, temperature: 0, seed: 0 };
  const prompt = task.prompt ?? task.messages.map(m => `${m.role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`).join('\n');
  const body = completions ? { ...base, prompt } : { ...base, messages: task.messages || [{ role: 'user', content: task.prompt }] };
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), timeoutS * 1000);
  try {
    const res = await fetchImpl(arm.url.replace(/\/$/, '') + (completions ? '/v1/completions' : '/v1/chat/completions'), { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal });
    if (!res.ok) return { error: `HTTP ${res.status}` };
    const j = await res.json(), c = j.choices && j.choices[0];
    return { text: c ? (completions ? c.text : c.message && c.message.content) ?? '' : '' };
  } catch (e) { return { error: e.name === 'AbortError' ? 'timeout' : e.message }; } finally { clearTimeout(timer); }
}

// paired success rates. results: [{ id, baseline: bool, candidate: bool }]. The interval on the difference uses the
// discordant counts (lost: baseline solved it and the candidate didn't; gained: the reverse), with half a count added
// to each so that a run with no disagreements still has a width.
export function pairedQuality(results, { maxDrop = DEFAULTS.maxDrop, minTasks = DEFAULTS.minTasks } = {}) {
  const n = results.length, bp = results.filter(r => r.baseline).length, cp = results.filter(r => r.candidate).length;
  const lost = results.filter(r => r.baseline && !r.candidate).length, gained = results.filter(r => !r.baseline && r.candidate).length;
  const diff = n ? (cp - bp) / n : 0;
  const b = lost + 0.5, c = gained + 0.5, m = n + 1, d = (c - b) / m, se = Math.sqrt(Math.max(0, b + c - (c - b) ** 2 / m)) / m;
  const lo = d - 1.96 * se, hi = d + 1.96 * se;
  let verdict, why, more = 0;
  if (n < minTasks) { verdict = 'inconclusive'; why = `${n} tasks: at least ${minTasks} are needed to judge`; more = minTasks - n; }
  else if (lo > 0) { verdict = 'better'; why = `the candidate solves more tasks (+${(100 * diff).toFixed(1)} points)`; }
  else if (lo >= -maxDrop) { verdict = 'same'; why = `no drop past ${(100 * maxDrop).toFixed(1)} points (95% bound ${(100 * lo).toFixed(1)})`; }
  else if (hi < -maxDrop || (hi < 0 && diff <= -maxDrop)) { verdict = 'worse'; why = `the candidate solves fewer tasks (${(100 * diff).toFixed(1)} points; ${lost} lost, ${gained} gained)`; }
  else {
    verdict = 'inconclusive'; why = `the drop could be up to ${(100 * -lo).toFixed(1)} points: more tasks needed`;
    const margin = Math.max(0.002, d + maxDrop); more = Math.max(1, Math.ceil(n * ((1.96 * se) / margin) ** 2 - n));
  }
  return { n, baseline: { passed: bp, rate: n ? bp / n : 0 }, candidate: { passed: cp, rate: n ? cp / n : 0 }, lost, gained, diff, lo, hi, maxDrop, verdict, why, more };
}

async function pool(items, k, f) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: Math.min(k, items.length) }, async () => { while (i < items.length) { const j = i++; out[j] = await f(items[j], j); } })); return out; }

export async function runQuality(tasks, arms, { live = false, model, maxTokens, completions = false, concurrency = DEFAULTS.concurrency, maxDrop = DEFAULTS.maxDrop, minTasks = DEFAULTS.minTasks, fetchImpl = fetch, timeoutS } = {}) {
  if (arms.length !== 2) throw new Error('two endpoints: baseline and candidate');
  if (!live) return { dryRun: true, tasks: tasks.length, arms: arms.map(a => a.name), note: `${tasks.length} tasks × 2 endpoints at temperature 0 (${completions ? '/v1/completions' : '/v1/chat/completions'})` };
  const [A, B] = arms;
  const rows = await pool(tasks, concurrency, async t => {
    const [a, b] = await Promise.all([ask(A, t, { model, maxTokens, completions, fetchImpl, timeoutS }), ask(B, t, { model, maxTokens, completions, fetchImpl, timeoutS })]);
    return { id: t.id, baseline: !a.error && check(a.text, t.check), candidate: !b.error && check(b.text, t.check), errors: [a.error && 'baseline', b.error && 'candidate'].filter(Boolean) };
  });
  const q = pairedQuality(rows, { maxDrop, minTasks });
  const errs = k => rows.filter(r => r.errors.includes(k)).length;
  q.baseline.errors = errs('baseline'); q.candidate.errors = errs('candidate');
  return Object.assign({ kind: 'fleetops.shadow-quality', dryRun: false, t: Math.floor(Date.now() / 1000) }, q, {
    changed: rows.filter(r => r.baseline !== r.candidate).map(r => ({ id: r.id, baseline: r.baseline, candidate: r.candidate })) });
}

export function qualityText(q) {
  if (q.dryRun) return `dry run: ${q.note}. Add --live to send them.`;
  const L = [`quality: ${q.verdict.toUpperCase()}: ${q.why}`,
    `  ${q.n} tasks; baseline solved ${q.baseline.passed} (${(100 * q.baseline.rate).toFixed(1)}%), candidate ${q.candidate.passed} (${(100 * q.candidate.rate).toFixed(1)}%)`,
    `  difference ${(100 * q.diff).toFixed(1)} points (95% CI ${(100 * q.lo).toFixed(1)} to ${(100 * q.hi).toFixed(1)}); ${q.lost} lost, ${q.gained} gained; gate: no drop past ${(100 * q.maxDrop).toFixed(1)} points`];
  if (q.baseline.errors || q.candidate.errors) L.push(`  endpoint errors (counted as failures): baseline ${q.baseline.errors}, candidate ${q.candidate.errors}`);
  if (q.verdict === 'inconclusive' && q.more) L.push(`  about ${q.more} more tasks would settle it`);
  if (q.changed && q.changed.length) L.push(`  tasks that changed: ${q.changed.slice(0, 12).map(x => `${x.id} ${x.baseline ? 'lost' : 'gained'}`).join(', ')}${q.changed.length > 12 ? ` and ${q.changed.length - 12} more` : ''}`);
  return L.join('\n');
}
