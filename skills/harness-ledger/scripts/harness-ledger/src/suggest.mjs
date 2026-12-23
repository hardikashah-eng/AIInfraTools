// Suggestions: the optimizer's and the doctor's findings turned into a short list of things to change, each raised
// once, where people already look, and remembered (accepted, dismissed, snoozed) so the same advice doesn't come back.
//
//   suggestions(r, A)       r: ledger(calls) (for the sessions each suggestion is about), A: assess(r, …)
//   triage(list, state)     which are new (or grew since they were last raised), which are silenced
//   sinks                   text, JSON lines, a fleetops store (Grafana reads it), Slack and Lark/Feishu webhooks, and
//                           comments on the Langfuse sessions a suggestion is about. Only Slack, Lark and Langfuse send
//                           anything off the machine, and only with live: true.
//
// A suggestion: { id, change, layer, title, effects: { goal: change }, best: { goal, change }, saves ($/month),
// risk, confidence: 'traces' (counted from the recorded calls) | 'model' (the sizer, a latency fit or an assumption),
// sessions: the most affected session ids, command: the dry run, why }
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { GOALS } from './advise.mjs';

export const DEFAULTS = { minGain: 0.05, minSaves: 1, growth: 0.5, top: 5 };
// which waste findings a change removes: the sessions to show it on
const CAUSES = { 'prompt-layout': ['cache-miss'], 'cache-lifetime': ['cache-expired'], 'compact-cold': ['cache-expired'], 'tool-output-cap': ['tool-output-bloat'], 'unused-tools': ['unused-tools'],
  'prefix-stable': ['cache-miss'], 'prefix-routing': ['cache-miss', 'cache-expired'] };
// workload changes whose token and cost effect is counted from the calls themselves (latency is always a model)
const COUNTED = new Set(['prompt-layout', 'cache-lifetime', 'tool-output-cap', 'unused-tools', 'compact-cold', 'step-cap', 'batch-offpeak', 'output-budget']);
const hid = s => createHash('sha256').update(s).digest('hex').slice(0, 10);

function sessionsFor(r, change, n = 5) {
  // request-body findings (prefix-*, lint-*) are about the gateway log's sessions, not these calls: none are named
  const causes = CAUSES[change] || (change.startsWith('cap-') ? ['tool-output-bloat'] : null);
  if (!causes) return [];
  const tool = change.startsWith('cap-') ? change.slice(4) : null, by = new Map();
  for (const f of r.findings) { if (!causes.includes(f.cause) || (tool && f.tool !== tool)) continue; const k = `${f.harness}\u0000${f.session}`; by.set(k, (by.get(k) || 0) + (f.tokens || 0)); }
  return [...by].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, tokens]) => { const [harness, session] = k.split('\u0000'); return { harness, session, tokens: Math.round(tokens) }; });
}

