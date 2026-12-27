// Every CLI command is reached over MCP (a typed tool or run_command) or excluded with a reason: the commands are read
// from each tool's --help, so a new command fails here until mcp/catalog.mjs classes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TOOLS as CLI } from '../bin/aiinfra.mjs';
import { CATALOG, RUNNABLE, runArgv } from '../mcp/catalog.mjs';
import { INFERENCE, installed } from '../mcp/inference.mjs';
import { TOOLS } from '../mcp/server.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const help = (tool, args = ['--help']) => { const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'aiinfra.mjs'), tool, ...args], { encoding: 'utf8' }); return (r.stdout || '') + (r.stderr || ''); };
const pick = (text, re, prefix) => [...new Set([...text.matchAll(re)].map(m => [prefix, ...m.slice(1).filter(Boolean)].join(' ')))];

const FROM_HELP = () => [
  ...pick(help('fleetops'), /^\s+fleetops ([a-z][a-z-]*)(?: ([a-z][a-z-]*(?:\|[a-z-]+)*))?/gm, 'fleetops'),
  ...pick(help('gpu-health'), /^\s+gpu-health ([a-z][a-z-]*)(?: (list|approve|reject|execute))?/gm, 'gpu-health'),
  ...pick(help('harness-ledger'), /^\s+harness-ledger ([a-z][a-z-]*)/gm, 'harness-ledger'),
  ...pick(help('ledger'), /^\s+gpu-ledger ([a-z][a-z-]*)(?: (k8s|slurm|opencost|csv|aws-cur|gcp-billing|focus|acme|maas|philly))?/gm, 'ledger'),
  ...pick(help('agentic'), /tools\/agentic\.mjs ([a-z]+)/gm, 'agentic'),
  ...pick(help('fleetscope'), /tools\/fleetscope\.mjs ([a-z]+)/gm, 'fleetscope'),
  ...pick(help('hybrid'), /aiinfra hybrid ([a-z][a-z-]*)/gm, 'hybrid'),
  ...pick(help('enterprise'), /aiinfra enterprise ([a-z]+)/gm, 'enterprise'),
  ...pick(help('workload-profile'), /workload-profile\.mjs ([a-z]+)/gm, 'workload-profile'),
];

test('every command in every tool\'s help is classed in mcp/catalog.mjs', () => {
  const cmds = FROM_HELP();
  assert.ok(cmds.length > 120, `read ${cmds.length} commands from the help texts`);
  const missing = cmds.filter(c => !(c in CATALOG));
  assert.deepEqual(missing, [], 'add these to mcp/catalog.mjs: a typed tool, run_command, or excluded with a reason');
});

test('every CLI tool is classed; every class points at something real', () => {
  const tops = new Set(Object.keys(CATALOG).map(k => k.split(' ')[0]));
  for (const t of Object.keys(CLI)) assert.ok(tops.has(t), `bin/aiinfra.mjs tool ${t} is not in mcp/catalog.mjs`);
  const names = new Set(TOOLS.map(t => t.name));
  for (const [k, v] of Object.entries(CATALOG)) {
    // aiinfra inference arrives with its own PRs (inference-ops/); until then it has no CLI entry
    if (k === 'inference' && !CLI.inference) continue;
    assert.ok(CLI[k.split(' ')[0]], `${k}: no such CLI tool`);
    if (typeof v === 'string') assert.ok(names.has(v), `${k}: no MCP tool ${v}`);
    else assert.ok(v.excluded && v.excluded.length > 10, `${k}: excluded without a reason`);
  }
  for (const c of installed()) assert.ok(INFERENCE[c], `aiinfra inference ${c} has no typed MCP tool in mcp/inference.mjs`);
});

test('run_command reaches only read-only commands, and refuses flags that record, send or act', () => {
  // calibrate apply writes multipliers into a FleetScope graph file (--out), not into a cluster; shadow watch is a
  // one-shot comparison with a saved baseline, not a loop
  const ok = new Set(['fleetops calibrate apply', 'fleetops shadow watch']);
  for (const c of RUNNABLE.filter(x => !ok.has(x))) assert.doesNotMatch(c, / (deploy|delete|inject|approve|reject|execute|apply|advance|send|page|serve|watch|gameday)$/, c);
  assert.deepEqual(runArgv('fleetops tune verify', ['--before', '7d']), ['fleetops', 'tune', 'verify', '--before', '7d']);
  assert.deepEqual(runArgv('  live-twin   ', ['--sample']), ['live-twin', '--sample']);
  assert.throws(() => runArgv('fleetops serving deploy'), /not a command/);
  assert.throws(() => runArgv('fleetops admit check', ['n', '--record']), /refused/);
  assert.deepEqual(runArgv('fleetops data migrate', ['--plan', '--json']), ['fleetops', 'data', 'migrate', '--plan', '--json']);
  assert.throws(() => runArgv('fleetops data migrate', ['--apply']), /refused/, 'an agent can see the upgrade plan, never rewrite the store');
  assert.throws(() => runArgv('harness-ledger lint', ['--slack=https://hooks']), /refused/);
  assert.equal(runArgv('ledger showback', ['--by', 'org', '--to', '2026-01-01']).length, 6, '--by and --to are ordinary options');
});
