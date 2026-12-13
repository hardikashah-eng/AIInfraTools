#!/usr/bin/env node
// aiinfra up: the whole stack in one command, where you are. With no target it looks at this machine: a reachable
// Kubernetes cluster (kubectl's current context) gets the Helm chart (fleetops, Grafana, the pages, the metrics
// collector, a node agent on every GPU node, and fleetops reading the cluster's nodes, pods, events and DRA objects);
// otherwise Docker gets the single-machine stack plus a collector and node agent for this machine. Then `aiinfra
// doctor` checks that every signal is arriving. Everything after the target goes to deploy/cloud/up.sh.
//
//   aiinfra up [gcp|aws|azure|k8s|vm] [--hub URL --hub-token T] [--site NAME] [--expose …] [--dry-run] [--detect]
//   aiinfra up … --plan [FILE]     write down what it would do (bin/plan.mjs) and stop
//   aiinfra up --from-plan FILE    run exactly that plan, if the chart, values files and context are as reviewed
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as Plan from './plan.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TARGETS = ['gcp', 'aws', 'azure', 'k8s', 'vm'];
const USAGE = `aiinfra up [TARGET] [options]: AIInfraTools on this cluster or machine, in one command

  TARGET   k8s (the cluster kubectl points at) · vm (this machine, Docker) · gcp · aws · azure (a new managed cluster)
           none: k8s when kubectl reaches a cluster, else vm when Docker runs, else what to install
  --detect print the target it would pick, and why, and stop (aiinfra scan shows everything it looked at)
  --plan [FILE]       write what it would do (steps, workloads, permissions, egress, billing, undo) to FILE
                      (default aiinfra-plan.json) and stop; aiinfra plan prints the same without writing
  --from-plan FILE    run exactly the reviewed plan; refused if the chart, a values file, kubectl's context or this
                      version changed since, or the plan is over 7 days old
  Options for deploy/cloud/up.sh: --hub URL --hub-token T (this site sends to a hub) · --site NAME · --namespace NS
           --expose private|internal|public · --image-tag TAG · --values FILE · --no-node-agent · --dry-run

Then: aiinfra doctor   (is every signal arriving? It finds fleetops and its token on the cluster or this machine)
`;

const ok = (cmd, args, timeout = 15000) => { const r = spawnSync(cmd, args, { encoding: 'utf8', timeout }); return r.status === 0 ? (r.stdout || '').trim() : null; };
export const probe = {
  has: c => ok('sh', ['-c', `command -v ${c}`]) != null,
  context: () => ok('kubectl', ['config', 'current-context']),
  reaches: () => ok('kubectl', ['version', '--request-timeout=10s'], 20000) != null,
  docker: () => ok('docker', ['info', '--format', '{{.ServerVersion}}'], 20000),
};

// → { target, why } or { target: null, why, next }
export function detect(p = probe) {
  let unreachable = null;
  if (p.has('kubectl')) {
    const ctx = p.context();
    if (ctx && p.reaches()) return { target: 'k8s', why: `kubectl reaches cluster "${ctx}"` };
    unreachable = ctx;
  }
  if (p.has('docker')) {
    const v = p.docker();
    if (v) return { target: 'vm', why: `Docker ${v} runs here${unreachable ? ` (kubectl's context "${unreachable}" did not answer)` : ''}` };
  }
  return {
    target: null,
    why: unreachable ? `kubectl's context "${unreachable}" did not answer and Docker is not running` : 'no Kubernetes context and no Docker here',
    next: [
      'a cluster: get its kubeconfig (CoreWeave, Nebius, Lambda, on-prem…), then aiinfra up k8s',
      'a new managed cluster from a cloud shell: aiinfra up gcp | aws | azure',
      'this machine: install Docker (https://docs.docker.com/get-docker/), then aiinfra up vm',
      'no Docker at all: fleetops/install/install.sh (fleetops as a systemd service)',
      'not sure: aiinfra scan (what this machine has, and which install fits it)',
    ],
  };
}

export function main(argv, p = probe, run = (args) => spawnSync('bash', args, { stdio: 'inherit' })) {
  const args = argv.slice();
  if (args.includes('-h') || args.includes('--help')) { process.stdout.write(USAGE); return 0; }
  if (args.includes('--from-plan')) return fromPlan(args, p, run);
  if (args.includes('--plan')) {
    const i = args.indexOf('--plan'), f = args[i + 1] && !args[i + 1].startsWith('--') && !TARGETS.includes(args[i + 1]) ? args[i + 1] : 'aiinfra-plan.json';
    args.splice(i, f === args[i + 1] ? 2 : 1);
    return Plan.main([...args, '--out', f], { probe: p });
  }
  const onlyDetect = args.includes('--detect'); if (onlyDetect) args.splice(args.indexOf('--detect'), 1);
  let target = TARGETS.includes(args[0]) ? args.shift() : null;
  if (!target) {
    const d = detect(p);
    if (!d.target) { process.stderr.write(`aiinfra up: ${d.why}. Pick one:\n${d.next.map(x => `  - ${x}`).join('\n')}\n`); return 2; }
    process.stdout.write(`aiinfra up: ${d.target} (${d.why})\n`);
    target = d.target;
  }
  if (onlyDetect) return 0;
  // the single-machine hub builds its images from the repository (the pages need site/); a site sending to a hub,
  // and every Kubernetes target, run from the npm package as they are
  if (target === 'vm' && !args.includes('--hub') && !fs.existsSync(path.join(ROOT, 'site'))) {
    process.stderr.write('aiinfra up vm builds the hub from the repository: git clone https://github.com/hardikashah-eng/AIInfraTools && cd AIInfraTools && ./deploy/cloud/up.sh vm\n' +
      '(on a machine sending to an existing hub: aiinfra up vm --hub URL --hub-token T)\n');
    return 2;
  }
  const r = run([path.join(ROOT, 'deploy', 'cloud', 'up.sh'), target, ...args]);
  if (r.error) { process.stderr.write(`aiinfra up: ${r.error.message}\n`); return 1; }
  if (r.status === 0 && !args.includes('--dry-run') && !args.includes('--hub')) {
    process.stdout.write(`\nnext: aiinfra doctor${target === 'vm' ? '' : ' --k8s'}   (give the node agents one round, about 5 minutes)\n`);
  }
  return r.status === null ? 1 : r.status;
}

// --from-plan FILE: the plan's own command, after checking nothing it was read from has changed
export function fromPlan(args, p = probe, run = (a) => spawnSync('bash', a, { stdio: 'inherit' }), { now = new Date(), env = process.env } = {}) {
  const i = args.indexOf('--from-plan'), file = args[i + 1];
  if (!file || file.startsWith('--') || args.length !== 2) { process.stderr.write('aiinfra up --from-plan FILE takes the plan file and nothing else: every option is in the plan\n'); return 2; }
  let plan;
  try { plan = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { process.stderr.write(`aiinfra up: cannot read the plan ${file}: ${e.message}\n`); return 2; }
  const v = Plan.verify(plan, { probe: p, version: JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version, now, env });
  if (!v.ok) { process.stderr.write(`aiinfra up: not running the plan in ${file}:\n${v.problems.map(x => `  - ${x}`).join('\n')}\n`); return 3; }
  process.stdout.write(`aiinfra up: running the plan in ${file} (${plan.target}, written ${plan.createdAt})\n`);
  const r = run([path.join(ROOT, 'deploy', 'cloud', 'up.sh'), ...v.argv]);
  if (r.error) { process.stderr.write(`aiinfra up: ${r.error.message}\n`); return 1; }
  return r.status === null ? 1 : r.status;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