export function suggestions(r, A, { scope = 'all', minGain = DEFAULTS.minGain, minSaves = DEFAULTS.minSaves, inputs = '', requests = null } = {}) {
  const by = new Map(), mode = A.mode, units = r.report && r.report.pricing && r.report.pricing.currency === 'units';
  for (const [goal, R] of Object.entries(A.optimize || {})) {
    for (const l of R.levers) {
      const ch = l.effect[goal] && l.effect[goal].change; if (ch == null) continue;
      const gain = GOALS[goal].lower ? -ch : ch; if (gain < minGain) continue;
      const s = by.get(l.id) || { change: l.id, layer: l.layer, title: l.title, risk: l.risk, how: l.how, verify: l.verify, effects: {}, saves: null };
      s.effects[goal] = ch;
      if (goal === 'cost' && !units && l.effect.cost && l.effect.cost.before != null && l.effect.cost.after != null) s.saves = l.effect.cost.before - l.effect.cost.after;
      by.set(l.id, s);
    }
  }
  // the doctor's request-body findings name the exact cause of a broken prefix (a timestamp in the system prompt,
  // reordered tools…): the optimizer can't, so they come as their own suggestions
  for (const a of (A.doctor && A.doctor.advice) || []) {
    if (!(a.id.startsWith('prefix-') && a.id !== 'prefix-stable') && !a.id.startsWith('lint-')) continue;
    by.set(a.id, { change: a.id, layer: a.layer, title: a.text, risk: 'none', how: null, verify: 'harness-ledger doctor on new request logs', effects: {}, saves: null, why: a.why });
  }
  const out = [];
  for (const s of by.values()) {
    const goals = Object.entries(s.effects).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
    if (!goals.length && s.saves == null && !s.change.startsWith('prefix-') && !s.change.startsWith('lint-')) continue;
    if (s.saves != null && s.saves < minSaves && goals.every(([g]) => g === 'cost')) continue;
    const latencyOnly = goals.length && goals.every(([g]) => g !== 'cost' && g !== 'gpus');
    const confidence = mode === 'api' && COUNTED.has(s.change) && !latencyOnly ? 'traces' : s.change.startsWith('prefix-') || s.change.startsWith('lint-') ? 'traces' : 'model';
    const best = goals[0] ? { goal: goals[0][0], change: goals[0][1] } : null;
    out.push(Object.assign(s, { id: hid(`${scope}|${s.change}`), scope, best, confidence, sessions: sessionsFor(r, s.change),
      command: COUNTED.has(s.change) || /^(fp|spec|prefix-routing|priority|disaggregate|add-replica|gpu-|model-)/.test(s.change) ? `aiinfra advise ${inputs || 'PATH'} --goal ${best ? best.goal : 'cost'} --apply ${s.change}` : `aiinfra harness-ledger doctor ${inputs || 'PATH'}${requests === false ? '' : ` --requests ${requests || 'REQUESTS'}`}`,
      why: s.why || (best ? `${GOALS[best.goal].label} ${fmt(best.change)} on your recorded calls${s.saves ? `; saves about $${Math.round(s.saves).toLocaleString('en-US')} a month` : ''}` : 'found in your request bodies') }));
  }
  const rank = s => Math.max(0, ...Object.entries(s.effects).map(([g, c]) => (GOALS[g].lower ? -c : c))) + (s.change.startsWith('lint-') || s.change.startsWith('prefix-') ? 0.01 : 0);
  const sorted = out.sort((a, b) => rank(b) - rank(a));
  // when nothing clears the bar, say why, so an empty answer isn't mistaken for "nothing to improve"
  const near = [];
  for (const [goal, R] of Object.entries(A.optimize || {})) for (const l of R.levers) { const c = l.effect[goal] && l.effect[goal].change; if (c != null && (GOALS[goal].lower ? -c : c) > 0.001) near.push({ change: l.id, goal, effect: c }); }
  near.sort((a, b) => Math.abs(b.effect) - Math.abs(a.effect));
  Object.defineProperty(sorted, 'why', { enumerable: false, value: {
    minGain, near: near.slice(0, 3), noLatency: Object.values(A.optimize || {}).some(R => R.mode === 'api' && R.latencyModel && !R.latencyModel.ok), units } });
  return sorted;
}
const fmt = c => `${c > 0 ? '+' : ''}${(100 * c).toFixed(Math.abs(c) < 0.1 ? 1 : 0)}%`;

// ---------- state: what was raised, accepted, dismissed or snoozed ----------
export const defaultStatePath = () => path.join(process.env.AIINFRA_STATE || path.join(os.homedir(), '.aiinfra'), 'suggestions.json');
export function loadState(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return { version: 1, items: {}, feedback: [] }; } }
export function saveState(file, st) { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(st, null, 1) + '\n'); fs.renameSync(tmp, file); }

