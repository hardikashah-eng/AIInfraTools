#!/usr/bin/env node
// aiinfra inference: inference-optimization commands for hybrid fleets (on-prem, neocloud, cloud and API providers).
// Each command is a file in src/commands/ exporting meta { name, what, usage, bool?, multi? } and run(args) → exit code;
// its method is written up in docs/<name>.md. Read-only: commands read files or query Prometheus and print a plan.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, UsageError } from '../src/cli.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'src', 'commands');

export const commands = () => fs.readdirSync(DIR).filter(f => f.endsWith('.mjs')).map(f => f.slice(0, -4)).sort();
export const load = async name => import(pathToFileURL(path.join(DIR, name + '.mjs')).href);

async function help() {
  const ms = await Promise.all(commands().map(async c => (await load(c)).meta));
  const w = Math.max(8, ...ms.map(m => m.name.length));
  return 'aiinfra inference: inference optimization for hybrid fleets\n\nUsage: aiinfra inference <command> [options] [--json] [--out FILE]\n\n' +
    ms.map(m => `  ${m.name.padEnd(w)}  ${m.what}`).join('\n') +
    '\n\nEvery command takes --help. Method and inputs: inference-ops/docs/<command>.md\n';
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { process.stdout.write(await help()); return 0; }
  if (!commands().includes(cmd)) { process.stderr.write(`aiinfra inference: unknown command "${cmd}"\n\n${await help()}`); return 2; }
  const mod = await load(cmd);
  const o = parseArgs(rest, mod.meta);
  if (o.help) { process.stdout.write(mod.meta.usage.trim() + '\n'); return 0; }
  try {
    const code = await mod.run(o);
    return typeof code === 'number' ? code : 0;
  } catch (e) {
    if (e instanceof UsageError) { process.stderr.write(`error: ${e.message}\n\n${mod.meta.usage.trim()}\n`); return 2; }
    if (o.json) process.stdout.write(JSON.stringify({ error: e.message }) + '\n');
    else process.stderr.write(`error: ${e.message}\n`);
    return 1;
  }
}

const self = fileURLToPath(import.meta.url);
// realpath: npm installs bins as symlinks, so argv[1] is the link, not this file
if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(self)) main(process.argv.slice(2)).then(c => { process.exitCode = c; });
