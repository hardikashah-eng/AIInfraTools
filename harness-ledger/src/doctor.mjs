// The prefix-cache doctor: why prompts miss the cache, how much it costs, and how to reduce what is sent without
// breaking the cache.
//
// From llm_call records (any harness):
//   the hit rate now and the hit rate the same calls could reach (every miss the waste checks attribute to a broken or
//   expired prefix turned into a hit), by harness and model
//   compression and context reduction, priced:
//     tool-output caps     results over the threshold, trimmed before they enter the context (nothing cached yet, so
//                          the saving is the excess times every call that would have re-sent it)
//     compaction when cold after a pause longer than the cache lifetime the next call prefills everything anyway:
//                          compacting there costs only the summary, and every later call reads less
//     compaction when warm compacting a context that is still cached throws the cache away: the summary is prefilled
//                          fresh and generated as output, so it pays only after enough later calls. The break-even
//                          number of calls is given per model so a harness can compact only when that many are likely.
// From request bodies (a gateway's request log: OpenAI or Anthropic chat requests, one per line, with t and session):
//   the first point where each request stops matching the previous one in the session, and why:
//     tools-reordered      the same tools in a different order          tools-changed   tools added, removed or edited
//     json-key-order       the same JSON with keys in another order     whitespace      only whitespace differs
//     system-dynamic       the system prompt differs only in a timestamp, date, id, UUID or number
//     system-edited        the system prompt changed                    history-edited  an earlier message changed
//     history-truncated    earlier messages were dropped                model-switch    another model (its own cache)
//   and a layout check of each distinct prompt template: dynamic values near the front, and Anthropic requests with no
//   cache breakpoint. Only cause names, positions, token counts and hashes are kept: no text leaves the doctor.
// From the serving engine (engine-metrics.mjs): the server-side hit rate against what the traces could reuse.
import { createHash } from 'node:crypto';
import { sessionsOf, estTokens, toSec } from './record.mjs';

const H = s => createHash('sha256').update(s).digest('hex').slice(0, 12);
const canon = v => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canon(v[k])])) : v);
const J = v => (typeof v === 'string' ? v : JSON.stringify(v));
export const DYNAMIC = [
  ['timestamp', /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/g],
  ['date', /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,? \w+ \d{1,2})\b/g],
  ['time', /\b\d{1,2}:\d{2}(?::\d{2})?\s?(?:[AaPp][Mm])?\b/g],
  ['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi],
  // a prefixed id's random part has a digit (req_011C…, msg_01…, call_abc123) or is too long for a word: a word after
  // the prefix (call-center, run_command, trace-driven) is prose or a tool name, the same on every call
  ['id', /\b(?:req|msg|run|sess|trace|span|call|chatcmpl)[-_](?:(?=[A-Za-z]*\d)[A-Za-z0-9]{6,}|[A-Za-z]{16,})\b|\b[0-9a-f]{16,}\b/gi],
  ['number', /\b\d{3,}\b/g],
];
const strip = s => DYNAMIC.reduce((x, [, re]) => x.replace(re, '∎'), s);
const ws = s => s.replace(/\s+/g, ' ').trim();
// which kinds of changing value a text holds; each match is removed before the next kind is looked for, so a timestamp
// isn't also counted as a time and a number
const found = s => { const out = []; let x = s; for (const [k, re] of DYNAMIC) { re.lastIndex = 0; if (re.test(x)) { out.push(k); re.lastIndex = 0; x = x.replace(re, '∎'); } } return out; };