// how strong a suggestion is: its largest relative effect on a goal (request-body findings: 0, raised once)
const strength = s => Math.max(0, ...Object.entries(s.effects).map(([g, c]) => (GOALS[g].lower ? -c : c)));
// → { fresh: raise now, silenced: dismissed/snoozed/accepted, open: everything still current }. Marks the fresh ones
// raised in st; prior keeps what each had before, so unraise() can take that back when no sink delivered them.
export function triage(list, st, { now = Date.now() / 1000, growth = DEFAULTS.growth } = {}) {
  const fresh = [], silenced = [], open = [], prior = {};
  for (const s of list) {
    const it = st.items[s.id] || (st.items[s.id] = { change: s.change, scope: s.scope, status: 'open', firstSeen: now });
    it.lastSeen = now; it.title = s.title;
    if (it.status === 'snoozed' && it.until && it.until <= now) { it.status = 'open'; delete it.until; }
    if (it.status !== 'open') { silenced.push(Object.assign({}, s, { status: it.status })); continue; }
    open.push(Object.assign({}, s, { status: 'open' }));
    const k = strength(s);
    if (it.raisedAt == null || (it.raisedStrength != null && k > it.raisedStrength * (1 + growth))) {
      fresh.push(Object.assign({}, s, { status: 'open', again: it.raisedAt != null }));
      prior[s.id] = { raisedAt: it.raisedAt, raisedStrength: it.raisedStrength };
      it.raisedAt = now; it.raisedStrength = k;
    }
  }
  return { fresh, silenced, open, why: list.why || null, prior };
}
// Take back triage's raise of the fresh ones: a Slack, Lark or Langfuse sink that was a dry run or failed did not
// deliver them, so the next run raises them again (with --live, or once the sink answers) instead of skipping them.
export function unraise(st, T) {
  for (const s of T.fresh) {
    const it = st.items[s.id], p = (T.prior || {})[s.id];
    if (!it || !p) continue;
    for (const k of ['raisedAt', 'raisedStrength']) { if (p[k] == null) delete it[k]; else it[k] = p[k]; }
  }
}
export function setStatus(st, id, status, { by = null, untilS = null, now = Date.now() / 1000, note = null } = {}) {
  const key = Object.keys(st.items).find(k => k === id || k.startsWith(id));
  if (!key) throw new Error(`no suggestion ${id} (aiinfra suggest list shows the ids)`);
  if (!['open', 'accepted', 'dismissed', 'snoozed'].includes(status)) throw new Error(`status: open, accepted, dismissed or snoozed`);
  const it = st.items[key]; it.status = status; it.changedAt = now; if (status === 'snoozed') it.until = now + (untilS || 7 * 86400); else delete it.until;
  if (status === 'open') { delete it.raisedAt; delete it.raisedStrength; }
  st.feedback.push({ t: now, id: key, change: it.change, status, by, note });
  return key;
}
export function duration(v) { const m = String(v || '7d').match(/^(\d+(?:\.\d+)?)([mhdw])$/); if (!m) throw new Error(`--for: like 12h, 7d or 2w`); return Number(m[1]) * { m: 60, h: 3600, d: 86400, w: 604800 }[m[2]]; }

