// Agent trajectories with full message lists (SWE-agent, OpenHands, mini-SWE-agent and the public datasets built from
// them: nebius/SWE-agent-trajectories, nvidia/Nemotron-SWE, Open-SWE-Traces, SWE-smith…) → llm_call records and the
// request bodies the prefix-cache doctor reads.
//
// Input: JSON lines or a JSON array of rows (a dataset exported with `datasets`' to_json), or a datasets-server page
// ({ rows: [{ row: {…} }] }). A row holds one task's run:
//   messages      OpenAI-style [{ role, content, tool_calls? }] (or that list as a JSON string)
//   trajectory    SWE-agent style [{ role: system|user|ai|assistant, system_prompt?|text?|content?, … }]
//   tools         tool definitions, when the run offered them
//   resolved | target   whether the task was solved (an outcome); instance_id | traj_id | uuid | id   the session
//   model | model_name
// Each assistant message is one model call. Its request is everything before it (tools, system, messages). Token counts
// are estimated from text (4 characters a token) and the cache accounting is what an ideal prefix cache would give:
// the previous request and its answer are cached when this request starts with them. There are no real timings:
// calls are spaced --step-gap seconds apart (20 by default) and sessions an hour apart, so latency and arrival-rate
// results don't apply; prompt layout, context growth, tool output and outcomes do.
import { createHash } from 'node:crypto';
import { call, estTokens } from './record.mjs';

const H = s => createHash('sha256').update(s).digest('hex').slice(0, 16);
const text = v => (v == null ? '' : typeof v === 'string' ? v : Array.isArray(v) ? v.map(p => (typeof p === 'string' ? p : p && (p.text ?? p.content ?? JSON.stringify(p)))).join('\n') : JSON.stringify(v));
const ROLE = { ai: 'assistant', model: 'assistant', assistant: 'assistant', system: 'system', developer: 'system', user: 'user', human: 'user', tool: 'tool', function: 'tool', observation: 'user' };

