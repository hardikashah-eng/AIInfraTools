// The --json commands that agents and scripts depend on, each with the demo data it runs on. scripts/schemas.mjs
// runs them to write or check schemas/<id>.schema.json. A command's setup returns what its args need.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const COMMANDS = [
  { id: 'sizer.list', usage: '--list', tool: 'sizer', args: () => ['--list', '--json'] },
  { id: 'sizer.plan', usage: '--model M --gpu G', tool: 'sizer', args: () => ['--model', 'llama33-70b', '--gpu', 'H100', '--json'],
    more: [['--model', 'deepseek-v3', '--gpu', 'B200', '--json'], ['--model', 'llama31-8b', '--gpu', 'L40S', '--json']] },
  { id: 'sizer.compare', usage: '--model M --compare G1,G2,…', tool: 'sizer', args: () => ['--model', 'llama33-70b', '--compare', 'B200,H200,H100,MI300X', '--json'] },
  { id: 'fleetscope.templates', usage: 'templates', tool: 'fleetscope', args: () => ['templates', '--json'] },
  { id: 'fleetscope.run', usage: 'run --template T', tool: 'fleetscope', args: () => ['run', '--template', 'burst', '--json'], more: [['run', '--template', 'xpd', '--json']] },
  { id: 'fleetscope.ask', usage: 'ask "QUESTION" --template T', tool: 'fleetscope', args: c => ['ask', 'What if the cloud link drops to 25 Gbps and traffic doubles?', '--template', 'xpd', '--json', '-o', path.join(c.dir, 'edited.json')] },
  { id: 'gpu-health.analyze', usage: 'analyze --samples F --jobs F --state DIR', tool: 'gpu-health',
    setup: c => [['gpu-health', 'demo', '--out', path.join(c.dir, 'g')]],
    args: c => ['analyze', '--samples', path.join(c.dir, 'g/data/samples.jsonl'), '--jobs', path.join(c.dir, 'g/data/jobs.json'), '--state', path.join(c.dir, 'gs'), '--json'] },
  { id: 'gpu-health.flakiness', usage: 'flakiness --state DIR', tool: 'gpu-health', setup: c => [['gpu-health', 'demo', '--out', path.join(c.dir, 'g')]], args: c => ['flakiness', '--state', path.join(c.dir, 'g/state'), '--json'] },
  { id: 'ledger.report', usage: 'report --usage F --config F --format json', tool: 'ledger', setup: c => [['ledger', 'demo', '--out', path.join(c.dir, 'l')]],
    args: c => ['report', '--usage', path.join(c.dir, 'l/usage.jsonl'), '--config', path.join(c.dir, 'l/ledger.json'), '--by', 'org,team', '--format', 'json'] },
  { id: 'ledger.insights', usage: 'insights --usage F --config F', tool: 'ledger', setup: c => [['ledger', 'demo', '--out', path.join(c.dir, 'l')]],
    args: c => ['insights', '--usage', path.join(c.dir, 'l/usage.jsonl'), '--config', path.join(c.dir, 'l/ledger.json'), '--json'] },
  { id: 'fleetops.rca.diagnose', usage: 'rca diagnose --symptom S --from T --to T', tool: 'fleetops', setup: c => [['fleetops', 'demo', '--store', path.join(c.dir, 'f'), '--json']],
    args: (c, s) => { const i = s[0].demo.incident; return ['rca', 'diagnose', '--symptom', i.symptom, '--from', String(i.from), '--to', String(i.to), '--store', path.join(c.dir, 'f'), '--json']; } },
  { id: 'fleetops.serving.fit', usage: 'serving fit --gpu G --nodes N …', tool: 'fleetops', args: () => ['serving', 'fit', '--gpu', 'H100', '--nodes', '2', '--isl', '2000', '--osl', '400', '--ttft', '2', '--tpot', '0.05', '--json'] },
  { id: 'fleetops.serving.capacity', usage: 'serving capacity --model M --gpu G --nodes N …', tool: 'fleetops', args: () => ['serving', 'capacity', '--model', 'llama33-70b', '--gpu', 'H100', '--nodes', '2', '--isl', '2000', '--osl', '400', '--ttft', '2', '--tpot', '0.05', '--json'] },
  { id: 'fleetops.power.report', usage: 'power report --budgets F --from T --to T', tool: 'fleetops', setup: c => [['fleetops', 'power', 'demo', '--store', path.join(c.dir, 'p'), '--json']],
    args: (c, s) => ['power', 'report', '--budgets', s[0].demo.budgets, '--from', String(s[0].demo.from), '--to', String(s[0].demo.to), '--store', path.join(c.dir, 'p'), '--json'] },
  { id: 'fleetops.power.plan', usage: 'power plan --budgets F --from T --to T', tool: 'fleetops', setup: c => [['fleetops', 'power', 'demo', '--store', path.join(c.dir, 'p'), '--json']],
    args: (c, s) => ['power', 'plan', '--budgets', s[0].demo.budgets, '--from', String(s[0].demo.from), '--to', String(s[0].demo.to), '--store', path.join(c.dir, 'p'), '--out', path.join(c.dir, 'plan.json'), '--json'] },
  { id: 'fleetops.shadow.compare', usage: 'shadow compare --baseline SEL --candidate SEL', tool: 'fleetops', setup: c => [['fleetops', 'shadow', 'demo', '--store', path.join(c.dir, 's'), '--json']],
    args: c => ['shadow', 'compare', '--baseline', 'variant=baseline', '--candidate', 'variant=candidate', '--store', path.join(c.dir, 's'), '--json'] },
  { id: 'fleetops.shadow.prom', usage: 'shadow prom --prom URL --baseline M --candidate M', tool: 'fleetops', args: c => ['shadow', 'prom', '--demo', '--store', path.join(c.dir, 's'), '--json'] },
  // `true` stands in for kubectl: the canary is started for real (state written) without a cluster
  { id: 'fleetops.shadow.canary', usage: 'shadow canary status --name N', tool: 'fleetops',
    setup: c => [['fleetops', 'shadow', 'canary', 'start', '--name', 'chat', '--namespace', 'llm', '--group', 'chat', '--baseline', 'chat-v1', '--candidate', 'chat-v2', '--live', '--kubectl', 'true', '--store', path.join(c.dir, 's'), '--json']],
    args: c => ['shadow', 'canary', 'status', '--name', 'chat', '--store', path.join(c.dir, 's'), '--json'] },
  { id: 'harness-ledger.advise', usage: 'advise PATH… --goal ttft|tpot|e2e|cost|gpus|throughput [--apply IDS] [--model M --gpu G]', tool: 'harness-ledger',
    args: () => ['advise', '--demo', '--goal', 'ttft', '--json'],
    more: [['advise', '--demo', '--goal', 'cost', '--apply', 'prompt-layout,cache-lifetime', '--fail-if', 'ttft>+5%', '--json'], ['advise', '--demo', '--self-host', '--goal', 'tpot', '--apply', 'spec-decode', '--json'], ['advise', '--demo', '--self-host', '--goal', 'gpus', '--gpu-rate', '2.5', '--json']] },
  { id: 'harness-ledger.assess', usage: 'assess PATH… [--goals ttft,cost] [--requests F] [--engine-metrics F|URL] [--model M --gpu G]', tool: 'harness-ledger',
    args: () => ['assess', '--demo', '--json'], more: [['assess', '--demo', '--self-host', '--goals', 'ttft,tpot,cost', '--json']] },
  { id: 'harness-ledger.suggest', usage: 'suggest PATH… --no-state [--goals ttft,cost] [--model M --gpu G]', tool: 'harness-ledger',
    args: () => ['suggest', '--demo', '--no-state', '--json'], more: [['suggest', '--demo', '--self-host', '--no-state', '--goals', 'ttft,tpot', '--json']] },
  { id: 'aiinfra.report', usage: 'report --store DIR --model M --gpu G [--harness PATH]', tool: 'report', args: () => ['--demo', '--json'],
    more: [['--store', path.join(ROOT, 'no-such-store'), '--json'], ['--store', path.join(ROOT, 'no-such-store'), '--model', 'llama33-70b', '--gpu', 'H100', '--harness', 'demo', '--json']] },
  { id: 'harness-ledger.economics', usage: 'economics PATH… [--outcomes F] [--self-host-model M --gpu G]', tool: 'harness-ledger',
    args: () => ['economics', '--demo', '--days', '30', '--self-host-model', 'qwen3-32b', '--gpu', 'H100', '--gpu-rate', '2', '--json'], more: [['economics', '--demo', '--days', '30', '--self-host-model', 'deepseek-v3', '--gpu', 'H200', '--gpu-rate', '3', '--json'], ['economics', '--demo', '--days', '30', '--self-host-model', 'deepseek-v3', '--gpu', 'B200', '--tasks-per-day', '20000', '--kv-offload', '--json'], ['economics', '--demo', '--json'], ['economics', path.join(ROOT, 'harness-ledger/tests/fixtures'), '--days', '30', '--self-host-model', 'qwen3-32b', '--gpu', 'H100', '--gpu-rate', '2', '--json'], ['economics', '--demo', '--days', '30', '--opencost', path.join(ROOT, 'harness-ledger/tests/fixtures/opencost-inference-total.json'), '--opencost-model', 'Qwen/Qwen3-32B', '--json']] },
  { id: 'fix-skew.demo', usage: '--demo', tool: 'fix-skew', args: () => ['--demo', '--json'] },
];
