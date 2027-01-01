#!/usr/bin/env node
// Installed in the agent's container under the name of every cluster command. Sends the command line to the simulator
// and prints what comes back. It holds no data about the task.
import fs from 'node:fs';
import path from 'node:path';

const cmd = path.basename(process.argv[1]).replace(/\.mjs$/, ''), argv = process.argv.slice(2);
if (cmd === 'submit') {
  if (!argv[0]) { console.error('submit FILE'); process.exit(2); }
  try { argv[0] = fs.readFileSync(argv[0], 'utf8'); } catch (e) { console.error(`submit: ${e.message}`); process.exit(2); }
}
try {
  const r = await fetch(`${process.env.CLUSTERGYM_URL || 'http://sim:8070'}/exec`, { method: 'POST', body: JSON.stringify({ argv: [cmd, ...argv] }) });
  const b = await r.json();
  if (b.out) fs.writeSync(1, b.out + '\n');
  if (b.err || b.error) fs.writeSync(2, (b.err || b.error) + '\n');
  process.exitCode = b.code ?? 1;
} catch (e) { console.error(`${cmd}: the cluster does not answer (${e.cause?.code || e.message})`); process.exitCode = 1; }
