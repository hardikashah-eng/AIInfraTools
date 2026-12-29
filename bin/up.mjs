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
           --demo (a new hub filled with synthetic data, to look around: nothing real is collected)
           Every option takes its value after a space or an =; an option up.sh does not know is refused here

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

// Every flag aiinfra up reads: its own (-h/--help, --detect, --plan [FILE], --from-plan FILE) and the options it hands to
// deploy/cloud/up.sh (Plan.OPTIONS, which tests/plan.test.mjs checks against up.sh). Its callers: the usage above,
// docs/DEPLOY.md, the deploy page (site/deploy/options.mjs writes `npx aiinfra-tools up TARGET …`), tests/up-doctor and
// tests/plan; bin/aiinfra.mjs passes the rest of the command line through, and the MCP server never runs it (a person
// does). Before, --plan and --from-plan were found with args.includes/indexOf, so `--plan=FILE` and `--from-plan=FILE`
// were not seen: a target was detected and the flag went on to up.sh as one of its options, instead of the plan being
// written or checked. An up.sh option given as --option=VALUE is handed on as two words, the only form up.sh reads.
// → { target, help, detect, plan, fromPlan, up: [up.sh's options, in order], bad: [..] }
export function parseArgs(argv) {
  const o = { up: [] }, bad = [], seen = new Set();
  const once = k => { if (seen.has(k)) { bad.push(`${k} is given twice`); return false; } seen.add(k); return true; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { o.help = true; continue; }
    if (!a.startsWith('--')) {
      if (!TARGETS.includes(a)) bad.push(`unexpected argument ${a} (the target is one of ${TARGETS.join(', ')})`);
      else if (o.target !== undefined) bad.push(`two targets, ${o.target} and ${a}`);
      else o.target = a;
      continue;
    }
    const eq = a.indexOf('='), k = eq < 0 ? a : a.slice(0, eq), inline = eq < 0 ? undefined : a.slice(eq + 1);
    const next = () => (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : '');
    if (k === '--help' || k === '--detect') {
      if (inline !== undefined) bad.push(`${k} takes no value`); else o[k.slice(2)] = true;
      continue;
    }
    if (k === '--plan') { // FILE is optional: a target after it is the target, not the file
      const v = inline ?? (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') && !TARGETS.includes(argv[i + 1]) ? argv[++i] : 'aiinfra-plan.json');
      if (v === '') bad.push('--plan= needs a file name');
      else if (once(k)) o.plan = v;
      continue;
    }
    if (k === '--from-plan') {
      const v = inline ?? next();
      if (v === '') bad.push('--from-plan needs the plan file');
      else if (once(k)) o.fromPlan = v;
      continue;
    }
    const kind = Plan.OPTIONS[k];
    if (!kind) { bad.push(`unknown option ${k}`); continue; }
    if (kind === 'flag') {
      if (inline !== undefined) bad.push(`${k} takes no value`);
      else if (once(k)) o.up.push(k);
      continue;
    }
    const v = inline ?? next();
    if (v === '') bad.push(`${k} needs a value`);
    else if (kind === 'file' || once(k)) o.up.push(k, v); // --values can be given more than once, as up.sh allows
  }
  if (bad.length) o.bad = bad;
  return o;
}

export function main(argv, p = probe, run = (args) => spawnSync('bash', args, { stdio: 'inherit' }), err = s => process.stderr.write(s)) {
  const o = parseArgs(argv);
  if (o.help) { process.stdout.write(USAGE); return 0; }
  if (o.bad) { err(`aiinfra up: ${o.bad.join('; ')}\n\n${USAGE}`); return 2; }
  if (o.fromPlan !== undefined) {
    if (o.target || o.up.length || o.detect || o.plan !== undefined) { err('aiinfra up --from-plan FILE takes the plan file and nothing else: every option is in the plan\n'); return 2; }
    return fromPlan(['--from-plan', o.fromPlan], p, run);
  }
  if (o.plan !== undefined) {
    if (o.detect) { err('aiinfra up: --detect and --plan each stop before installing; give one of them\n'); return 2; }
    return Plan.main([...(o.target ? [o.target] : []), ...o.up, '--out', o.plan], { probe: p });
  }
  const args = o.up;
  let target = o.target ?? null;
  if (!target) {
    const d = detect(p);
    if (!d.target) { process.stderr.write(`aiinfra up: ${d.why}. Pick one:\n${d.next.map(x => `  - ${x}`).join('\n')}\n`); return 2; }
    process.stdout.write(`aiinfra up: ${d.target} (${d.why})\n`);
    target = d.target;
  }
  if (o.detect) return 0;
  // every target runs from the npm package: the single-machine hub pulls the published images there (a clone builds them)
  const r = run([path.join(ROOT, 'deploy', 'cloud', 'up.sh'), target, ...args]);
  if (r.error) { process.stderr.write(`aiinfra up: ${r.error.message}\n`); return 1; }
  if (r.status === 0 && !args.includes('--dry-run') && !args.includes('--hub')) {
    process.stdout.write(`\nnext: aiinfra doctor${target === 'vm' ? '' : ' --k8s'}${args.includes('--demo') ? '' : '   (give the node agents one round, about 5 minutes)'}\n`);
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