// ---------- request bodies ----------
// one request → [{ kind, index, raw, canon, norm, tokens, names? }] in the order a prompt cache sees them: tools, system, messages
export function segments(req) {
  const segs = [], add = (kind, index, v, extra = {}) => { const raw = J(v); segs.push({ kind, index, rawH: H(raw), canonH: H(J(canon(v))), wsH: H(ws(raw)), dynH: H(ws(strip(raw))), tokens: estTokens(raw), dynamic: kind === 'message' ? [] : found(raw), ...extra }); };
  const tools = req.tools || req.functions;
  if (Array.isArray(tools) && tools.length) add('tools', 0, tools, { names: tools.map(t => t.name || (t.function && t.function.name) || '?') });
  const msgs = Array.isArray(req.messages) ? req.messages : [];
  let sys = req.system != null ? req.system : null, i0 = 0;
  if (sys == null) { const s = []; while (i0 < msgs.length && /^(system|developer)$/.test(msgs[i0].role)) s.push(msgs[i0++].content); if (s.length) sys = s.length === 1 ? s[0] : s; }
  if (sys != null) add('system', 0, sys);
  msgs.slice(i0).forEach((m, i) => add('message', i, m));
  return segs;
}
const breakpoints = req => JSON.stringify(req).includes('"cache_control"');
const isAnthropic = req => req.system != null || (Array.isArray(req.messages) && req.messages.some(m => Array.isArray(m.content) && m.content.some(b => b && b.type === 'tool_result')));

function diverge(prevReq, prev, curReq, cur) {
  if (prevReq.model && curReq.model && prevReq.model !== curReq.model) return { cause: 'model-switch', at: 0, stable: 0 };
  let stable = 0;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i], b = cur[i];
    if (!b) return { cause: 'history-truncated', at: i, stable, segment: a.kind };
    if (a.kind !== b.kind) return { cause: a.kind === 'tools' || b.kind === 'tools' ? 'tools-changed' : a.kind === 'system' || b.kind === 'system' ? 'system-edited' : 'history-edited', at: i, stable, segment: b.kind };
    if (a.rawH === b.rawH) { stable += a.tokens; continue; }
    let cause;
    if (a.canonH === b.canonH) cause = 'json-key-order';
    else if (a.wsH === b.wsH) cause = 'whitespace';
    else if (a.kind === 'tools') cause = a.names.length === b.names.length && [...a.names].sort().join() === [...b.names].sort().join() && a.names.join() !== b.names.join() ? 'tools-reordered' : 'tools-changed';
    else if (a.dynH === b.dynH) cause = a.kind === 'system' ? 'system-dynamic' : 'history-edited';
    else cause = a.kind === 'system' ? 'system-edited' : 'history-edited';
    return { cause, at: i, stable, segment: a.kind, patterns: cause === 'system-dynamic' ? [...new Set([...a.dynamic, ...b.dynamic])] : undefined };
  }
  return null; // the previous request is a prefix of this one: a full hit
}

export function parseRequests(text) {
  const out = []; let n = 0;
  for (const l of String(text).split(/\r?\n/)) {
    const s = l.trim(); if (!s) continue; let o; try { o = JSON.parse(s); } catch { continue; }
    const req = o.request || o.body || o.request_body || (o.messages || o.system ? o : null); if (!req) continue;
    out.push({ t: toSec(o.t ?? o.timestamp ?? o.time ?? o.startTime) ?? n, session: String(o.session ?? o.session_id ?? o.metadata?.session_id ?? o.user ?? 'default'), req, n: n++ });
  }
  return out;
}

