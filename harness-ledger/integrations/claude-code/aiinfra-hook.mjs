#!/usr/bin/env node
// A Claude Code hook: tells you, in Claude Code, when a session wasted tokens on the prompt cache or on oversized tool
// output, at the moment you can still do something about it. It reads only the session's own transcript, on your
// machine, and keeps counts (no prompt or tool text) in ~/.aiinfra/claude-code/ (or $AIINFRA_STATE/claude-code/).
//
//   SessionEnd    analyzes the finished session and keeps a one-line summary
//   SessionStart  shows the previous session's summary once, if it found something worth changing
//   Stop          (optional; run it async) after each response, warns once per session per problem as it happens:
//                 a cache miss that re-sent a large context, a pause that let the cache expire, a huge tool result
// The message is a hook systemMessage, shown to you, not added to Claude's context.
//
// Settings (~/.claude/settings.json or .claude/settings.json): node aiinfra-hook.mjs --print-settings
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeCode } from '../../src/importers.mjs';
import { ledger } from '../../src/ledger.mjs';

const HERE = fileURLToPath(import.meta.url);
export const THRESHOLDS = { missTokens: 50000, bigResult: 20000, minWasteShare: 0.15, minTokens: 100000 };
export const stateDir = () => path.join(process.env.AIINFRA_STATE || path.join(os.homedir(), '.aiinfra'), 'claude-code');
const n = v => (v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${Math.round(v / 1e3)}k` : String(Math.round(v)));

// one transcript (and its subagents' transcripts beside it) → what went to waste
export function analyze(transcriptPath, { cacheTtlS = 300 } = {}) {
  const files = [transcriptPath], sub = path.join(path.dirname(transcriptPath), path.basename(transcriptPath, '.jsonl'), 'subagents');
  if (fs.existsSync(sub)) for (const f of fs.readdirSync(sub)) if (f.endsWith('.jsonl')) files.push(path.join(sub, f));
  const calls = files.flatMap(f => { try { return claudeCode(fs.readFileSync(f, 'utf8'), { file: f }); } catch { return []; } });
  if (!calls.length) return null;
  const r = ledger(calls, { cacheTtlS }), T = r.report.totals;
  const by = c => r.findings.filter(f => f.cause === c);
  const sum = (xs, k) => xs.reduce((a, x) => a + (x[k] || 0), 0);
  const miss = by('cache-miss'), exp = by('cache-expired'), bloat = by('tool-output-bloat');
  const tools = {}; for (const f of bloat) tools[f.tool] = (tools[f.tool] || 0) + f.tokens;
  return { session: calls[0].session, calls: calls.length, input: T.input, cacheRead: T.cacheRead, hit: T.input ? T.cacheRead / T.input : null, cost: T.cost,
    missed: { count: miss.length, tokens: sum(miss, 'tokens'), cost: sum(miss, 'cost') }, expired: { count: exp.length, tokens: sum(exp, 'tokens'), cost: sum(exp, 'cost') },
    bloat: { count: bloat.length, tokens: sum(bloat, 'tokens'), cost: sum(bloat, 'cost'), tools }, avoidable: T.avoidableTokens || 0, avoidableCost: T.avoidableCost || 0,
    lastCallT: calls.reduce((a, c) => Math.max(a, c.t || 0), 0), findings: r.findings.map(f => ({ cause: f.cause, at: f.at, tokens: f.tokens, tool: f.tool })) };
}

// the summary worth showing, or null when the session was fine
export function message(A, { thresholds = THRESHOLDS, prefix = 'aiinfra', transcript = null } = {}) {
  if (!A || A.input < thresholds.minTokens) return null;
  const parts = [];
  if (A.missed.tokens >= thresholds.missTokens) parts.push(`${n(A.missed.tokens)} tokens re-sent after ${A.missed.count} cache miss${A.missed.count === 1 ? '' : 'es'} (the prompt prefix changed)`);
  if (A.expired.tokens >= thresholds.missTokens) parts.push(`${n(A.expired.tokens)} re-sent after ${A.expired.count} pause${A.expired.count === 1 ? '' : 's'} past the cache lifetime`);
  const top = Object.entries(A.bloat.tools).sort((a, b) => b[1] - a[1])[0];
  if (top && A.bloat.tokens >= thresholds.bigResult) parts.push(`${n(A.bloat.tokens)} from oversized tool output (mostly ${top[0]})`);
  if (!parts.length || A.avoidable / A.input < thresholds.minWasteShare && A.missed.tokens < thresholds.missTokens * 4) return null;
  return `${prefix}: ${Math.round(100 * (A.hit ?? 0))}% of input came from cache; ${parts.join('; ')}.` + (A.avoidableCost ? ` About $${A.avoidableCost.toFixed(2)} avoidable.` : '') + ` Details: aiinfra harness-ledger doctor ${transcript ? JSON.stringify(transcript) : '<transcript>'}`;
}

// Stop: problems that appeared since the last check of this session, each kind raised once per session
export function live(A, seen, { thresholds = THRESHOLDS } = {}) {
  const out = [];
  const add = (key, text) => { if (!seen.includes(key)) { seen.push(key); out.push(text); } };
  const big = A.findings.filter(f => (f.cause === 'cache-miss' || f.cause === 'cache-expired') && f.tokens >= thresholds.missTokens);
  if (big.some(f => f.cause === 'cache-miss')) add('miss', `a cache miss re-sent ${n(Math.max(...big.filter(f => f.cause === 'cache-miss').map(f => f.tokens)))} tokens: something early in the prompt changed (a file re-read into the system prompt, tools changing, a /model switch)`);
  if (big.some(f => f.cause === 'cache-expired')) add('expired', 'a pause past the cache lifetime made the next turn re-read the whole context: after a long pause, /compact first (the cache is gone anyway, so the summary is the cheapest thing to re-read)');
  const huge = A.findings.filter(f => f.cause === 'tool-output-bloat' && f.tokens >= thresholds.bigResult);
  if (huge.length) add(`bloat:${huge[0].tool}`, `${huge[0].tool} returned more than ${n(thresholds.bigResult)} tokens, which every later turn re-sends: narrow it (a line range, a head, a grep)`);
  return out.length ? `aiinfra: ${out.join('; ')}.` : null;
}

const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeJson = (f, v) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(v, null, 1) + '\n'); };

export function handle(input, { dir = stateDir(), thresholds = THRESHOLDS } = {}) {
  const ev = input.hook_event_name, tp = input.transcript_path && input.transcript_path.replace(/^~(?=\/)/, os.homedir());
  if (ev === 'SessionEnd') {
    if (!tp || !fs.existsSync(tp)) return null;
    const A = analyze(tp); if (!A) return null;
    const msg = message(A, { thresholds, transcript: tp });
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'sessions.jsonl'), JSON.stringify({ t: Math.floor(Date.now() / 1000), session: input.session_id || A.session, cwd: input.cwd || null, calls: A.calls, input: A.input, hit: A.hit, missed: A.missed.tokens, expired: A.expired.tokens, bloat: A.bloat.tokens, avoidable: A.avoidable, avoidableCost: A.avoidableCost }) + '\n');
    writeJson(path.join(dir, 'last.json'), { session: input.session_id || A.session, message: msg, shown: false, t: Math.floor(Date.now() / 1000) });
    return null;
  }
  if (ev === 'SessionStart') {
    const f = path.join(dir, 'last.json'), last = readJson(f);
    if (!last || last.shown || !last.message || last.session === input.session_id) return null;
    last.shown = true; writeJson(f, last);
    return { systemMessage: `${last.message.replace(/^aiinfra:/, 'aiinfra (last session):')}` };
  }
  if (ev === 'Stop' || ev === 'SubagentStop') {
    if (!tp || !fs.existsSync(tp)) return null;
    const A = analyze(tp); if (!A) return null;
    const f = path.join(dir, 'live', `${String(input.session_id || A.session).replace(/[^\w.-]/g, '_')}.json`), st = readJson(f) || { seen: [] };
    const msg = live(A, st.seen, { thresholds }); writeJson(f, st);
    return msg ? { systemMessage: msg } : null;
  }
  return null;
}

export function settingsSnippet(script = HERE) {
  const cmd = `node "${script}"`;
  return { hooks: {
    SessionEnd: [{ hooks: [{ type: 'command', command: cmd, timeout: 10 }] }],
    SessionStart: [{ hooks: [{ type: 'command', command: cmd, timeout: 10 }] }],
    Stop: [{ hooks: [{ type: 'command', command: cmd, async: true, timeout: 30 }] }],
  }, statusLine: { type: 'command', command: `node "${path.join(path.dirname(script), 'aiinfra-statusline.mjs')}"` } };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === HERE) {
  if (process.argv.includes('--print-settings')) { process.stdout.write(JSON.stringify(settingsSnippet(), null, 2) + '\n'); process.exit(0); }
  let raw = ''; process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => { raw += c; if (raw.length > 1 << 20) process.stdin.destroy(); });
  process.stdin.on('end', () => {
    // a hook must never get in the way of the session: any failure is silent (exit 0, nothing printed)
    try { const out = handle(JSON.parse(raw || '{}')); if (out) process.stdout.write(JSON.stringify(out) + '\n'); } catch (e) { if (process.env.AIINFRA_DEBUG) process.stderr.write(`aiinfra-hook: ${e.message}\n`); }
  });
}
