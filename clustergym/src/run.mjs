// Runs agents on tasks in containers, several at a time, and grades them. One try is three containers on a private
// network without internet: the agent, the simulator, and the model proxy, which alone can reach the provider.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS } from './agents.mjs';
import { build, TASKS } from './tasks/index.mjs';
import { SHIMS } from './server.mjs';
import { prompt } from './prompt.mjs';
import { PRICES } from './pricing.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// runs a program without a shell; resolves to { code, out, err }
export function sh(cmd, args, { input, env, timeout = 120000 } = {}) {
  return new Promise(ok => {
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = '';
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.stdout.on('data', d => { out += d; }); p.stderr.on('data', d => { err += d; }); p.stdin.on('error', () => {}); p.stdin.end(input || '');
    p.on('error', e => { clearTimeout(t); ok({ code: 127, out, err: e.message }); }); p.on('close', code => { clearTimeout(t); ok({ code: code ?? 137, out, err }); });
  });
}
const must = async (...a) => { const r = await sh(...a); if (r.code) throw new Error(`${a[0]} ${a[1].slice(0, 3).join(' ')}: ${(r.err || r.out).trim().slice(-600)}`); return r.out.trim(); };
const call = (box, port, url, token, body = {}, method = 'POST') => must('docker', ['exec', '-i', box, 'node', '--input-type=module', '-e', `let b='';for await(const c of process.stdin)b+=c;const r=await fetch('http://localhost:${port}${url}',{method:'${method}',headers:{authorization:'Bearer ${token}'}${method === 'POST' ? ',body:b' : ''}});process.stdout.write(await r.text())`], { input: JSON.stringify(body) }).then(JSON.parse);

export async function images({ tag = 'local', log = () => {}, args = [] } = {}) {
  const out = {};
  for (const t of ['sim', 'agent']) { out[t] = `clustergym-${t}:${tag}`; log(`building ${out[t]}`); await must('docker', ['build', '-q', '--target', t, '-t', out[t], '-f', path.join(ROOT, 'docker/Dockerfile'), '--build-arg', `SHIMS=${SHIMS.join(' ')}`, ...args, ROOT], { timeout: 1200000 }); }
  return out;
}

export async function one({ agent, model, task, seed, trial, img, out, cap, dry, minutes = 30 }) {
  const A = AGENTS[agent], id = `cg-${randomBytes(5).toString('hex')}`, token = randomBytes(24).toString('hex'), dir = path.join(out, 'tries', `${agent}-${task}-${trial}`), box = k => `${id}-${k}`, started = Date.now();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'prompt.txt'), prompt(build(task, seed).brief)); fs.chmodSync(path.join(dir, 'prompt.txt'), 0o644);
  fs.writeFileSync(path.join(dir, 'start.sh'), `${A.setup ? `${A.setup(model)}\n` : ''}${A.run(model)}\n`); fs.chmodSync(path.join(dir, 'start.sh'), 0o644);
  const E = o => Object.entries(o).flatMap(([k, v]) => ['-e', `${k}=${v}`]), lock = ['--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=512', '--memory=2g'];
  try {
    await must('docker', ['network', 'create', '--internal', id]);
    await must('docker', ['run', '-d', '--name', box('sim'), '--network', id, '--network-alias', 'sim', ...lock, ...E({ TOKEN: token }), img.sim, 'tools/clustergym.mjs', 'serve', '--task', task, '--seed', String(seed)]);
    // the proxy starts on the ordinary network, so that it can reach the provider, and then joins the private one.
    // The key is passed by name: its value never shows in a process list.
    await must('docker', ['run', '-d', '--name', box('model'), '--network', dry ? id : 'bridge', ...(dry ? ['--network-alias', 'model'] : []), ...lock, ...E({ PROVIDER: A.provider, MODEL: model, CAP: cap, TOKEN: token, MOCK: dry ? 1 : 0 }), ...(dry ? [] : ['-e', 'API_KEY']), img.sim, 'src/proxy.mjs'], { env: dry ? {} : { API_KEY: process.env[A.key] } });
    if (!dry) await must('docker', ['network', 'connect', '--alias', 'model', id, box('model')]);
    for (let i = 0; ; i++) { try { await call(box('sim'), 8070, '/brief', token); await call(box('model'), 8080, '/usage', token, {}, 'GET'); break; } catch (e) { if (i > 20) throw e; await new Promise(r => setTimeout(r, 300)); } }
    const r = await sh('docker', ['run', '--name', box('agent'), '--network', id, ...lock, ...E(A.env(model)), '-v', `${path.resolve(dir, 'prompt.txt')}:/tmp/prompt.txt:ro`, '-v', `${path.resolve(dir, 'start.sh')}:/tmp/start.sh:ro`, img.agent, 'bash', '/tmp/start.sh'], { timeout: minutes * 60000 });
    if (r.code === 137) await sh('docker', ['kill', box('agent')]);
    fs.writeFileSync(path.join(dir, 'agent.log'), `${r.out}\n${r.err}`);
    const use = await call(box('model'), 8080, '/usage', token, {}, 'GET'), g = await call(box('sim'), 8070, '/grade', token), log = await call(box('sim'), 8070, '/log', token);
    fs.writeFileSync(path.join(dir, 'commands.json'), JSON.stringify(log, null, 1)); fs.writeFileSync(path.join(dir, 'grade.json'), JSON.stringify(g, null, 1));
    // not a result about the agent: its program never reached a model, the provider failed, or the run's money ran out
    const invalid = !use.used.requests ? 'the agent made no model call' : use.stopped ? `the try reached its limit of $${cap}` : !log.report && use.errors.length ? `the model provider failed (${use.errors.at(-1)})` : null;
    return { agent, model, task, seed, trial, dry: !!dry, pass: g.pass, checks: g.checks, invalid, commands: g.detail.commands, tokens: use.used, usd: use.usd, bytes: use.bytes, asked: use.asked, seconds: Math.round((Date.now() - started) / 1000), exit: r.code };
  } finally { await sh('docker', ['rm', '-f', box('agent'), box('model'), box('sim')]); await sh('docker', ['network', 'rm', id]); }
}