export function diagnoseRequests(reqs) {
  const by = new Map(); for (const r of reqs) { if (!by.has(r.session)) by.set(r.session, []); by.get(r.session).push(r); }
  const causes = new Map(), lint = new Map(); let pairs = 0, brokenTokens = 0, reusable = 0;
  const bump = (k, f) => { const c = causes.get(k) || { cause: k, count: 0, brokenTokens: 0, sessions: new Set(), patterns: new Set() }; f(c); causes.set(k, c); };
  for (const [session, rs] of by) {
    rs.sort((a, b) => a.t - b.t || a.n - b.n);
    const segs = rs.map(r => segments(r.req));
    // lint once per distinct template (the tools and system hashes of the session's first request)
    // a template is the prefix with its changing values blanked: sessions that differ only in a timestamp share one
    const first = segs[0], tmpl = first.filter(s => s.kind !== 'message').map(s => (s.kind === 'tools' ? s.canonH : s.dynH)).join('|');
    if (!lint.has(tmpl)) {
      const prefix = first.filter(s => s.kind !== 'message'), total = prefix.reduce((a, s) => a + s.tokens, 0), issues = [];
      let pos = 0; for (const s of prefix) { if (s.dynamic.length) issues.push({ issue: 'dynamic-in-prefix', segment: s.kind, patterns: s.dynamic, at: total ? pos / total : 0 }); pos += s.tokens; }
      if (isAnthropic(rs[0].req) && total >= 1024 && !breakpoints(rs[0].req)) issues.push({ issue: 'no-cache-breakpoint', tokens: total });
      lint.set(tmpl, { template: H(tmpl), sessions: 0, prefixTokens: total, issues });
    }
    lint.get(tmpl).sessions++;
    for (let i = 1; i < rs.length; i++) {
      pairs++;
      const prevTotal = segs[i - 1].reduce((a, s) => a + s.tokens, 0); reusable += prevTotal;
      const d = diverge(rs[i - 1].req, segs[i - 1], rs[i].req, segs[i]); if (!d) continue;
      const lost = Math.max(0, Math.min(prevTotal, segs[i].reduce((a, s) => a + s.tokens, 0)) - d.stable); brokenTokens += lost;
      bump(d.cause, c => { c.count++; c.brokenTokens += lost; c.sessions.add(session); for (const p of d.patterns || []) c.patterns.add(p); });
    }
  }
  const FIX = {
    'system-dynamic': 'move the changing value (time, date, id) out of the system prompt to the end of the latest message',
    'tools-reordered': 'send tools in a fixed order (sort by name)', 'tools-changed': 'keep one tool set per session; load extra tools at the end, not the front',
    'json-key-order': 'serialize with sorted keys (or a fixed key order)', whitespace: 'build the prompt with fixed whitespace', 'system-edited': 'keep the system prompt fixed within a session',
    'history-edited': 'append to the history instead of rewriting it; compact only at cold points', 'history-truncated': 'drop history only when compacting, at a cold point', 'model-switch': 'a cache belongs to one model: switch models only at a cold point or for short side calls',
  };
  const list = [...causes.values()].map(c => ({ cause: c.cause, count: c.count, brokenTokens: c.brokenTokens, sessions: c.sessions.size, patterns: [...c.patterns], fix: FIX[c.cause] })).sort((a, b) => b.brokenTokens - a.brokenTokens);
  return { requests: reqs.length, sessions: by.size, pairs, broken: list.reduce((a, c) => a + c.count, 0), brokenTokens, brokenShare: reusable ? brokenTokens / reusable : 0, byCause: list, templates: [...lint.values()] };
}

// ---------- llm_call records ----------
const sum = (xs, f) => xs.reduce((a, x) => a + (f(x) || 0), 0);
export function hitRates(calls, findings) {
  const misses = findings.filter(f => f.cause === 'cache-miss' || f.cause === 'cache-expired');
  const group = key => {
    const m = new Map();
    for (const c of calls) { if (c.cacheRead == null) continue; const k = key(c); const g = m.get(k) || { key: k, calls: 0, input: 0, cacheRead: 0, missed: 0, expired: 0, cost: 0 }; g.calls++; g.input += c.input; g.cacheRead += c.cacheRead; m.set(k, g); }
    const byId = new Map(calls.map(c => [c.id, c]));
    for (const f of misses) { const c = byId.get(f.at); if (!c || c.cacheRead == null) continue; const g = m.get(key(c)); if (!g) continue; if (f.cause === 'cache-expired') g.expired += f.tokens; else g.missed += f.tokens; g.cost += f.cost || 0; }
    return [...m.values()].map(g => ({ ...g, hit: g.input ? g.cacheRead / g.input : null, achievable: g.input ? Math.min(1, (g.cacheRead + g.missed + g.expired) / g.input) : null })).sort((a, b) => b.input - a.input);
  };
  const all = group(() => 'all')[0] || null;
  return { all, byHarness: group(c => c.harness), byModel: group(c => c.model || '?') };
}

