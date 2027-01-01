#!/usr/bin/env node
// clustergym: list, check, play, run. See README.md.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { HARDER, TASKS, build } from '../src/tasks/index.mjs';
import { AGENTS } from '../src/agents.mjs';
import { serve, session } from '../src/server.mjs';
import { play, grade, reference } from '../src/grade.mjs';
import { prompt } from '../src/prompt.mjs';
import { estimate } from '../src/estimate.mjs';
import { PRICES } from '../src/pricing.mjs';
import { checkReady, images, load, plan, runAll } from '../src/run.mjs';
import { markdown, summarize } from '../src/report.mjs';

const HELP = `clustergym: 20 graded GPU cluster failures for testing operations agents

  clustergym list                         the 20 tasks and 4 harder ones: the trap and the fleetops rule of each
  clustergym check [--seeds 5]            the reference solution of every task passes its grader
  clustergym play TASK [--seed 1]         try a task yourself; "submit FILE" ends it, Ctrl-D gives up and grades
  clustergym run                          show the plan and its cost, and start nothing
  clustergym run --dry-run                the whole harness with a scripted model: needs Docker, no keys, costs nothing
  clustergym run --spend 400              the real run: calls paid model APIs, never past this many dollars
      --agents claude-code=claude-opus-5-6,codex=gpt-6.3-astra,gemini-cli=gemini-4-neon
      --trials 5  --tasks a,b  --parallel 4  --try-limit 4 (dollars for one try)  --out results/NAME
  clustergym report --out results/NAME    the results so far

A run that stops carries on where it was when started again with the same --out.
Exit codes: 0 done, 1 something failed, 2 usage or not ready, 3 stopped before the end.`;
const die = (m, code = 2) => { console.error(m); process.exit(code); };
const [cmd, ...rest] = process.argv.slice(2);
const str = { type: 'string' }, opt = (() => { try { return parseArgs({ args: rest, allowPositionals: true, options: { seeds: str, seed: str, task: str, agents: str, trials: str, tasks: str, parallel: str, spend: str, 'try-limit': str, out: str, 'dry-run': { type: 'boolean' }, 'build-arg': { type: 'string', multiple: true }, network: str } }); } catch (e) { return die(e.message); } })();
const o = opt.values, num = (k, d, { min = 1, int = true } = {}) => { if (o[k] == null) return d; const v = Number(o[k]); if (!Number.isFinite(v) || v < min || (int && !Number.isInteger(v))) die(`--${k} needs a ${int ? 'whole ' : ''}number of at least ${min}`); return v; };
const taskName = t => (Object.hasOwn({ ...TASKS, ...HARDER }, t || '') ? t : die(`no task "${t}" (clustergym list)`));

if (!cmd || cmd === 'help' || cmd === '--help') console.log(HELP);
else if (cmd === 'list') for (const [n, t] of Object.entries({ ...TASKS, ...HARDER })) console.log(`${n.padEnd(16)} ${t.area.padEnd(9)} ${(t.rule || '-').padEnd(18)} ${t.trap}`);
else if (cmd === 'check') {
  const seeds = num('seeds', 5); let ok = 0, n = 0;
  for (const t of Object.keys({ ...TASKS, ...HARDER })) for (let s = 1; s <= seeds; s++) { const x = build(t, s); play(x); const g = grade(x, reference(x)); n++; if (g.pass) ok++; else console.log(`FAIL ${t} seed ${s}: ${Object.entries(g.checks).filter(([, v]) => !v).map(([k]) => k).join(', ')}`); }
  console.log(`${ok} of ${n} reference solutions pass`); process.exitCode = ok === n ? 0 : 1;
} else if (cmd === 'serve') {
  if (!process.env.TOKEN) die('serve needs TOKEN in the environment');
  await serve({ task: taskName(o.task), seed: num('seed', 1), token: process.env.TOKEN });
} else if (cmd === 'play') {
  const s = session(taskName(opt.positionals[0]), num('seed', 1)), rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: 'ops> ' });
  console.log(prompt(s.task.brief)); rl.prompt();
  for await (const line of rl) { if (line.trim()) { let r; const m = /^\s*submit\s+(\S+)/.exec(line); if (m) { let t = ''; try { t = fs.readFileSync(m[1], 'utf8'); } catch (e) { console.log(e.message); rl.prompt(); continue; } r = s.submit(t); } else r = s.shell(line.trim()); if (r.out) console.log(r.out); if (r.err) console.log(r.err); if (s.task.w.submitted) break; } rl.prompt(); }
  rl.close(); console.log(JSON.stringify(s.grade(), null, 2));
} else if (cmd === 'run' || cmd === 'report') {
  const agents = (o.agents || Object.entries(AGENTS).map(([a, x]) => `${a}=${x.model}`).join(',')).split(',').map(x => { const [agent, model] = x.split('='); return { agent, model: model || AGENTS[agent]?.model }; });
  const dry = !!o['dry-run'], trials = num('trials', 5), tasks = o.tasks ? o.tasks.split(',').map(taskName) : Object.keys(TASKS), cap = num('try-limit', 4, { min: 0.1, int: false }), out = o.out || `results/${dry ? 'dry-run' : 'run'}`;
  const todo = plan({ agents, tasks, trials }), write = rows => { const s = summarize(rows, { planned: todo.length }); fs.writeFileSync(path.join(out, 'REPORT.md'), markdown(s, { dry: dry || rows.some(r => r.dry) })); return s; };
  if (cmd === 'report') { const rows = load(path.join(out, 'results.jsonl')); if (!rows.length) die(`no results in ${out}`); write(rows); console.log(fs.readFileSync(path.join(out, 'REPORT.md'), 'utf8')); process.exit(0); }
  const unknown = checkReady(agents, { dry: true }); if (unknown.length) die(unknown.join('\n'));
  if (!dry) {
    const est = estimate(agents, tasks.length * trials);
    console.log(`${todo.length} tries: ${tasks.length} tasks x ${trials} tries x ${agents.length} agents\n`);
    for (const e of est) console.log(`  ${e.agent.padEnd(12)} ${e.model.padEnd(18)} $${e.low.toFixed(0).padStart(4)} to $${e.high.toFixed(0)}   (${PRICES[e.model].source})`);
    console.log(`  ${'total'.padEnd(31)} $${est.reduce((s, e) => s + e.low, 0).toFixed(0).padStart(4)} to $${est.reduce((s, e) => s + e.high, 0).toFixed(0)}   estimate, see docs/RESULTS.md\n`);
    if (o.spend == null) { console.log('Nothing was started. Add --spend DOLLARS to run it for real, or --dry-run to try the harness for free.'); process.exit(0); }
    const bad = checkReady(agents); if (bad.length) die(bad.join('\n'));
  }
  const budget = dry ? 0 : num('spend', 0, { min: cap, int: false });
  let img; try { img = await images({ log: console.log, args: [...(o['build-arg'] || []).flatMap(x => ['--build-arg', x]), ...(o.network ? ['--network', o.network] : [])] }); } catch (e) { die(`Docker is needed to run agents.\n${e.message}`); }
  const r = await runAll(todo, { out, img, budget, cap, parallel: num('parallel', 4), dry });
  const s = write(r.results); console.log(`\n${fs.readFileSync(path.join(out, 'REPORT.md'), 'utf8')}`);
  if (r.halted) console.log(`Stopped early: ${r.halted}`);
  process.exitCode = r.missing ? 3 : dry && s.all.rate < 1 ? 1 : 0;
} else die(`unknown command "${cmd}"\n\n${HELP}`);
