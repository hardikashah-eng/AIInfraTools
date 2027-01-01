// A stand-in for the three providers' APIs for dry runs. It asks the simulator for the next command of the reference
// solution and returns it as a call to the agent's own shell tool, so everything but the model is really exercised:
// the agent program, its container, the command client, the report and the grader.
const hint = async (sim, token, output) => (await (await fetch(`${sim}/hint`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ output }) })).json()).command;
const text = x => (typeof x === 'string' ? x : Array.isArray(x) ? x.map(y => y.text ?? y.output ?? '').join('\n') : x == null ? '' : JSON.stringify(x));
// the output of the last tool call in a request; undefined when the conversation has none yet
const LAST = {
  anthropic: b => { const c = b.messages?.at(-1)?.content, r = Array.isArray(c) ? c.filter(x => x.type === 'tool_result').at(-1) : null; return r ? text(r.content) : undefined; },
  openai: b => { const r = (Array.isArray(b.input) ? b.input : []).filter(x => /_output$/.test(x.type || '')).at(-1); return r ? text(r.output) : undefined; },
  google: b => { const r = (b.contents?.at(-1)?.parts || []).filter(p => p.functionResponse).at(-1); return r ? text(r.functionResponse.response?.output ?? r.functionResponse.response) : undefined; },
};
const TOOLS = { anthropic: b => (b.tools || []).map(t => t.name), openai: b => [...(b.tools || []), ...(Array.isArray(b.input) ? b.input : []).filter(x => x.type === 'additional_tools').flatMap(x => x.tools || [])].flatMap(t => (t.tools || [t]).map(x => x.name || x.type)), google: b => (b.tools || []).flatMap(t => (t.functionDeclarations || []).map(f => f.name)) };
const SHELL = { anthropic: ['Bash'], openai: ['exec_command', 'shell_command', 'shell', 'exec'], google: ['run_shell_command'] };
const ARGS = { Bash: c => ({ command: c, description: 'next step' }), exec_command: c => ({ cmd: c }), shell_command: c => ({ command: c }), shell: c => ({ command: ['bash', '-lc', c] }), // Codex's code mode: the tool takes a script that calls the shell
  exec: c => `const r = await tools.exec_command({ cmd: ${JSON.stringify(c)} }); text(typeof r === 'string' ? r : r.output);`, run_shell_command: c => ({ command: c, description: 'next step' }) };

let n = 0;
export async function answer(provider, { url, body, res, sim, token, model }) {
  let b; try { b = JSON.parse(body.toString() || '{}'); } catch { b = {}; }
  const json = o => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (/count_tokens|countTokens/.test(url)) return json({ input_tokens: Math.round(body.length / 4), totalTokens: Math.round(body.length / 4) });
  if (/\/models(\?|$)/.test(url)) return json({ object: 'list', data: [], models: [] });
  const names = TOOLS[provider](b), tool = SHELL[provider].find(t => names.includes(t)), cmd = tool ? await hint(sim, token, LAST[provider](b)) : null, id = `call_${++n}`, size = Math.round(body.length / 4);
  const ev = (type, d) => `${type ? `event: ${type}\n` : ''}data: ${JSON.stringify(d)}\n\n`;
  const stream = s => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(s); };
  if (provider === 'anthropic') {
    const block = cmd ? { type: 'tool_use', id: `toolu_${id}`, name: tool, input: ARGS[tool](cmd) } : { type: 'text', text: 'done' }, stop = cmd ? 'tool_use' : 'end_turn', use = { input_tokens: size, output_tokens: 1 };
    const msg = { id: `msg_${id}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: use };
    if (!b.stream) return json({ ...msg, content: [block], stop_reason: stop });
    return stream(ev('message_start', { type: 'message_start', message: msg }) + ev('content_block_start', { type: 'content_block_start', index: 0, content_block: cmd ? { ...block, input: {} } : { type: 'text', text: '' } }) + ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: cmd ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: 'done' } }) + ev('content_block_stop', { type: 'content_block_stop', index: 0 }) + ev('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } }) + ev('message_stop', { type: 'message_stop' }));
  }
  if (provider === 'openai') {
    const item = cmd && tool === 'exec' ? { type: 'custom_tool_call', id: `ctc_${id}`, call_id: id, name: tool, input: ARGS.exec(cmd), status: 'completed' } : cmd ? { type: 'function_call', id: `fc_${id}`, call_id: id, name: tool, arguments: JSON.stringify(ARGS[tool](cmd)), status: 'completed' } : { type: 'message', id: `msg_${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'done', annotations: [] }] };
    const r = { id: `resp_${id}`, object: 'response', model, status: 'in_progress', output: [] }, end = { ...r, status: 'completed', output: [item], usage: { input_tokens: size, input_tokens_details: { cached_tokens: 0 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: size + 20 } };
    if (!b.stream) return json(end);
    return stream(ev('response.created', { type: 'response.created', response: r }) + ev('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item }) + ev('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }) + ev('response.completed', { type: 'response.completed', response: end }));
  }
  const out = { candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [cmd ? { functionCall: { id, name: tool, args: ARGS[tool](cmd) } } : { text: 'done' }] } }], usageMetadata: { promptTokenCount: size, candidatesTokenCount: 20, totalTokenCount: size + 20 }, modelVersion: model };
  return /alt=sse/.test(url) ? stream(ev('', out)) : json(/alt/.test(url) ? [out] : out);
}