// Every agent gets the same seeds: try N of a task is the same cluster for all of them.
export const plan = ({ agents, tasks = Object.keys(TASKS), trials = 5, seed0 = 101 }) => Array.from({ length: trials }, (_, k) => tasks.flatMap(task => agents.map(a => ({ ...a, task, trial: k + 1, seed: seed0 + k })))).flat();
export const key = x => `${x.agent}|${x.model}|${x.task}|${x.seed}|${x.trial}`;
export const load = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);

// Runs the plan. Money is reserved before a try starts (its own limit), so the total can't pass `budget` by more than
// the one answer each running try may have in flight. Finished tries are kept, and a second run carries on.
export async function runAll(todo, { out, img, budget, cap, parallel = 4, dry, log = console.log, run = one }) {
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, 'results.jsonl'), old = load(file); if (old.some(r => !!r.dry !== !!dry)) throw new Error(`${out} holds ${dry ? 'paid' : 'dry-run'} results; use another --out`);
  const done = new Map(old.filter(r => !r.invalid).map(r => [key(r), r])); let spent = old.reduce((s, r) => s + (r.usd || 0), 0), held = 0, halted = null, fails = 0;
  const queue = todo.filter(x => !done.has(key(x))), results = [...done.values()];
  log(`${todo.length} tries, ${todo.length - queue.length} done already${dry ? '' : `, $${spent.toFixed(2)} spent so far of $${budget}`}`);
  const worker = async () => {
    while (queue.length && !halted) {
      if (!dry && spent + held + cap > budget) { if (!held) { halted = `the next try could pass the budget of $${budget}`; return; } await new Promise(r => setTimeout(r, 500)); continue; }
      const x = queue.shift(); held += cap; let r;
      try { r = await run({ ...x, img, out, cap, dry }); } catch (e) { r = { ...x, dry: !!dry, pass: false, checks: {}, invalid: e.message, usd: cap, tokens: null }; } // unknown cost: count the whole limit
      held -= cap; spent += r.usd || 0; fs.appendFileSync(file, JSON.stringify(r) + '\n');
      if (r.invalid) { fails++; if (fails >= 5) halted = `5 tries in a row did not count: ${r.invalid}`; } else { fails = 0; results.push(r); }
      log(`${r.invalid ? 'void' : r.pass ? 'pass' : 'FAIL'}  ${r.agent.padEnd(12)} ${r.task.padEnd(16)} try ${r.trial}${r.usd ? `  $${r.usd.toFixed(2)}` : ''}${r.invalid ? `  ${r.invalid}` : r.pass ? '' : `  (${Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k).join(', ')})`}`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, worker));
  return { results, spent, halted, missing: todo.length - results.length };
}
export function checkReady(agents, { dry, env = process.env } = {}) {
  const bad = [];
  for (const { agent, model } of agents) { if (!AGENTS[agent]) { bad.push(`no agent "${agent}" (one of ${Object.keys(AGENTS).join(', ')})`); continue; } if (!PRICES[model]) bad.push(`no published price for ${model} in src/pricing.mjs`); if (!dry && !env[AGENTS[agent].key]) bad.push(`${agent} needs ${AGENTS[agent].key} in the environment`); }
  return bad;
}