export function rowsOf(input) {
  const s = String(input).trim();
  if (!s) return [];
  if (s[0] === '[') return JSON.parse(s);
  if (s[0] === '{' && /^\{\s*"(rows|features)"/.test(s)) { const j = JSON.parse(s); return (j.rows || []).map(r => r.row || r); }
  return s.split(/\r?\n/).filter(l => l.trim()).map(l => JSON.parse(l));
}

// one row → [{ role, content, toolCalls? }]
export function messagesOf(row) {
  let ms = row.messages ?? row.trajectory ?? row.conversation ?? row.conversations;
  if (typeof ms === 'string') ms = JSON.parse(ms);
  if (!Array.isArray(ms)) return [];
  return ms.map(m => {
    const role = ROLE[String(m.role ?? m.from ?? '').toLowerCase()] || 'user';
    const content = text(m.content ?? m.text ?? m.value ?? m.system_prompt ?? [m.thought, m.action].filter(Boolean).join('\n'));
    const tc = Array.isArray(m.tool_calls) ? m.tool_calls.map(t => ({ name: (t.function && t.function.name) || t.name || '?', args: (t.function && t.function.arguments) ?? t.arguments ?? '' })) : null;
    return { role, content, toolCalls: tc && tc.length ? tc : null };
  });
}

// the command an agent without tool calls ran: the last fenced block's first word (SWE-agent's ``` blocks)
const commandOf = s => { const blocks = [...String(s).matchAll(/```[^\n]*\n([\s\S]*?)```/g)]; const c = blocks.length ? blocks[blocks.length - 1][1].trim() : ''; return c ? { name: c.split(/\s+/)[0].slice(0, 40), args: c } : null; };
// a tool result that reports a failure. The closing \b belongs to the word markers only: after "Error:" or "error:"
// comes a space, and a word boundary between ':' and ' ' never holds, so "error: pathspec …" (git) or "Error: File …"
// would not count
const TOOL_ERROR = /\b(?:Traceback\b|Error:|error:|command not found\b|No such file\b)/;
const outcomeOf = row => { for (const k of ['resolved', 'target', 'success', 'solved']) if (typeof row[k] === 'boolean') return row[k] ? 'success' : 'failure'; return undefined; };

export function trajectories(input, { harness = 'trajectories', stepGapS = 20, t0 = 1_800_000_000, model = null } = {}) {
  const rows = rowsOf(input), calls = [], requests = [];
  rows.forEach((row, ri) => {
    const msgs = messagesOf(row); if (!msgs.length) return;
    const session = String(row.instance_id ?? row.traj_id ?? row.uuid ?? row.id ?? `traj-${ri}`) + (row.instance_id && (row.traj_id || row.model_name) ? `#${ri}` : '');
    const m = row.model ?? row.model_name ?? model, tools = Array.isArray(row.tools) ? row.tools : typeof row.tools === 'string' && row.tools.trim().startsWith('[') ? JSON.parse(row.tools) : null;
    const toolTok = tools ? estTokens(tools) : 0, outcome = outcomeOf(row);
    let prevIn = 0, prevOut = 0, prevPrefix = null, k = 0, t = t0 + ri * 3600;
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].role !== 'assistant' || i === 0) continue;
      const before = msgs.slice(0, i), a = msgs[i];
      const reqMsgs = before.map(x => ({ role: x.role, content: x.content }));
      const input = toolTok + estTokens(reqMsgs), output = Math.max(1, estTokens(a.content) + (a.toolCalls ? estTokens(a.toolCalls) : 0));
      // an ideal prefix cache holds the previous request and its answer, if this request starts with them
      const prefix = H(JSON.stringify(reqMsgs.slice(0, prevPrefix ? prevPrefix.n : 0)));
      const cached = prevPrefix && prefix === prevPrefix.h ? Math.min(input, prevIn + prevOut) : 0;
      // what the agent did with this answer, and how big the result was (the next tool or user message)
      const results = []; for (let j = i + 1; j < msgs.length && msgs[j].role !== 'assistant'; j++) if (msgs[j].role === 'tool' || msgs[j].role === 'user') results.push(msgs[j]);
      const acts = a.toolCalls || [commandOf(a.content)].filter(Boolean);
      const toolCalls = acts.map((x, n) => ({ name: x.name, id: `${session}-${k}-${n}`, argHash: H(String(x.args)), resultTokens: results[n] ? estTokens(results[n].content) : results.length && n === acts.length - 1 ? estTokens(results.slice(n).map(r => r.content).join('\n')) : 0,
        error: results[n] ? TOOL_ERROR.test(results[n].content.slice(0, 2000)) : false }));
      calls.push(call({ t, harness, session, id: `${session}-${k}`, model: m, input, cacheRead: cached, cacheWrite: input - cached, output, toolCalls, outcome,
        toolsOffered: tools ? tools.map(x => x.name || (x.function && x.function.name) || '?') : undefined, toolDefTokens: toolTok || undefined, source: 'trajectory' }));
      requests.push({ t, session, request: Object.assign({ model: m, messages: reqMsgs }, tools ? { tools } : {}) });
      prevIn = input; prevOut = output; prevPrefix = { n: i + 1, h: H(JSON.stringify([...reqMsgs, { role: 'assistant', content: a.content }])) };
      k++; t += stepGapS;
    }
  });
  return { calls, requests };
}
// strict: the dataset's own marks; loose (tried after every other format): any row that opens with a message list
export const looksLikeTrajectories = (head, loose = false) => /"trajectory"\s*:\s*\[\s*\{|"rows"\s*:\s*\[\s*\{\s*"row_idx"/.test(head) || (/"messages"\s*:/.test(head) && /"(resolved|instance_id|traj_id|exit_status)"\s*:/.test(head))
  || (loose && /^\s*\[?\s*\{[^\n]{0,200}"messages"\s*:\s*(\[\s*\{\s*"role"|"\[)/.test(head));
