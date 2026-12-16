#!/usr/bin/env node
// aiinfra down: undo aiinfra up, from wherever it was installed (a clone or the npm package). It runs
// deploy/cloud/down.sh with the same target and options; data volumes are kept unless down.sh is told otherwise.
//
//   aiinfra down vm | k8s | gcp | aws | azure [down.sh options: --namespace NS, --cluster NAME, --keep-cluster, …]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TARGETS } from './up.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = `aiinfra down TARGET [options]: undo aiinfra up (stops what it started; data volumes are kept)

  TARGET   ${TARGETS.join(' · ')}
  Options are deploy/cloud/down.sh's: --namespace NS · --cluster NAME · --region R · --keep-cluster · --keep-data · --dry-run
`;

export function main(argv, run = (args) => spawnSync('bash', args, { stdio: 'inherit' })) {
  const [target, ...args] = argv;
  if (!target || target === '-h' || target === '--help') { process.stdout.write(USAGE); return target ? 0 : 2; }
  if (!TARGETS.includes(target)) { process.stderr.write(`aiinfra down: unknown target "${target}"\n\n${USAGE}`); return 2; }
  const r = run([path.join(ROOT, 'deploy', 'cloud', 'down.sh'), target, ...args]);
  if (r.error) { process.stderr.write(`aiinfra down: ${r.error.message}\n`); return 1; }
  return r.status === null ? 1 : r.status;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