export function compression(calls, findings, { cacheTtlS = 300, keepRatio = 0.2, minKeep = 8000, bigResultTokens = 8000 } = {}) {
  // tool-output caps: the waste checks already priced each oversized result and every call that re-sent it
  const bloat = new Map(); for (const f of findings.filter(x => x.cause === 'tool-output-bloat')) { const b = bloat.get(f.tool) || { tool: f.tool, results: 0, tokens: 0, cost: 0 }; b.results++; b.tokens += f.tokens; b.cost += f.cost || 0; bloat.set(f.tool, b); }
  // compaction when cold: after a pause past the cache lifetime, compact to keepRatio of the context (at least minKeep)
  let coldSessions = 0, coldTokens = 0, coldCost = 0; const warm = new Map();
  for (const cs of sessionsOf(calls).values()) {
    let hit = false;
    for (let i = 1; i < cs.length; i++) {
      const c = cs[i], gap = c.t - cs[i - 1].t, p = c.price; if (!p || c.input < minKeep * 2) continue;
      if (gap > cacheTtlS) {
        const keep = Math.max(minKeep, c.input * keepRatio), cut = c.input - keep;
        // this call prefills keep instead of everything; each later call (until the next compaction) reads cut less
        let later = 0; for (let j = i + 1; j < cs.length && cs[j].input > cs[j - 1].input * 0.5; j++) later++;
        const saves = cut * (p.in - p.read) + cut * p.read * (1 + later) - keep * p.out; // the summary is generated once
        if (saves > 0) { coldTokens += cut * (1 + later); coldCost += saves; hit = true; }
      }
      // compaction when warm: break-even later calls for this model at this context size
      const keep = Math.max(minKeep, c.input * keepRatio), cut = c.input - keep, w = warm.get(c.model) || { model: c.model, n: 0, sumK: 0 };
      if (cut > 0 && p.read > 0) { w.n++; w.sumK += (keep * (p.in - p.read) + keep * p.out) / (cut * p.read); warm.set(c.model, w); }
    }
    if (hit) coldSessions++;
  }
  return { toolCaps: [...bloat.values()].sort((a, b) => b.cost - a.cost), threshold: bigResultTokens,
    coldCompaction: { sessions: coldSessions, tokens: coldTokens, cost: coldCost, keepRatio, minKeep },
    warmBreakEven: [...warm.values()].map(w => ({ model: w.model, laterCalls: w.sumK / w.n })).sort((a, b) => a.laterCalls - b.laterCalls) };
}

export function doctor(calls, findings, { requests = null, engine = null, cacheTtlS = 300, potential = null } = {}) {
  const rates = hitRates(calls, findings), comp = compression(calls, findings, { cacheTtlS });
  const req = requests && requests.length ? diagnoseRequests(requests) : null;
  const server = engine ? Object.assign({}, engine, { potential, gap: potential != null ? potential - engine.hitRate : null }) : null;
  const advice = [], add = (id, layer, text, saves, why) => advice.push({ id, layer, text, saves, why });
  const missCost = sum(findings.filter(f => f.cause === 'cache-miss'), f => f.cost), expCost = sum(findings.filter(f => f.cause === 'cache-expired'), f => f.cost);
  if (req) for (const c of req.byCause.slice(0, 4)) add(`prefix-${c.cause}`, 'prompt', c.fix, null, `${c.count} of ${req.pairs} consecutive requests broke the prefix this way (${Math.round(c.brokenTokens).toLocaleString('en-US')} tokens re-prefilled${c.patterns.length ? `; ${c.patterns.join(', ')}` : ''})`);
  if (missCost > 0) add('prefix-stable', 'prompt', 'Keep the prompt prefix byte-identical across a session (static first, dynamic last)', missCost, 'calls re-sent their context without a cache hit');
  if (expCost > 0) add('cache-lifetime', 'cache', `Keep the cache across pauses longer than ${cacheTtlS} s: 1-hour cache writes on APIs that offer them, KV offload on self-hosted engines`, expCost, 'the cache expired during pauses');
  for (const t of comp.toolCaps.slice(0, 3)) add(`cap-${t.tool}`, 'harness', `Cap ${t.tool} output (or summarize it) before it enters the context`, t.cost, `${t.results} results over ${comp.threshold.toLocaleString('en-US')} tokens`);
  if (comp.coldCompaction.cost > 0) add('compact-cold', 'context', `Compact after pauses longer than the cache lifetime, to about ${Math.round(100 * comp.coldCompaction.keepRatio)}% of the context`, comp.coldCompaction.cost, `${comp.coldCompaction.sessions} sessions had a cold restart that could have been a compaction`);
  for (const t of req ? req.templates.filter(x => x.issues.length) : []) for (const i of t.issues)
    add(`lint-${i.issue}`, 'prompt', i.issue === 'dynamic-in-prefix' ? `Move the ${i.patterns.join(', ')} in the ${i.segment === 'system' ? 'system prompt' : 'tool definitions'} (${Math.round(100 * i.at)}% into the prefix) to the end of the prompt` : `Add a cache breakpoint after the static prefix (${i.tokens.toLocaleString('en-US')} tokens)`, null, `template ${t.template} (${t.sessions} sessions)`);
  if (server && server.gap != null && server.gap > 0.1) add('server-routing', 'serving', 'Route sessions to the replica that holds their prefix (prefix-aware routing, session affinity), and give the cache more room (FP8 KV, offload) if hits are evicted', null, `the engine found ${Math.round(100 * server.hitRate)}% of prompt tokens cached; the traces could reuse ${Math.round(100 * server.potential)}%`);
  advice.sort((a, b) => (b.saves || 0) - (a.saves || 0));
  return { kind: 'harness-ledger.doctor', cacheTtlS, hit: rates, compression: comp, requests: req, server, advice,
    note: 'Compressing or rewriting earlier context breaks the cache from that point: trim tool results before they enter the context, and compact at cold points.' };
}