// ---------- sinks ----------
export function suggestText(T, { all = false } = {}) {
  const list = all ? T.open : T.fresh, L = [];
  if (!list.length) L.push(T.open.length ? `no new suggestions (${T.open.length} open, ${T.silenced.length} silenced): aiinfra suggest list, or --all to print them` : `no suggestions${T.silenced.length ? ` (${T.silenced.length} silenced)` : ''}`);
  const W = T.why;
  if (!T.open.length && W) {
    L.push(`  nothing moves a goal by ${Math.round(100 * W.minGain)}% or more (--min-gain)${W.near.length ? `; the largest: ${W.near.map(x => `${x.change} ${x.goal} ${fmt(x.effect)}`).join(', ')}` : ''}`);
    if (W.noLatency) L.push('  these calls carry no timings, so TTFT changes can\'t be estimated from them (Claude Code transcripts don\'t record time to first token)');
    L.push('  the full menu: aiinfra assess <same inputs>');
  }
  for (const s of list) {
    L.push(`${s.again ? '↑' : '•'} [${s.id}] ${s.title}`);
    L.push(`    ${s.why}  · ${s.layer} · risk ${s.risk} · ${s.confidence === 'traces' ? 'counted from your traces' : 'modelled'}`);
    if (s.sessions.length) L.push(`    most affected: ${s.sessions.slice(0, 3).map(x => `${x.harness}/${x.session}`).join(', ')}`);
    L.push(`    dry run: ${s.command}   ·   aiinfra suggest accept|dismiss|snooze ${s.id}`);
  }
  return L.join('\n') + '\n';
}
// fleetops store records (kind "suggestion"): one per raise or status change; fleetops serve's /api/suggestions keeps the latest per id
export function storeRecords(T, { now = Date.now() / 1000 } = {}) {
  const rec = s => ({ t: now, id: s.id, change: s.change, layer: s.layer, title: s.title, status: s.status, risk: s.risk, confidence: s.confidence, goal: s.best ? s.best.goal : null,
    effect: s.best ? s.best.change : null, saves: s.saves, command: s.command, scope: s.scope, sessions: s.sessions.slice(0, 5).map(x => `${x.harness}/${x.session}`) });
  return [...T.open, ...T.silenced].map(rec);
}
export function slackPayload(list, { link = null, title = 'AIInfraTools suggestions' } = {}) {
  const blocks = [{ type: 'header', text: { type: 'plain_text', text: `${title}: ${list.length} new` } }];
  for (const s of list.slice(0, 10)) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: `*${s.title}*\n${s.why}\n_${s.layer} · risk ${s.risk} · ${s.confidence === 'traces' ? 'counted from traces' : 'modelled'}_` } });
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: `dry run: \`${s.command}\` · \`aiinfra suggest dismiss ${s.id}\`` }] });
  }
  if (link) blocks.push({ type: 'actions', elements: [{ type: 'button', text: { type: 'plain_text', text: 'Open the dashboard' }, url: link }] });
  return { text: `${title}: ${list.map(s => s.title).slice(0, 3).join('; ')}`, blocks };
}
export function larkPayload(list, { link = null, title = 'AIInfraTools suggestions' } = {}) {
  const elements = [];
  for (const s of list.slice(0, 10)) elements.push({ tag: 'div', text: { tag: 'lark_md', content: `**${s.title}**\n${s.why}\n${s.layer} · risk ${s.risk} · ${s.confidence === 'traces' ? 'counted from traces' : 'modelled'}\ndry run: \`${s.command}\`` } }, { tag: 'hr' });
  if (link) elements.push({ tag: 'action', actions: [{ tag: 'button', text: { tag: 'plain_text', content: 'Open the dashboard' }, type: 'primary', url: link }] });
  return { msg_type: 'interactive', card: { config: { wide_screen_mode: true }, header: { template: 'blue', title: { tag: 'plain_text', content: `${title}: ${list.length} new` } }, elements } };
}
async function post(url, body, { fetchImpl = fetch, headers = {}, timeoutS = 20 } = {}) {
  const ac = new AbortController(), timer = setTimeout(() => ac.abort(), timeoutS * 1000);
  try { const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: ac.signal }); return { ok: res.ok, status: res.status, body: await res.text().catch(() => '') }; }
  catch (e) { return { ok: false, error: e.message }; } finally { clearTimeout(timer); }
}
// Slack incoming webhook, or a Lark/Feishu custom bot webhook
export async function sendWebhook(kind, url, list, { live = false, link = null, fetchImpl } = {}) {
  if (!list.length) return { sent: 0 };
  const body = kind === 'lark' ? larkPayload(list, { link }) : slackPayload(list, { link });
  if (!live) return { sent: 0, dryRun: true, would: `${list.length} suggestions to ${kind}` };
  const r = await post(url, body, { fetchImpl });
  return { sent: r.ok ? list.length : 0, status: r.status, error: r.ok ? null : r.error || r.body.slice(0, 200) };
}
// comments on the Langfuse sessions each suggestion is about (POST /api/public/comments; Basic auth with the project's keys)
export async function sendLangfuse(list, { host, publicKey, secretKey, projectId = null, live = false, fetchImpl = fetch, perSuggestion = 3 } = {}) {
  const targets = list.flatMap(s => s.sessions.slice(0, perSuggestion).map(x => ({ s, session: x.session })));
  if (!targets.length) return { sent: 0 };
  if (!live) return { sent: 0, dryRun: true, would: `${targets.length} comments on Langfuse sessions` };
  if (!host || !publicKey || !secretKey) throw new Error('Langfuse: LANGFUSE_HOST, LANGFUSE_PUBLIC_KEY and LANGFUSE_SECRET_KEY');
  const auth = { authorization: 'Basic ' + Buffer.from(`${publicKey}:${secretKey}`).toString('base64') }, base = host.replace(/\/$/, '');
  if (!projectId) { const r = await fetchImpl(`${base}/api/public/projects`, { headers: auth }); if (!r.ok) return { sent: 0, error: `projects: HTTP ${r.status}` }; const j = await r.json(); projectId = j.data && j.data[0] && j.data[0].id; }
  let sent = 0; const errors = [];
  for (const { s, session } of targets) {
    const content = `**AIInfraTools:** ${s.title}\n${s.why} (${s.confidence === 'traces' ? 'counted from traces' : 'modelled'}, risk ${s.risk}).\nDry run: \`${s.command}\``.slice(0, 3000);
    const r = await post(`${base}/api/public/comments`, { projectId, objectType: 'SESSION', objectId: session, content }, { fetchImpl, headers: auth });
    if (r.ok) sent++; else errors.push(`${session}: ${r.status || r.error}`);
  }
  return { sent, errors };
}