const pct = x => (x == null ? '–' : `${(100 * x).toFixed(x < 0.1 ? 1 : 0)}%`);
const n = v => (v == null ? '–' : v >= 1e9 ? (v / 1e9).toFixed(2) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'k' : String(Math.round(v)));
export function doctorText(D, money = x => `$${x.toFixed(2)}`) {
  const L = [], a = D.hit.all;
  L.push(`Prefix-cache doctor: ${a ? `${pct(a.hit)} of input from cache; ${pct(a.achievable)} reachable with a stable prefix and the cache kept through pauses` : 'no cache accounting in these calls'}`);
  if (D.hit.byHarness.length > 1) for (const h of D.hit.byHarness.slice(0, 6)) L.push(`  ${String(h.key).padEnd(18)} ${pct(h.hit).padStart(5)} → ${pct(h.achievable).padStart(5)}   ${n(h.missed)} missed, ${n(h.expired)} expired${h.cost ? `, ${money(h.cost)}` : ''}`);
  if (D.requests) {
    const R = D.requests; L.push('', `Request bodies: ${R.requests} requests in ${R.sessions} sessions; ${R.broken} of ${R.pairs} broke the previous prefix (${pct(R.brokenShare)} of reusable tokens)`);
    for (const c of R.byCause) L.push(`  ${c.cause.padEnd(18)} ${String(c.count).padStart(4)}×  ${n(c.brokenTokens).padStart(7)} tokens${c.patterns.length ? `  (${c.patterns.join(', ')})` : ''}  → ${c.fix}`);
  }
  if (D.server) L.push('', `Engine (${D.server.engine}): ${pct(D.server.hitRate)} of prompt tokens served from its prefix cache${D.server.potential != null ? `; the traces could reuse ${pct(D.server.potential)}` : ''}`);
  const C = D.compression;
  if (C.warmBreakEven.length) L.push('', 'Compacting a warm (cached) context pays only after this many later calls: ' + C.warmBreakEven.map(w => `${w.model} ${w.laterCalls.toFixed(1)}`).join(', '));
  if (D.advice.length) { L.push('', 'What to change (largest saving first):'); for (const x of D.advice) L.push(`  · [${x.layer}] ${x.text}${x.saves ? `  saves ${money(x.saves)}` : ''}  (${x.why})`); }
  L.push('', D.note);
  return L.join('\n') + '\n';
}
